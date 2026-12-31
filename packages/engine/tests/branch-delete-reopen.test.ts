import { createHmac } from 'node:crypto';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const T1 = '2026-12-24T00:00:00Z';
const T2 = '2026-12-24T00:01:00Z';
const T3 = '2026-12-24T00:02:00Z';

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
  attention_budget: {
    max_open_real_surface: 5,
    max_pending_prs_per_surface: 10,
  },
};

describe('branch delete and PR reopen webhook ordering', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let workerToken: string;
  let workerId: string;
  let deliverySeq = 0;

  beforeEach(async () => {
    deliverySeq = 0;
    const db = await openTestDb();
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
    const ownerToken = (created.body as { token: string }).token;

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);
    workerToken = (worker.body as { token: string }).token;
    workerId = (worker.body as { principal_id: string }).principal_id;

    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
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
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            status: 'active',
          },
        ],
        constraints: [],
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

  async function claim(branch: string) {
    const result = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch, outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    expect(result.status).toBe(200);
  }

  async function deliverPr(options: {
    prNumber: number;
    branch: string;
    action: string;
    state?: string;
    headRepoId?: number;
    at: string;
  }) {
    const state = options.state ?? (options.action === 'closed' ? 'closed' : 'open');
    const headRepoId = options.headRepoId ?? 11;
    github.seedPr('simnova/demo', options.prNumber, {
      head_sha: SHA,
      head_branch: options.branch,
      base_branch: 'main',
      state: state === 'closed' ? 'closed' : 'open',
      updated_at: options.at,
    });
    const payload = JSON.stringify({
      action: options.action,
      number: options.prNumber,
      pull_request: {
        number: options.prNumber,
        state,
        merged: false,
        updated_at: options.at,
        user: { id: 42 },
        head: { sha: SHA, ref: options.branch, repo: { id: headRepoId } },
        base: { ref: 'main' },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 42 },
    });
    deliverySeq += 1;
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-branch-delete-reopen-pr-${deliverySeq}`, 'pull_request'),
    );
    expect(result.status).toBe(202);
  }

  async function deliverDelete(branch: string) {
    const payload = JSON.stringify({
      ref: branch,
      ref_type: 'branch',
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 42 },
    });
    deliverySeq += 1;
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-branch-delete-reopen-del-${deliverySeq}`, 'delete'),
    );
    expect(result.status).toBe(202);
  }

  const loadScope = async (branch: string) =>
    (
      await runtime.db.query('SELECT * FROM branch_scopes WHERE branch = $1 ORDER BY id DESC', [
        branch,
      ])
    )[0]!;

  it('restores the scope on reopen when delete arrives before closed', async () => {
    await claim('feat-auth');
    await deliverPr({ prNumber: 6, branch: 'feat-auth', action: 'opened', at: T1 });
    await deliverDelete('feat-auth');

    let scope = await loadScope('feat-auth');
    expect(scope.closed_at).not.toBeNull();
    expect(Number(scope.closed_by_pr)).toBe(6);

    await deliverPr({
      prNumber: 6,
      branch: 'feat-auth',
      action: 'closed',
      state: 'closed',
      at: T2,
    });
    scope = await loadScope('feat-auth');
    expect(scope.closed_at).not.toBeNull();
    expect(Number(scope.closed_by_pr)).toBe(6);

    await deliverPr({
      prNumber: 6,
      branch: 'feat-auth',
      action: 'reopened',
      state: 'open',
      at: T3,
    });
    scope = await loadScope('feat-auth');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('restores the scope on reopen when closed arrives before delete', async () => {
    await claim('feat-order');
    await deliverPr({ prNumber: 7, branch: 'feat-order', action: 'opened', at: T1 });
    await deliverPr({
      prNumber: 7,
      branch: 'feat-order',
      action: 'closed',
      state: 'closed',
      at: T2,
    });
    expect(Number((await loadScope('feat-order')).closed_by_pr)).toBe(7);

    await deliverDelete('feat-order');
    await deliverPr({
      prNumber: 7,
      branch: 'feat-order',
      action: 'reopened',
      state: 'open',
      at: T3,
    });
    const scope = await loadScope('feat-order');
    expect(scope.closed_at).toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('never records a fork PR with the same branch name in closed_by_pr', async () => {
    await claim('feat-fork');
    await deliverPr({
      prNumber: 8,
      branch: 'feat-fork',
      action: 'opened',
      headRepoId: 99,
      at: T1,
    });
    await deliverDelete('feat-fork');

    const scope = await loadScope('feat-fork');
    expect(scope.closed_at).not.toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('records only the in-repo PR when a fork PR shares the branch name', async () => {
    await claim('feat-shared');
    await deliverPr({
      prNumber: 9,
      branch: 'feat-shared',
      action: 'opened',
      headRepoId: 99,
      at: T1,
    });
    await deliverPr({ prNumber: 10, branch: 'feat-shared', action: 'opened', at: T2 });
    await deliverDelete('feat-shared');

    const scope = await loadScope('feat-shared');
    expect(scope.closed_at).not.toBeNull();
    expect(Number(scope.closed_by_pr)).toBe(10);
  });

  it('leaves closed_by_pr NULL when more than one open in-repo PR uses the branch', async () => {
    await claim('feat-two');
    await deliverPr({ prNumber: 11, branch: 'feat-two', action: 'opened', at: T1 });
    await deliverPr({ prNumber: 12, branch: 'feat-two', action: 'opened', at: T2 });
    await deliverDelete('feat-two');

    const scope = await loadScope('feat-two');
    expect(scope.closed_at).not.toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it('closes the scope with closed_by_pr NULL when no open PR uses the branch', async () => {
    await claim('feat-none');
    await deliverDelete('feat-none');

    const scope = await loadScope('feat-none');
    expect(scope.closed_at).not.toBeNull();
    expect(scope.closed_by_pr).toBeNull();
  });

  it.each(['labeled', 'edited'])(
    'keeps a newer scope open when an already closed PR is %s',
    async (action) => {
      const branch = `feat-reused-${action}`;
      await claim(branch);
      await deliverPr({ prNumber: 14, branch, action: 'opened', at: T1 });
      await deliverPr({ prNumber: 14, branch, action: 'closed', at: T2 });
      const first = await loadScope(branch);
      expect(Number(first.closed_by_pr)).toBe(14);

      await claim(branch);
      await deliverPr({ prNumber: 14, branch, action, state: 'closed', at: T3 });

      const open = await runtime.db.query(
        'SELECT id FROM branch_scopes WHERE branch = $1 AND closed_at IS NULL',
        [branch],
      );
      expect(open).toHaveLength(1);
      expect(open[0]?.id).not.toBe(first.id);
    },
  );

  it('keeps the scope open when an unknown PR is first seen already closed', async () => {
    await claim('feat-unknown');
    await deliverPr({
      prNumber: 15,
      branch: 'feat-unknown',
      action: 'labeled',
      state: 'closed',
      at: T1,
    });
    expect((await loadScope('feat-unknown')).closed_at).toBeNull();
  });

  it('closes the scope on a later event when the closed event was missed', async () => {
    await claim('feat-missed');
    await deliverPr({ prNumber: 16, branch: 'feat-missed', action: 'opened', at: T1 });
    await deliverPr({
      prNumber: 16,
      branch: 'feat-missed',
      action: 'labeled',
      state: 'closed',
      at: T2,
    });
    const scope = await loadScope('feat-missed');
    expect(scope.closed_at).not.toBeNull();
    expect(Number(scope.closed_by_pr)).toBe(16);
  });

  it.each([
    ['revoked', 'revoked_at'],
    ['frozen', 'frozen_at'],
  ])('does not restore a closed scope whose holder is %s', async (label, column) => {
    const branch = `feat-${label}`;
    await claim(branch);
    await deliverPr({ prNumber: 13, branch, action: 'opened', at: T1 });
    await deliverDelete(branch);
    await deliverPr({ prNumber: 13, branch, action: 'closed', state: 'closed', at: T2 });

    await runtime.db.query(`UPDATE principals SET ${column} = now() WHERE id = $1`, [workerId]);
    await deliverPr({ prNumber: 13, branch, action: 'reopened', state: 'open', at: T3 });

    const scope = await loadScope(branch);
    expect(scope.closed_at).not.toBeNull();
    expect(Number(scope.closed_by_pr)).toBe(13);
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
