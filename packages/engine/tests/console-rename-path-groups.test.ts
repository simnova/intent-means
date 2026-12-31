import { createRuntime, handleHttpTool, type Runtime, reconcileOnce } from '@intentmeans/engine';
import { FakeGithubClient, type PullRequestFile } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**', 'docs/**'],
    amber_max_files: 10,
    amber_max_path_groups: 2,
    red_max_files: 20,
    protected_deletions: [],
  },
};

const REPO_ID = 11;
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

type ConsolePr = {
  pr_number: number;
  scope_status: string | null;
  changed_files: string[];
  path_groups: Array<{ group: string; paths: string[]; over_limit: boolean }>;
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('console path groups include renamed old paths', () => {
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
    headBranch?: string;
    headSha?: string;
    needsEval?: boolean;
    scopeStatus?: string | null;
    proofStatus?: string | null;
    details?: Record<string, unknown>;
  }): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation,
         scope_status, proof_status, touched_constraints, details
       ) VALUES ($1,$2,$3,$1,$4,$5,'main',42,42,'open',$6,1,$7,$8,$9::jsonb,$10::jsonb)`,
      [
        REPO_ID,
        input.prNumber,
        projectId,
        input.headSha ?? HEAD_SHA,
        input.headBranch ?? 'feat-auth',
        input.needsEval ?? true,
        input.scopeStatus ?? null,
        input.proofStatus ?? null,
        JSON.stringify([]),
        JSON.stringify(input.details ?? {}),
      ],
    );
  }

  async function evaluatePr(
    prNumber: number,
    branch: string,
    files: PullRequestFile[],
  ): Promise<void> {
    await claimScope(branch);
    await insertPr({ prNumber, headBranch: branch });
    github.seedPr('simnova/demo', prNumber, {
      head_sha: HEAD_SHA,
      head_branch: branch,
      base_branch: 'main',
      state: 'open',
    });
    github.files.set(`simnova/demo#${prNumber}`, files);
    await reconcileOnce(runtime, `eval-rename-${prNumber}`);
    const rows = await runtime.db.query(
      `SELECT scope_status FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [REPO_ID, prNumber],
    );
    expect(rows[0]?.scope_status).not.toBeNull();
  }

  async function consolePr(prNumber: number): Promise<ConsolePr> {
    const state = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(state.status).toBe(200);
    const body = state.body as { pull_requests: ConsolePr[] };
    const pr = body.pull_requests.find((item) => item.pr_number === prNumber);
    expect(pr).toBeDefined();
    return pr!;
  }

  it('counts a renamed file old path as its own group (stored details)', async () => {
    // Example: moves docs/a.md to apps/a.md while also changing packages/.
    // Gate sees 3 paths/groups; console must too.
    await evaluatePr(1, 'feat-rename-across', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
      {
        filename: 'apps/a.md',
        status: 'renamed',
        previous_filename: 'docs/a.md',
      },
    ]);

    const pr = await consolePr(1);
    expect(pr.changed_files).toEqual(['packages/auth/login.ts', 'apps/a.md']);
    expect(pr.path_groups).toHaveLength(3);
    expect(pr.path_groups).toEqual(
      expect.arrayContaining([
        { group: 'packages/**', paths: ['packages/auth/login.ts'], over_limit: true },
        { group: 'apps/**', paths: ['apps/a.md'], over_limit: true },
        { group: 'docs/**', paths: ['docs/a.md'], over_limit: true },
      ]),
    );
    expect(pr.path_groups.every((group) => group.over_limit)).toBe(true);
  });

  it('live fallback counts renamed old path as its own group', async () => {
    // Legacy/unevaluated row: no stored changed_files, console falls back to GitHub.
    await insertPr({
      prNumber: 2,
      needsEval: false,
      scopeStatus: 'ok',
      proofStatus: 'pending',
      details: { diagnosis: ['legacy'] },
    });
    github.files.set('simnova/demo#2', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
      {
        filename: 'apps/a.md',
        status: 'renamed',
        previous_filename: 'docs/a.md',
      },
    ]);

    const pr = await consolePr(2);
    expect(pr.changed_files).toEqual(['packages/auth/login.ts', 'apps/a.md']);
    expect(pr.path_groups).toHaveLength(3);
    expect(pr.path_groups).toEqual(
      expect.arrayContaining([
        { group: 'packages/**', paths: ['packages/auth/login.ts'], over_limit: true },
        { group: 'apps/**', paths: ['apps/a.md'], over_limit: true },
        { group: 'docs/**', paths: ['docs/a.md'], over_limit: true },
      ]),
    );
  });

  it('a rename inside one group adds no group', async () => {
    await evaluatePr(3, 'feat-rename-within', [
      {
        filename: 'packages/auth/new.ts',
        status: 'renamed',
        previous_filename: 'packages/auth/old.ts',
      },
    ]);

    const pr = await consolePr(3);
    expect(pr.changed_files).toEqual(['packages/auth/new.ts']);
    expect(pr.path_groups).toHaveLength(1);
    expect(pr.path_groups[0]).toEqual({
      group: 'packages/**',
      paths: ['packages/auth/new.ts', 'packages/auth/old.ts'],
      over_limit: false,
    });
  });

  it('a copied file does not add a group for its source', async () => {
    await evaluatePr(4, 'feat-copy-across', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
      {
        filename: 'apps/a.md',
        status: 'copied',
        previous_filename: 'docs/a.md',
      },
    ]);

    const pr = await consolePr(4);
    expect(pr.changed_files).toEqual(['packages/auth/login.ts', 'apps/a.md']);
    // docs/** must NOT appear just because a file was copied from there.
    expect(pr.path_groups).toHaveLength(2);
    expect(pr.path_groups).toEqual(
      expect.arrayContaining([
        { group: 'packages/**', paths: ['packages/auth/login.ts'], over_limit: false },
        { group: 'apps/**', paths: ['apps/a.md'], over_limit: false },
      ]),
    );
  });
});
