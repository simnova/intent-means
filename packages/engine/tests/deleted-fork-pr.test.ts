import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const T1 = '2026-12-24T00:00:00Z';
const T2 = '2026-12-24T00:01:00Z';
const T3 = '2026-12-24T00:02:00Z';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [
    { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
    {
      id: 'clinical_review',
      accepted_kinds: ['clinical_signoff'],
      metrics_schema: ['rubric_score'],
    },
  ],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
    protected_deletions: ['packages/auth/index.ts'],
  },
  attention_budget: {
    max_open_real_surface: 5,
    max_pending_prs_per_surface: 10,
  },
};

type HeadRepo = { kind: 'id'; id: number } | { kind: 'null' } | { kind: 'omitted' };

describe('deleted-fork PR classification', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let deliverySeq = 0;

  beforeEach(async () => {
    deliverySeq = 0;
    const db = await createDb({ usePglite: true });
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.trees.set(`11:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.objects.set(`11:${SHA}:packages/auth`, {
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
    ownerToken = (created.body as { token: string }).token;
    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    workerToken = (worker.body as { token: string }).token;

    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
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
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            status: 'active',
          },
        ],
        constraints: [
          {
            id: 'C-1',
            invariant: 'Auth remains reviewed',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'active',
          },
        ],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function deliverPr(options: {
    prNumber: number;
    branch: string;
    action?: string;
    sha?: string;
    actor?: number;
    headRepo?: HeadRepo;
    state?: string;
    at?: string;
  }) {
    const prNumber = options.prNumber;
    const branch = options.branch;
    const sha = options.sha ?? SHA;
    const actor = options.actor ?? 42;
    const headRepo = options.headRepo ?? { kind: 'id', id: 11 };
    const state = options.state ?? 'open';
    const at = options.at ?? T1;
    github.seedPr('simnova/demo', prNumber, {
      head_sha: sha,
      head_branch: branch,
      base_branch: 'main',
      state: state === 'closed' ? 'closed' : 'open',
      updated_at: at,
    });
    const head: Record<string, unknown> = { sha, ref: branch };
    if (headRepo.kind === 'id') {
      head.repo = { id: headRepo.id };
    } else if (headRepo.kind === 'null') {
      head.repo = null;
    }
    const payload = JSON.stringify({
      action: options.action ?? 'opened',
      number: prNumber,
      pull_request: {
        number: prNumber,
        state,
        merged: false,
        updated_at: at,
        user: { id: actor },
        head,
        base: { ref: 'main' },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: actor },
    });
    deliverySeq += 1;
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-deleted-fork-${deliverySeq}`, 'pull_request'),
    );
    expect(result.status).toBe(202);
  }

  async function claim(branch: string) {
    const result = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch, outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    expect(result.status).toBe(200);
  }

  const loadPr = async (prNumber: number) =>
    (await runtime.db.query('SELECT * FROM pr_evaluations WHERE pr_number = $1', [prNumber]))[0]!;

  const loadScope = async (branch: string) =>
    (
      await runtime.db.query('SELECT * FROM branch_scopes WHERE branch = $1 ORDER BY id DESC', [
        branch,
      ])
    )[0]!;

  it('keeps the original fork head_repo_id when a later event has head.repo: null', async () => {
    await deliverPr({
      prNumber: 2,
      branch: 'feat-fork',
      headRepo: { kind: 'id', id: 99 },
      at: T1,
    });
    expect(Number((await loadPr(2)).head_repo_id)).toBe(99);

    await deliverPr({
      prNumber: 2,
      branch: 'feat-fork',
      action: 'synchronize',
      headRepo: { kind: 'null' },
      at: T2,
    });
    expect(Number((await loadPr(2)).head_repo_id)).toBe(99);
  });

  it('stores a first-seen head.repo: null PR as a fork and does not lend it the in-repo branch scope', async () => {
    await claim('feat-auth');
    github.files.set('simnova/demo#10', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr({
      prNumber: 10,
      branch: 'feat-auth',
      headRepo: { kind: 'null' },
      at: T1,
    });
    const stored = await loadPr(10);
    expect(Number(stored.head_repo_id)).not.toBe(11);
    expect(Number(stored.head_repo_id)).toBe(0);

    await reconcileOnce(runtime, 'deleted-fork');
    const row = await loadPr(10);
    // The in-repo scope for feat-auth would give outcome O-1 and scope_status ok.
    expect(row.outcome_id).toBeNull();
    expect(row.scope_status).not.toBe('ok');
  });

  it('leaves the same-named in-repo branch scope open on a closed event with head.repo: null', async () => {
    await claim('feat-shared');
    await deliverPr({
      prNumber: 5,
      branch: 'feat-shared',
      headRepo: { kind: 'null' },
      at: T1,
    });
    await deliverPr({
      prNumber: 5,
      branch: 'feat-shared',
      action: 'closed',
      state: 'closed',
      headRepo: { kind: 'null' },
      at: T2,
    });
    const scope = await loadScope('feat-shared');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();
    expect((await loadPr(5)).pr_state).toBe('closed');
  });

  it('still opens, closes and reopens scopes for in-repo PRs with a normal head.repo.id', async () => {
    await claim('feat-inrepo');
    github.files.set('simnova/demo#6', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr({ prNumber: 6, branch: 'feat-inrepo', at: T1 });
    expect(Number((await loadPr(6)).head_repo_id)).toBe(11);
    expect((await loadScope('feat-inrepo')).closed_at).toBeNull();

    await reconcileOnce(runtime, 'inrepo');
    const evaluated = await loadPr(6);
    expect(evaluated.scope_status).toBe('ok');
    expect(evaluated.outcome_id).toBe('O-1');

    await deliverPr({
      prNumber: 6,
      branch: 'feat-inrepo',
      action: 'closed',
      state: 'closed',
      at: T2,
    });
    let scope = await loadScope('feat-inrepo');
    expect(scope.closed_at).not.toBeNull();
    expect(Number(scope.closed_by_pr)).toBe(6);

    await deliverPr({
      prNumber: 6,
      branch: 'feat-inrepo',
      action: 'reopened',
      state: 'open',
      at: T3,
    });
    scope = await loadScope('feat-inrepo');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('preserves legacy in-repo behaviour when the head.repo key is omitted entirely', async () => {
    await claim('feat-omitted');
    await deliverPr({
      prNumber: 7,
      branch: 'feat-omitted',
      headRepo: { kind: 'omitted' },
      at: T1,
    });
    expect(Number((await loadPr(7)).head_repo_id)).toBe(11);

    await deliverPr({
      prNumber: 7,
      branch: 'feat-omitted',
      action: 'closed',
      state: 'closed',
      headRepo: { kind: 'omitted' },
      at: T2,
    });
    const scope = await loadScope('feat-omitted');
    expect(scope.closed_at).not.toBeNull();
    expect(Number(scope.closed_by_pr)).toBe(7);
  });
});

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

function signedHeaders(payload: string, delivery: string, event: string): Headers {
  return new Headers({
    'x-hub-signature-256': signGithubPayload('webhook-secret', payload),
    'x-github-delivery': delivery,
    'x-github-event': event,
  });
}
