import { createHmac } from 'node:crypto';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
} from '@intentmeans/engine';
import { FakeGithubClient, type PullRequestFile } from '@intentmeans/github';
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
    protected_deletions: [],
  },
};

const REPO_ID = 11;
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

type ConsolePr = {
  pr_number: number;
  scope_status: string | null;
  changed_files: string[];
  path_groups: Array<{ group: string; paths: string[]; over_limit: boolean }>;
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

function signHeaders(payload: string, delivery: string): Headers {
  return new Headers({
    'x-hub-signature-256': `sha256=${createHmac('sha256', 'webhook-secret').update(payload).digest('hex')}`,
    'x-github-delivery': delivery,
    'x-github-event': 'pull_request',
  });
}

describe('console changed_files from the evaluated gate result', () => {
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

  async function loadDetails(prNumber: number): Promise<Record<string, unknown>> {
    const rows = await runtime.db.query(
      `SELECT scope_status, details FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [REPO_ID, prNumber],
    );
    expect(rows[0]).toBeDefined();
    const details = rows[0]!.details;
    return (typeof details === 'string' ? JSON.parse(details) : details) as Record<string, unknown>;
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
    await reconcileOnce(runtime, `eval-changed-files-${prNumber}`);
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

  function stubListPullRequestFiles(behavior: 'throw' | 'live'): () => number {
    let calls = 0;
    const original = github.listPullRequestFiles.bind(github);
    github.listPullRequestFiles = async (...args: unknown[]) => {
      calls += 1;
      if (behavior === 'throw') {
        throw new Error('github unavailable');
      }
      return original(args[0] as number, args[1] as string, args[2] as number);
    };
    return () => calls;
  }

  it('returns the evaluated files and path groups without calling GitHub, even when that call throws', async () => {
    await evaluatePr(1, 'feat-auth-files', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
      { filename: 'apps/web/app.ts', status: 'added' },
    ]);

    const details = await loadDetails(1);
    expect(details.changed_files).toEqual([
      { path: 'packages/auth/login.ts' },
      { path: 'apps/web/app.ts' },
    ]);

    const calls = stubListPullRequestFiles('throw');
    const pr = await consolePr(1);

    expect(calls()).toBe(0);
    expect(pr.changed_files).toEqual(['packages/auth/login.ts', 'apps/web/app.ts']);
    expect(pr.path_groups).toEqual([
      { group: 'packages/**', paths: ['packages/auth/login.ts'], over_limit: false },
      { group: 'apps/**', paths: ['apps/web/app.ts'], over_limit: false },
    ]);
  });

  it('does not return the old head files after a webhook moves the PR to a new head', async () => {
    await evaluatePr(2, 'feat-auth-webhook', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);

    github.seedPr('simnova/demo', 2, {
      head_sha: OTHER_SHA,
      head_branch: 'feat-auth-webhook',
      base_branch: 'main',
      state: 'open',
    });
    github.files.set('simnova/demo#2', [{ filename: 'apps/web/new.ts', status: 'modified' }]);
    const payload = JSON.stringify({
      action: 'synchronize',
      number: 2,
      pull_request: {
        number: 2,
        state: 'open',
        merged: false,
        user: { id: 42 },
        head: { sha: OTHER_SHA, ref: 'feat-auth-webhook', repo: { id: REPO_ID } },
        base: { ref: 'main' },
      },
      repository: { id: REPO_ID },
      installation: { id: 22 },
      sender: { id: 42 },
    });
    const delivered = await handleWebhook(
      runtime,
      payload,
      signHeaders(payload, 'd-console-changed-files-sync'),
    );
    expect(delivered.status).toBe(202);

    const rows = await runtime.db.query(
      `SELECT scope_status, head_sha FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = 2`,
      [REPO_ID],
    );
    expect(rows[0]?.head_sha).toBe(OTHER_SHA);
    expect(rows[0]?.scope_status).toBeNull();
    // The old details are left in place by the webhook.
    expect((await loadDetails(2)).changed_files).toEqual([{ path: 'packages/auth/login.ts' }]);

    const calls = stubListPullRequestFiles('live');
    const pr = await consolePr(2);

    expect(calls()).toBe(1);
    expect(pr.changed_files).toEqual(['apps/web/new.ts']);
    expect(pr.changed_files).not.toContain('packages/auth/login.ts');
  });

  it('uses the live lookup for a legacy row without changed_files', async () => {
    await insertPr({
      prNumber: 3,
      needsEval: false,
      scopeStatus: 'ok',
      proofStatus: 'pending',
      details: { diagnosis: ['legacy'] },
    });
    github.files.set('simnova/demo#3', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);

    const calls = stubListPullRequestFiles('live');
    const pr = await consolePr(3);

    expect(calls()).toBe(1);
    expect(pr.changed_files).toEqual(['packages/auth/login.ts']);
  });

  it('shows a renamed file once, under its new path', async () => {
    await evaluatePr(4, 'feat-auth-rename', [
      {
        filename: 'packages/auth/new.ts',
        status: 'renamed',
        previous_filename: 'packages/auth/old.ts',
      },
      { filename: 'apps/web/app.ts', status: 'modified' },
    ]);

    expect((await loadDetails(4)).changed_files).toEqual([
      { path: 'packages/auth/new.ts' },
      { path: 'apps/web/app.ts' },
    ]);

    const calls = stubListPullRequestFiles('throw');
    const pr = await consolePr(4);

    expect(calls()).toBe(0);
    expect(pr.changed_files).toEqual(['packages/auth/new.ts', 'apps/web/app.ts']);
    expect(pr.changed_files).not.toContain('packages/auth/old.ts');
  });

  it('uses a stored empty changed_files list without calling GitHub', async () => {
    await insertPr({
      prNumber: 5,
      needsEval: false,
      scopeStatus: 'ok',
      proofStatus: 'pending',
      details: { changed_files: [] },
    });
    github.files.set('simnova/demo#5', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);

    const calls = stubListPullRequestFiles('throw');
    const pr = await consolePr(5);

    expect(calls()).toBe(0);
    expect(pr.changed_files).toEqual([]);
    expect(pr.path_groups).toEqual([]);
  });
});
