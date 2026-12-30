import { createRuntime, handleHttpTool, type Runtime, reconcileOnce } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
    protected_deletions: ['packages/auth/index.ts'],
  },
};

const REPO_ID = 11;
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

type PrRow = {
  pr_state: string;
  head_sha: string;
  base_branch: string;
  needs_eval: boolean;
  publish_pending: boolean;
  lease_owner: string | null;
  leased_until: unknown;
  eval_generation: number;
  scope_status: string | null;
  check_run_id: number | null;
  check_run_head_sha: string | null;
  proof_status: string | null;
};

type ScopeRow = {
  closed_at: unknown;
  closed_by_pr: number | null;
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('reconcile closes PRs whose closed webhook was missed', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let projectId: string;

  beforeEach(async () => {
    const db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: REPO_ID,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.trees.set(`11:${HEAD_SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.objects.set(`11:${HEAD_SHA}:packages/auth`, {
      oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
      typename: 'Tree',
    });
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    const createdBody = created.body as { project_id: string; token: string };
    projectId = createdBody.project_id;
    ownerToken = createdBody.token;

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    workerToken = (worker.body as { token: string }).token;

    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: REPO_ID, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    expect(registered.status).toBe(200);

    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'Ship auth',
        end_state: 'Users sign in',
        outcomes: [
          {
            id: 'O-1',
            observable: 'Users can sign in',
            proof: 'Login works',
            watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/auth/' }],
            status: 'active',
          },
        ],
        constraints: [
          {
            id: 'C-1',
            invariant: 'Auth remains reviewed',
            watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/auth/' }],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'active',
          },
        ],
        forbidden: ['no secrets in git'],
        unlocked: ['spike login'],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function claimScope(branch: string): Promise<void> {
    const claimed = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: REPO_ID, branch, outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    expect(claimed.status).toBe(200);
  }

  async function insertPr(input: {
    prNumber: number;
    headRepoId?: number;
    headSha?: string;
    headBranch: string;
    baseBranch?: string;
    needsEval?: boolean;
    publishPending?: boolean;
    checkRunId?: number | null;
    checkRunHeadSha?: string | null;
    scopeStatus?: string;
    proofStatus?: string;
  }): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, publish_pending, eval_generation,
         check_run_id, check_run_head_sha, scope_status, proof_status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,42,42,'open',$8,$9,1,$10,$11,$12,$13)`,
      [
        REPO_ID,
        input.prNumber,
        projectId,
        input.headRepoId ?? REPO_ID,
        input.headSha ?? HEAD_SHA,
        input.headBranch,
        input.baseBranch ?? 'main',
        input.needsEval ?? true,
        input.publishPending ?? false,
        input.checkRunId ?? null,
        input.checkRunHeadSha ?? null,
        input.scopeStatus ?? null,
        input.proofStatus ?? null,
      ],
    );
  }

  async function loadPr(prNumber: number): Promise<PrRow> {
    const rows = await runtime.db.query(
      `SELECT pr_state, head_sha, base_branch, needs_eval, publish_pending, lease_owner, leased_until, eval_generation, scope_status, proof_status, check_run_id, check_run_head_sha
       FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [REPO_ID, prNumber],
    );
    expect(rows[0]).toBeDefined();
    return rows[0] as PrRow;
  }

  async function consolePullRequest(prNumber: number): Promise<
    | {
        pr_number: number;
        cleared: boolean;
        scope_status: string | null;
        proof_status: string | null;
      }
    | undefined
  > {
    const state = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(state.status).toBe(200);
    const body = state.body as {
      pull_requests: Array<{
        pr_number: number;
        cleared: boolean;
        scope_status: string | null;
        proof_status: string | null;
      }>;
    };
    return body.pull_requests.find((pr) => pr.pr_number === prNumber);
  }

  async function loadScope(branch: string): Promise<ScopeRow> {
    const rows = await runtime.db.query(
      `SELECT closed_at, closed_by_pr FROM branch_scopes WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3`,
      [projectId, REPO_ID, branch],
    );
    expect(rows[0]).toBeDefined();
    return rows[0] as ScopeRow;
  }

  async function prEvaluatedEvents(prNumber: number): Promise<number> {
    const rows = await runtime.db.query(
      `SELECT id FROM events WHERE project_id = $1 AND kind = 'pr_evaluated' AND ref_id = $2`,
      [projectId, `${REPO_ID}#${prNumber}`],
    );
    return rows.length;
  }

  it('marks a PR closed at the same head and base, clears flags/lease, closes scope, and publishes nothing', async () => {
    await claimScope('feat-auth');
    await insertPr({
      prNumber: 1,
      headBranch: 'feat-auth',
      publishPending: true,
      scopeStatus: 'ok',
      proofStatus: 'verified',
    });
    github.seedPr('simnova/demo', 1, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-auth',
      base_branch: 'main',
      state: 'closed',
    });

    await reconcileOnce(runtime, 'lease-closed');

    const row = await loadPr(1);
    expect(row.pr_state).toBe('closed');
    expect(row.needs_eval).toBe(false);
    expect(row.publish_pending).toBe(false);
    expect(row.lease_owner).toBeNull();
    expect(row.leased_until).toBeNull();
    // Neither head nor base changed, so the stored gate result is kept.
    expect(row.scope_status).toBe('ok');
    expect(row.proof_status).toBe('verified');
    expect(github.checkRuns).toHaveLength(0);
    expect(await prEvaluatedEvents(1)).toBe(0);

    const scope = await loadScope('feat-auth');
    expect(scope.closed_at).not.toBeNull();
    expect(scope.closed_by_pr).toBe(1);
  });

  it('marks a PR closed when the close is first seen by the second live read', async () => {
    await claimScope('feat-second-read');
    await insertPr({ prNumber: 2, headBranch: 'feat-second-read', publishPending: true });
    github.seedPr('simnova/demo', 2, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-second-read',
      base_branch: 'main',
      state: 'open',
    });
    github.files.set('simnova/demo#2', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);

    const originalGetPullRequest = github.getPullRequest.bind(github);
    let getCalls = 0;
    github.getPullRequest = async (installationId, repoFullName, prNumber) => {
      getCalls += 1;
      const live = await originalGetPullRequest(installationId, repoFullName, prNumber);
      if (!live) {
        return live;
      }
      return getCalls >= 2 ? { ...live, state: 'closed' } : live;
    };

    await reconcileOnce(runtime, 'lease-second-read');

    const row = await loadPr(2);
    expect(row.pr_state).toBe('closed');
    expect(row.needs_eval).toBe(false);
    expect(row.publish_pending).toBe(false);
    expect(row.lease_owner).toBeNull();
    expect(github.checkRuns).toHaveLength(0);
    expect(await prEvaluatedEvents(2)).toBe(0);

    const scope = await loadScope('feat-second-read');
    expect(scope.closed_at).not.toBeNull();
    expect(scope.closed_by_pr).toBe(2);
  });

  it('does not close the branch scope when another open in-repo PR uses the branch', async () => {
    await claimScope('feat-shared');
    await insertPr({ prNumber: 3, headBranch: 'feat-shared', publishPending: true });
    await insertPr({
      prNumber: 4,
      headBranch: 'feat-shared',
      needsEval: false,
      publishPending: false,
    });
    github.seedPr('simnova/demo', 3, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-shared',
      base_branch: 'main',
      state: 'closed',
    });

    await reconcileOnce(runtime, 'lease-shared');

    const row = await loadPr(3);
    expect(row.pr_state).toBe('closed');
    const scope = await loadScope('feat-shared');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('never closes a branch scope for a fork PR', async () => {
    await claimScope('feat-fork');
    await insertPr({ prNumber: 5, headRepoId: 999, headBranch: 'feat-fork', publishPending: true });
    github.seedPr('simnova/demo', 5, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-fork',
      base_branch: 'main',
      state: 'closed',
    });

    await reconcileOnce(runtime, 'lease-fork');

    const row = await loadPr(5);
    expect(row.pr_state).toBe('closed');
    expect(row.needs_eval).toBe(false);
    expect(row.publish_pending).toBe(false);
    const scope = await loadScope('feat-fork');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('re-queues an open sibling on the same head SHA when a PR is found closed', async () => {
    await insertPr({ prNumber: 10, headRepoId: 999, headBranch: 'feat-closed-twin' });
    await insertPr({ prNumber: 11, headBranch: 'feat-open-twin', needsEval: false });
    github.seedPr('simnova/demo', 10, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-closed-twin',
      base_branch: 'main',
      state: 'closed',
    });

    await reconcileOnce(runtime, 'lease-sibling');

    const sibling = await loadPr(11);
    expect(sibling.needs_eval).toBe(true);
    expect(sibling.eval_generation).toBe(2);
  });

  it('leaves row and scope unchanged when generation or lease changed meanwhile', async () => {
    await claimScope('feat-stale');
    await insertPr({ prNumber: 14, headBranch: 'sibling', needsEval: false });
    await insertPr({ prNumber: 6, headBranch: 'feat-stale', publishPending: true });
    github.seedPr('simnova/demo', 6, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-stale',
      base_branch: 'main',
      state: 'closed',
    });

    const originalGetPullRequest = github.getPullRequest.bind(github);
    github.getPullRequest = async (installationId, repoFullName, prNumber) => {
      await runtime.db.query(
        `UPDATE pr_evaluations
         SET eval_generation = eval_generation + 1, lease_owner = 'other-owner'
         WHERE github_repo_id = $1 AND pr_number = $2`,
        [REPO_ID, prNumber],
      );
      return originalGetPullRequest(installationId, repoFullName, prNumber);
    };

    await reconcileOnce(runtime, 'stale-lease');

    expect((await loadPr(14)).eval_generation).toBe(1);
    const row = await loadPr(6);
    expect(row.pr_state).toBe('open');
    expect(row.needs_eval).toBe(true);
    expect(row.publish_pending).toBe(true);
    expect(row.eval_generation).toBe(2);
    expect(row.lease_owner).toBe('other-owner');
    expect(github.checkRuns).toHaveLength(0);
    expect(await prEvaluatedEvents(6)).toBe(0);

    const scope = await loadScope('feat-stale');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('treats a missing live state as open and evaluates normally', async () => {
    await claimScope('feat-missing-state');
    await insertPr({ prNumber: 7, headBranch: 'feat-missing-state' });
    github.seedPr('simnova/demo', 7, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-missing-state',
      base_branch: 'main',
      state: 'open',
    });
    const live = github.pulls.get('simnova/demo#7');
    expect(live).toBeDefined();
    if (live) {
      live.state = undefined;
    }
    github.files.set('simnova/demo#7', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);

    await reconcileOnce(runtime, 'lease-missing-state');

    const row = await loadPr(7);
    expect(row.pr_state).toBe('open');
    expect(row.scope_status).toBe('ok');
    expect(github.checkRuns.length).toBeGreaterThan(0);
    expect(await prEvaluatedEvents(7)).toBe(1);

    const scope = await loadScope('feat-missing-state');
    expect(scope.closed_at).toBeNull();
  });

  it('clears the stored gate result when reconcile finds a new PR head', async () => {
    await claimScope('feat-head-change');
    await insertPr({
      prNumber: 8,
      headBranch: 'feat-head-change',
      scopeStatus: 'ok',
      proofStatus: 'verified',
    });
    github.seedPr('simnova/demo', 8, {
      head_sha: OTHER_SHA,
      head_branch: 'feat-head-change',
      base_branch: 'main',
      state: 'open',
    });

    await reconcileOnce(runtime, 'lease-head-change');

    const row = await loadPr(8);
    expect(row.head_sha).toBe(OTHER_SHA);
    expect(row.pr_state).toBe('open');
    expect(row.needs_eval).toBe(true);
    expect(row.lease_owner).toBeNull();
    // The old commit's gate result must not be shown for the new head.
    expect(row.scope_status).toBeNull();
    expect(row.proof_status).toBeNull();
    expect(github.checkRuns).toHaveLength(0);
    expect(await prEvaluatedEvents(8)).toBe(0);
    const scope = await loadScope('feat-head-change');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();

    const pr = await consolePullRequest(8);
    expect(pr).toBeDefined();
    expect(pr?.cleared).toBe(false);
    expect(pr?.scope_status).toBeNull();
    expect(pr?.proof_status).toBeNull();
  });

  it('clears the stored gate result when reconcile finds a new PR base', async () => {
    await claimScope('feat-base-change');
    await insertPr({
      prNumber: 9,
      headBranch: 'feat-base-change',
      scopeStatus: 'ok',
      proofStatus: 'verified',
    });
    github.seedPr('simnova/demo', 9, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-base-change',
      base_branch: 'develop',
      state: 'open',
    });

    await reconcileOnce(runtime, 'lease-base-change');

    const row = await loadPr(9);
    expect(row.head_sha).toBe(HEAD_SHA);
    expect(row.base_branch).toBe('develop');
    expect(row.pr_state).toBe('open');
    expect(row.needs_eval).toBe(true);
    expect(row.lease_owner).toBeNull();
    // An unchanged head must not inherit the old base's gate result either.
    expect(row.scope_status).toBeNull();
    expect(row.proof_status).toBeNull();
    expect(github.checkRuns).toHaveLength(0);
    expect(await prEvaluatedEvents(9)).toBe(0);
    const scope = await loadScope('feat-base-change');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();

    const pr = await consolePullRequest(9);
    expect(pr).toBeDefined();
    expect(pr?.cleared).toBe(false);
    expect(pr?.scope_status).toBeNull();
    expect(pr?.proof_status).toBeNull();
  });

  it('evaluates the new head on the following pass and stores fresh statuses', async () => {
    await claimScope('feat-head-reeval');
    await insertPr({
      prNumber: 12,
      headBranch: 'feat-head-reeval',
      scopeStatus: 'ok',
      proofStatus: 'verified',
    });
    github.seedPr('simnova/demo', 12, {
      head_sha: OTHER_SHA,
      head_branch: 'feat-head-reeval',
      base_branch: 'main',
      state: 'open',
    });
    github.files.set('simnova/demo#12', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    github.trees.set(`11:${OTHER_SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.objects.set(`11:${OTHER_SHA}:packages/auth`, {
      oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
      typename: 'Tree',
    });

    await reconcileOnce(runtime, 'lease-head-sync');

    let row = await loadPr(12);
    expect(row.head_sha).toBe(OTHER_SHA);
    expect(row.scope_status).toBeNull();
    expect(row.proof_status).toBeNull();
    expect(row.needs_eval).toBe(true);

    await reconcileOnce(runtime, 'lease-head-eval');

    row = await loadPr(12);
    expect(row.head_sha).toBe(OTHER_SHA);
    // The new head gets its own fresh gate result: the pusher is unknown after a
    // missed synchronize webhook, so the gate fails closed with a fault.
    expect(row.scope_status).toBe('fault');
    expect(row.proof_status).toBe('pending');
    expect(row.needs_eval).toBe(false);
    expect(await prEvaluatedEvents(12)).toBe(1);
    expect(github.checkRuns.length).toBeGreaterThan(0);
  });

  it('clears the stored check run when reconcile syncs a base-only change', async () => {
    await claimScope('feat-base-check-run');
    await insertPr({
      prNumber: 13,
      headBranch: 'feat-base-check-run',
      checkRunId: 4242,
      checkRunHeadSha: HEAD_SHA,
    });
    github.seedPr('simnova/demo', 13, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-base-check-run',
      base_branch: 'develop',
      state: 'open',
    });

    await reconcileOnce(runtime, 'lease-base-check-run');

    const row = await loadPr(13);
    expect(row.head_sha).toBe(HEAD_SHA);
    expect(row.base_branch).toBe('develop');
    expect(row.pr_state).toBe('open');
    expect(row.needs_eval).toBe(true);
    expect(row.lease_owner).toBeNull();
    // The check was posted under the old base's check name, so it must not
    // be kept as the stored check run for the new base.
    expect(row.check_run_id).toBeNull();
    expect(row.check_run_head_sha).toBeNull();
    expect(github.checkRuns).toHaveLength(0);
    expect(await prEvaluatedEvents(13)).toBe(0);
  });
});
