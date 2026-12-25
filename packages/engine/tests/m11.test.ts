import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleMcp,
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
const SHA2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA3 = 'cccccccccccccccccccccccccccccccccccccccc';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

describe('M1.1 hardening with PGLite', () => {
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
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('surfaces default-branch protection on register_repo, status, and the capsule', async () => {
    github.setDefaultBranchProtection('unprotected', ['direct pushes allowed']);
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    expect(registered.status).toBe(200);
    const body = registered.body as {
      default_branch_protection: { status: string; checked_at: string | null };
      default_branch_ci: { status: string };
    };
    expect(body.default_branch_protection.status).toBe('unprotected');
    expect(body.default_branch_protection.checked_at).toBeTruthy();
    expect(body.default_branch_ci.status).toBe('unknown');

    const status = await handleHttpTool(
      runtime,
      'get_repo_status',
      { github_repo_id: 11 },
      auth(ownerToken),
    );
    expect(status.status).toBe(200);
    expect(
      (status.body as { repos: Array<{ default_branch_protection: { status: string } }> }).repos[0]
        ?.default_branch_protection.status,
    ).toBe('unprotected');

    const capsule = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11 },
      auth(workerToken),
    );
    const capsuleBody = capsule.body as {
      repos: Array<{ default_branch_protection: { status: string } }>;
    };
    expect(capsuleBody.repos[0]?.default_branch_protection.status).toBe('unprotected');
  });

  it('rejects set_enforcement_status(enforced) when the default branch is unprotected or unknown', async () => {
    await registerRepo();
    github.setDefaultBranchProtection('unprotected', ['direct pushes allowed']);
    const unprotected = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(unprotected.status).toBe(422);
    expect((unprotected.body as { error: string; message: string }).error).toBe(
      'DEFAULT_BRANCH_UNPROTECTED',
    );
    expect((unprotected.body as { message: string }).message).toMatch(/pull request/i);

    github.failProtectionInspect = true;
    const unknown = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(unknown.status).toBe(422);
    expect((unknown.body as { error: string }).error).toBe('DEFAULT_BRANCH_UNPROTECTED');
  });

  it('allows set_enforcement_status(enforced) when the default branch is protected', async () => {
    await registerRepo();
    github.setDefaultBranchProtection('protected');
    github.protection = { ok: true, reasons: [] };
    const enforced = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(enforced.status).toBe(200);
    const rows = await runtime.db.query(
      `SELECT enforcement_status, default_branch_protection FROM project_repos WHERE github_repo_id = 11`,
    );
    expect(rows[0]?.enforcement_status).toBe('enforced');
    expect(rows[0]?.default_branch_protection).toBe('protected');
  });

  it('ingests default-branch check_suite and workflow_run events and tracks consecutive red', async () => {
    await registerRepo();
    await deliverCheckSuite('d-ci-1', SHA, 'main', 'failure', 'CI');
    let health = await loadHealth();
    expect(health.ci_health_status).toBe('red');
    expect(health.ci_consecutive_red_count).toBe(1);
    expect(health.ci_last_checked_sha).toBe(SHA);
    expect(health.ci_failing_checks).toEqual([
      { name: 'CI', url: 'https://api.github.com/repos/simnova/demo/check-suites/1/check-runs' },
    ]);

    await deliverCheckSuite('d-ci-1', SHA, 'main', 'failure', 'CI');
    health = await loadHealth();
    expect(health.ci_consecutive_red_count).toBe(1);

    await deliverWorkflowRun('d-ci-2', SHA2, 'main', 'failure', 'Lint');
    health = await loadHealth();
    expect(health.ci_health_status).toBe('red');
    expect(health.ci_consecutive_red_count).toBe(2);
    expect(health.ci_last_checked_sha).toBe(SHA2);

    const alerts = await runtime.db.query(
      `SELECT payload FROM events WHERE kind = 'ci_health_alert' ORDER BY id ASC`,
    );
    expect(alerts).toHaveLength(2);
    expect((alerts[0]?.payload as { alert: string } | undefined)?.alert).toBe('flipped_red');
    expect((alerts[1]?.payload as { alert: string } | undefined)?.alert).toBe('consecutive_red');

    await deliverWorkflowRun('d-ci-3', SHA3, 'main', 'success', 'Lint');
    health = await loadHealth();
    expect(health.ci_health_status).toBe('green');
    expect(health.ci_consecutive_red_count).toBe(0);
    expect(health.ci_last_green_sha).toBe(SHA3);
    expect(health.ci_failing_checks).toEqual([]);
  });

  it('ignores non-default-branch CI events and keeps CI red from blocking merge gating', async () => {
    await registerRepo();
    github.protection = { ok: true, reasons: [] };
    await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    await deliverCheckSuite('d-feature', SHA, 'feat-auth', 'failure', 'CI');
    let health = await loadHealth();
    expect(health.ci_health_status).toBe('unknown');

    await deliverWorkflowRun('d-main-red', SHA, 'main', 'failure', 'CI');
    health = await loadHealth();
    expect(health.ci_health_status).toBe('red');

    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-auth', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    github.files.set('simnova/demo#1', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-1',
        github_repo_id: 11,
        head_sha: SHA,
        kind: 'owner_review',
        uri: 'https://example.test/review/1',
        result: 'pass',
        tier: 'real_surface_verdict',
      },
      auth(ownerToken),
    );
    await deliverPr(1, 'feat-auth', SHA, 42);
    await reconcileOnce(runtime, 'ci-advisory');
    const pr = await runtime.db.query(
      `SELECT scope_status, proof_status FROM pr_evaluations WHERE pr_number = 1`,
    );
    expect(pr[0]?.scope_status).toBe('ok');
    expect(pr[0]?.proof_status).toBe('verified');
    expect(github.checkRuns.at(-1)?.conclusion).toBe('success');

    const capsule = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'intentmeans_get_repo_status', arguments: { github_repo_id: 11 } },
      },
      auth(ownerToken),
    );
    const structured = (
      capsule.body as {
        result: { structuredContent: { repos: Array<{ default_branch_ci: { status: string } }> } };
      }
    ).result.structuredContent;
    expect(structured.repos[0]?.default_branch_ci.status).toBe('red');
  });

  async function registerRepo() {
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    expect(registered.status).toBe(200);
  }

  async function loadHealth() {
    const rows = await runtime.db.query(`SELECT * FROM project_repos WHERE github_repo_id = 11`);
    return rows[0] as {
      ci_health_status: string;
      ci_consecutive_red_count: number;
      ci_last_checked_sha: string | null;
      ci_last_green_sha: string | null;
      ci_failing_checks: Array<{ name: string; url?: string }>;
    };
  }

  async function deliverCheckSuite(
    delivery: string,
    sha: string,
    branch: string,
    conclusion: string,
    appName: string,
  ) {
    const payload = JSON.stringify({
      action: 'completed',
      check_suite: {
        head_branch: branch,
        head_sha: sha,
        conclusion,
        check_runs_url: 'https://api.github.com/repos/simnova/demo/check-suites/1/check-runs',
        app: { name: appName },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, delivery, 'check_suite'),
    );
    expect(result.status).toBe(202);
  }

  async function deliverWorkflowRun(
    delivery: string,
    sha: string,
    branch: string,
    conclusion: string,
    name: string,
  ) {
    const payload = JSON.stringify({
      action: 'completed',
      workflow_run: {
        head_branch: branch,
        head_sha: sha,
        conclusion,
        name,
        html_url: `https://github.com/simnova/demo/actions/runs/${sha.slice(0, 7)}`,
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, delivery, 'workflow_run'),
    );
    expect(result.status).toBe(202);
  }

  async function deliverPr(prNumber: number, branch: string, sha: string, actor: number) {
    github.seedPr('simnova/demo', prNumber, {
      head_sha: sha,
      head_branch: branch,
      base_branch: 'main',
      state: 'open',
      updated_at: '2026-12-24T00:00:00.000Z',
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
      signedHeaders(payload, `d-pr-${prNumber}`, 'pull_request'),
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
