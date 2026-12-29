import { createHmac } from 'node:crypto';
import type { SqlClient } from '@intentmeans/db';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'a'.repeat(40);
const CHECK_A = { name: 'Check A', url: 'https://example.test/checks/a' };
const CHECK_B = { name: 'Check B', url: 'https://example.test/checks/b' };

type RepoRow = {
  ci_health_status: string;
  ci_last_checked_sha: string | null;
  ci_consecutive_red_count: number;
  ci_failing_checks: Array<{ name: string; url?: string }>;
};

describe('default-branch CI health under concurrent webhooks', () => {
  let db: SqlClient;
  let runtime: Runtime;

  beforeEach(async () => {
    db = await openTestDb();
    const github = new FakeGithubClient();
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
    const { token } = created.body as { token: string };
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(registered.status).toBe(200);
  });

  afterEach(async () => {
    await db.close();
  });

  it('keeps a failing check when a success for another check arrives at the same time', async () => {
    await Promise.all([
      checkSuite('d-a', CHECK_A, 'failure'),
      checkSuite('d-b', CHECK_B, 'success'),
    ]);

    const row = await loadRow();
    expect(row.ci_health_status).toBe('red');
    expect(row.ci_failing_checks).toEqual([CHECK_A]);
    expect(row.ci_last_checked_sha).toBe(SHA);
  });

  it('keeps both failing checks, counts one consecutive red, and emits one flipped_red alert', async () => {
    await Promise.all([
      checkSuite('d-a', CHECK_A, 'failure'),
      checkSuite('d-b', CHECK_B, 'failure'),
    ]);

    const row = await loadRow();
    expect(row.ci_health_status).toBe('red');
    expect(row.ci_failing_checks).toEqual([CHECK_A, CHECK_B]);
    expect(row.ci_consecutive_red_count).toBe(1);

    const alerts = await db.query(`SELECT payload FROM events WHERE kind = 'ci_health_alert'`);
    expect(alerts.map((alert) => (alert.payload as { alert: string }).alert)).toEqual([
      'flipped_red',
    ]);
  });

  async function checkSuite(
    deliveryId: string,
    check: { name: string; url: string },
    conclusion: string,
  ): Promise<void> {
    const body = JSON.stringify({
      action: 'completed',
      check_suite: {
        head_branch: 'main',
        head_sha: SHA,
        conclusion,
        url: check.url,
        app: { name: check.name },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const signature = createHmac('sha256', 'webhook-secret').update(body).digest('hex');
    const result = await handleWebhook(
      runtime,
      body,
      new Headers({
        'x-hub-signature-256': `sha256=${signature}`,
        'x-github-delivery': deliveryId,
        'x-github-event': 'check_suite',
      }),
    );
    expect(result).toMatchObject({ status: 202 });
  }

  async function loadRow(): Promise<RepoRow> {
    const rows = await db.query(`SELECT * FROM project_repos WHERE github_repo_id = $1`, [11]);
    return rows[0] as RepoRow;
  }
});
