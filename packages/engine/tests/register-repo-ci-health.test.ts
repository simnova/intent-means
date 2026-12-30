import { createHmac } from 'node:crypto';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA3 = 'cccccccccccccccccccccccccccccccccccccccc';
const CHECK_RUNS_URL = 'https://api.github.com/repos/simnova/demo/check-suites/1/check-runs';

type HealthSnapshot = {
  enforcement_status: string;
  ci_health_status: string;
  ci_last_green_sha: string | null;
  ci_last_checked_sha: string | null;
  ci_health_updated_at: string | null;
  ci_consecutive_red_count: number;
  ci_failing_checks: Array<{ name: string; url?: string }>;
};

type CiSnapshot = {
  status: string;
  last_green_sha: string | null;
  last_checked_sha: string | null;
  consecutive_red_count: number;
  failing_checks: unknown[];
  updated_at: string | null;
};

const CLEARED_CI: CiSnapshot = {
  status: 'unknown',
  last_green_sha: null,
  last_checked_sha: null,
  consecutive_red_count: 0,
  failing_checks: [],
  updated_at: null,
};

const CLEARED_CI_FIELDS = {
  ci_health_status: 'unknown',
  ci_last_green_sha: null,
  ci_last_checked_sha: null,
  ci_health_updated_at: null,
  ci_consecutive_red_count: 0,
  ci_failing_checks: [] as Array<{ name: string; url?: string }>,
};

describe('register_repo clears stale CI health', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;

  beforeEach(async () => {
    const db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    seedRepoWithDefaultBranch('main');
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    ownerToken = (created.body as { token: string }).token;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('clears CI health when the default branch changed and get_repo_status agrees', async () => {
    await registerRepo();
    await seedStaleHealth();

    // The default branch moved on GitHub and the repository webhook was missed.
    seedRepoWithDefaultBranch('develop');
    const reRegistered = await registerRepo();
    expect(reRegistered.status).toBe(200);
    const body = reRegistered.body as { default_branch: string; default_branch_ci: CiSnapshot };
    expect(body.default_branch).toBe('develop');
    expect(body.default_branch_ci).toEqual(CLEARED_CI);

    expect(await loadHealth()).toEqual({
      enforcement_status: 'enforced',
      ...CLEARED_CI_FIELDS,
    });

    const status = await handleHttpTool(
      runtime,
      'get_repo_status',
      { github_repo_id: 11, refresh: false },
      auth(ownerToken),
    );
    expect(status.status).toBe(200);
    const repo = (
      status.body as {
        repos: Array<{ default_branch: string; default_branch_ci: CiSnapshot }>;
      }
    ).repos[0];
    expect(repo?.default_branch).toBe('develop');
    expect(repo?.default_branch_ci).toEqual(CLEARED_CI);
  });

  it('keeps CI fields when register_repo runs with the same default branch', async () => {
    await registerRepo();
    await seedStaleHealth();
    const before = await loadHealth();

    const again = await registerRepo();
    expect(again.status).toBe(200);

    expect(await loadHealth()).toEqual(before);
    const body = again.body as { default_branch_ci: CiSnapshot };
    expect(body.default_branch_ci.status).toBe('red');
    expect(body.default_branch_ci.last_green_sha).toBe(SHA);
    expect(body.default_branch_ci.last_checked_sha).toBe(SHA2);
    expect(body.default_branch_ci.consecutive_red_count).toBe(3);
  });

  it('clears CI fields when a repo is unregistered and registered again', async () => {
    await registerRepo();
    await seedStaleHealth();

    const unregistered = await handleHttpTool(
      runtime,
      'unregister_repo',
      { github_repo_id: 11 },
      auth(ownerToken),
    );
    expect(unregistered.status).toBe(200);

    const reRegistered = await registerRepo();
    expect(reRegistered.status).toBe(200);
    const body = reRegistered.body as { default_branch_ci: CiSnapshot };
    expect(body.default_branch_ci).toEqual(CLEARED_CI);
    expect(await loadHealth()).toEqual({
      enforcement_status: 'notify_only',
      ...CLEARED_CI_FIELDS,
    });
  });

  it('sets health from a later check_suite on the new default branch alone', async () => {
    await registerRepo();
    await seedStaleHealth();
    seedRepoWithDefaultBranch('develop');
    await registerRepo();

    // Old-branch CI must stay ignored after the branch change.
    await deliverCheckSuite('r-old-branch-ci', SHA3, 'main', 'success', 'CI');
    expect(await loadHealth()).toEqual({
      enforcement_status: 'enforced',
      ...CLEARED_CI_FIELDS,
    });

    await deliverCheckSuite('r-new-branch-ci', SHA3, 'develop', 'failure', 'CI');
    expect(await loadHealth()).toEqual({
      enforcement_status: 'enforced',
      ci_health_status: 'red',
      ci_last_green_sha: null,
      ci_last_checked_sha: SHA3,
      ci_health_updated_at: expect.any(String) as string,
      ci_consecutive_red_count: 1,
      ci_failing_checks: [{ name: 'CI', url: CHECK_RUNS_URL }],
    });
  });

  function seedRepoWithDefaultBranch(defaultBranch: string) {
    github.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: defaultBranch,
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
  }

  async function registerRepo() {
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    expect(registered.status).toBe(200);
    return registered;
  }

  async function seedStaleHealth() {
    await runtime.db.query(
      `UPDATE project_repos
       SET enforcement_status = 'enforced',
           ci_health_status = 'red',
           ci_last_green_sha = $1,
           ci_last_checked_sha = $2,
           ci_health_updated_at = now(),
           ci_consecutive_red_count = 3,
           ci_failing_checks = $3::jsonb
       WHERE github_repo_id = 11`,
      [SHA, SHA2, JSON.stringify([{ name: 'CI', url: CHECK_RUNS_URL }])],
    );
  }

  async function loadHealth(): Promise<HealthSnapshot> {
    const rows = await runtime.db.query(`SELECT * FROM project_repos WHERE github_repo_id = 11`);
    const row = rows[0] as Record<string, unknown>;
    return {
      enforcement_status: String(row.enforcement_status),
      ci_health_status: String(row.ci_health_status),
      ci_last_green_sha: (row.ci_last_green_sha as string | null) ?? null,
      ci_last_checked_sha: (row.ci_last_checked_sha as string | null) ?? null,
      ci_health_updated_at: isoOrNull(row.ci_health_updated_at),
      ci_consecutive_red_count: Number(row.ci_consecutive_red_count),
      ci_failing_checks: row.ci_failing_checks as HealthSnapshot['ci_failing_checks'],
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
        check_runs_url: CHECK_RUNS_URL,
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
});

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : String(value);
}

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
