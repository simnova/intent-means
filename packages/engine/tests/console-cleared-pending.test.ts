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
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
    protected_deletions: [],
  },
};

const REPO_ID = 11;
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

type ConsolePr = {
  scope_status: string | null;
  proof_status: string | null;
  evaluation_pending: boolean;
  evaluation_error: { message: string; attempts: number } | null;
  cleared: boolean;
  amber: boolean;
  human_verdict_attached: boolean;
  changed_files: string[];
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('console cleared respects pending re-evaluation', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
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

  async function insertPr(input: {
    scopeStatus: string | null;
    proofStatus: string | null;
    needsEval: boolean;
    details?: Record<string, unknown>;
  }): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation,
         scope_status, proof_status, touched_constraints, details
       ) VALUES ($1,1,$2,$1,$3,'feat-auth','main',1,1,'open',$4,1,$5,$6,$7::jsonb,$8::jsonb)`,
      [
        REPO_ID,
        projectId,
        HEAD_SHA,
        input.needsEval,
        input.scopeStatus,
        input.proofStatus,
        JSON.stringify(['C-1']),
        JSON.stringify(input.details ?? { changed_files: [{ path: 'packages/auth/login.ts' }] }),
      ],
    );
  }

  async function consolePr(): Promise<ConsolePr> {
    const state = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(state.status).toBe(200);
    const body = state.body as { pull_requests: ConsolePr[] };
    expect(body.pull_requests).toHaveLength(1);
    return body.pull_requests[0]!;
  }

  function stubListPullRequestFiles(
    behavior: 'throw' | 'files',
    files: PullRequestFile[] = [],
  ): () => number {
    let calls = 0;
    const original = github.listPullRequestFiles.bind(github);
    github.listPullRequestFiles = async (...args: unknown[]) => {
      calls += 1;
      if (behavior === 'throw') {
        throw new Error('github unavailable');
      }
      if (behavior === 'files') {
        return files;
      }
      return original(args[0] as number, args[1] as string, args[2] as number);
    };
    return () => calls;
  }

  it('is not cleared while re-evaluation is pending after an intent change', async () => {
    await insertPr({
      scopeStatus: 'ok',
      proofStatus: 'verified',
      needsEval: false,
      details: { changed_files: [{ path: 'packages/auth/login.ts' }] },
    });

    // 1. ok + verified with needs_eval=false returns cleared=true.
    const initial = await consolePr();
    expect(initial.scope_status).toBe('ok');
    expect(initial.proof_status).toBe('verified');
    expect(initial.evaluation_pending).toBe(false);
    expect(initial.cleared).toBe(true);
    expect(initial.human_verdict_attached).toBe(false);
    expect(initial.amber).toBe(false);

    // 2. After upsert_intent adds an active constraint watching a changed path,
    // and before reconcileOnce, cleared=false and evaluation_pending=true.
    const updated = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 1,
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
          {
            id: 'C-2',
            invariant: 'New auth constraint needs review',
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
    expect(updated.status).toBe(200);

    const pending = await consolePr();
    expect(pending.scope_status).toBe('ok');
    expect(pending.proof_status).toBe('verified');
    expect(pending.evaluation_pending).toBe(true);
    expect(pending.evaluation_error).toBeNull();
    expect(pending.cleared).toBe(false);
    expect(pending.human_verdict_attached).toBe(false);

    // 3. When GitHub calls then fail during reconcileOnce, cleared stays false.
    stubListPullRequestFiles('throw');
    github.seedPr('simnova/demo', 1, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-auth',
      base_branch: 'main',
      state: 'open',
    });
    await reconcileOnce(runtime, 'console-cleared-pending-fail');

    const afterFail = await consolePr();
    expect(afterFail.scope_status).toBe('ok');
    expect(afterFail.proof_status).toBe('verified');
    expect(afterFail.evaluation_pending).toBe(true);
    expect(afterFail.evaluation_error).toEqual({ message: 'github unavailable', attempts: 1 });
    expect(afterFail.cleared).toBe(false);

    // 4. After a successful reconcile, cleared follows the new result:
    // false while the new constraint has no verdict.
    github.listPullRequestFiles = async (_installationId: number, _repo: string, _pr: number) => [
      { filename: 'packages/auth/login.ts', status: 'modified' } as PullRequestFile,
    ];
    github.seedPr('simnova/demo', 1, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-auth',
      base_branch: 'main',
      state: 'open',
    });
    // reconcileOnce may need the PR to be leaseable; ensure it is due
    await runtime.db.query(
      `UPDATE pr_evaluations SET next_run_at = now() - interval '1 second', lease_owner = NULL, leased_until = NULL WHERE project_id = $1`,
      [projectId],
    );
    await reconcileOnce(runtime, 'console-cleared-pending-success');

    const afterSuccess = await consolePr();
    expect(afterSuccess.evaluation_pending).toBe(false);
    expect(afterSuccess.evaluation_error).toBeNull();
    expect(afterSuccess.cleared).toBe(false);
    // New constraint C-2 has no verdict, so proof cannot be verified.
    expect(afterSuccess.scope_status).not.toBeNull();
    expect(afterSuccess.proof_status).not.toBe('verified');
  });
});
