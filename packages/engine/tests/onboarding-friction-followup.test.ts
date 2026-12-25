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

async function deliverPr(
  github: FakeGithubClient,
  runtime: Runtime,
  prNumber: number,
  branch: string,
  sha: string,
  actor: number,
) {
  github.pulls.set(`simnova/demo#${prNumber}`, {
    number: prNumber,
    head_sha: sha,
    head_branch: branch,
    html_url: `https://github.com/simnova/demo/pull/${prNumber}`,
  });
  const payload = JSON.stringify({
    action: 'opened',
    number: prNumber,
    pull_request: {
      number: prNumber,
      state: 'open',
      merged: false,
      user: { id: actor },
      head: { sha, ref: branch, repo: { id: 11 } },
      base: { ref: 'main' },
    },
    repository: { id: 11 },
    installation: { id: 22 },
    sender: { id: actor },
  });
  const result = await handleWebhook(
    runtime,
    payload,
    signedHeaders(payload, `d-pr-${prNumber}-${sha}`, 'pull_request'),
  );
  expect(result.status).toBe(202);
}

describe('worker principals without github_user_id - reconcile', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;

  beforeEach(async () => {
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
    github.files.set('simnova/demo#3', [
      { filename: 'packages/auth/index.ts', status: 'modified' },
    ]);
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
      { role: 'worker', label: 'agent' },
      auth(ownerToken),
    );
    workerToken = (worker.body as { token: string }).token;
    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    await handleHttpTool(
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
    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-null', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('evaluates a PR without throwing when a worker principal has no github_user_id', async () => {
    await deliverPr(github, runtime, 3, 'feat-null', SHA, 999);
    const count = await reconcileOnce(runtime, 'eval-null');
    expect(typeof count).toBe('number');
    const rows = await runtime.db.query(
      `SELECT scope_status FROM pr_evaluations WHERE pr_number = 3`,
    );
    expect(rows[0]?.scope_status).toBeTruthy();
    // scope held by null worker does not grant provenance to author 999
    expect(rows[0]?.scope_status).toBe('fault');
  });

  it('revoking a worker without github_user_id does not throw', async () => {
    // find principal id
    const rows = await runtime.db.query(`SELECT id FROM principals WHERE role = 'worker'`);
    const principalId = rows[0]!.id;
    const res = await handleHttpTool(
      runtime,
      'revoke_principal',
      { principal_id: principalId },
      auth(ownerToken),
    );
    expect(res.status).toBe(200);
  });

  it('unfreezing a worker without github_user_id does not throw', async () => {
    const rows = await runtime.db.query(`SELECT id FROM principals WHERE role = 'worker'`);
    const principalId = rows[0]!.id;
    await runtime.db.query(`UPDATE principals SET frozen_at = now() WHERE id = $1`, [principalId]);
    const res = await handleHttpTool(
      runtime,
      'unfreeze_principal',
      { principal_id: principalId, reason: 'reset' },
      auth(ownerToken),
    );
    expect(res.status).toBe(200);
  });
});
