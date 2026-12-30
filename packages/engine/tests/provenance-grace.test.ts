import { createHmac } from 'node:crypto';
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
import { openTestDb } from './helpers/db.js';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('provenance grace', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  beforeEach(async () => {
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
      { name: 'Demo', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-owner' },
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
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);
    github.protection = { ok: true, reasons: [] };
    const enforced = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(enforced.status).toBe(200);

    github.files.set('simnova/demo#1', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr(1, 'feat-auth', SHA, 42);
    await runtime.db.query(
      "UPDATE pr_evaluations SET head_pushed_at = now() - interval '2 seconds'",
    );
    await reconcileOnce(runtime, 'opened');
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function faults() {
    return runtime.db.query(
      "SELECT kind FROM events WHERE kind IN ('principal_frozen', 'unattributed_fault')",
    );
  }

  it('blocks once and wakes immediately when the worker claims scope', async () => {
    const [row] = await runtime.db.query(`SELECT scope_status, needs_eval, details,
      next_run_at = head_pushed_at + interval '60 seconds' AS scheduled FROM pr_evaluations`);
    expect(row).toMatchObject({ scope_status: 'fault', needs_eval: true, scheduled: true });
    expect(JSON.stringify(row?.details)).toContain('provenance pending');
    expect(github.checkRuns.at(-1)?.conclusion).toBe('failure');
    await reconcileOnce(runtime, 'early');
    expect(
      await runtime.db.query("SELECT kind FROM events WHERE kind = 'pr_evaluated'"),
    ).toHaveLength(1);
    const claim = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-auth', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    expect(claim.status).toBe(200);
    await reconcileOnce(runtime, 'claimed');
    expect(await runtime.db.query('SELECT scope_status, needs_eval FROM pr_evaluations')).toEqual([
      { scope_status: 'ok', needs_eval: false },
    ]);
    expect(await faults()).toEqual([]);
  });

  it('freezes an unclaimed worker at the scheduled retry without another webhook', async () => {
    expect(await faults()).toEqual([]);
    await runtime.db.query(`UPDATE pr_evaluations SET head_pushed_at = head_pushed_at - interval '1 minute',
      next_run_at = next_run_at - interval '1 minute'`);
    await reconcileOnce(runtime, 'expired');
    expect(await faults()).toEqual([{ kind: 'principal_frozen' }]);
    const [worker] = await runtime.db.query(
      'SELECT frozen_at, freeze_reason FROM principals WHERE github_user_id = 42',
    );
    expect(worker?.frozen_at).toBeTruthy();
    expect(worker?.freeze_reason).toContain('FAULT missing provenance');
  });

  async function deliverPr(prNumber: number, branch: string, sha: string, actor: number) {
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
