import { createHmac } from 'node:crypto';
import type { SqlClient } from '@intentmeans/db';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

type Commit = { sha: string; timestamp?: string };

const A: Commit = { sha: 'a'.repeat(40), timestamp: '2026-12-30T10:00:00Z' };
const B: Commit = { sha: 'b'.repeat(40), timestamp: '2026-12-30T10:05:00Z' };

describe('default-branch CI health ignores fork workflow runs', () => {
  let db: SqlClient;
  let runtime: Runtime;
  let token: string;
  let deliveries: number;

  beforeEach(async () => {
    deliveries = 0;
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
    token = (created.body as { token: string }).token;
    await registerRepo();
  });

  afterEach(async () => {
    await db.close();
  });

  it('ignores a failing fork workflow_run on the fork default branch', async () => {
    const before = await ciColumns();
    await ci(A, 'Test', 'failure', { id: 999, full_name: 'contributor/demo' });

    expect(await ciColumns()).toEqual(before);
    expect(await alerts()).toEqual([]);
  });

  it('ignores a passing fork workflow_run on the fork default branch', async () => {
    const before = await ciColumns();
    await ci(B, 'Test', 'success', { id: 999, full_name: 'contributor/demo' });

    expect(await ciColumns()).toEqual(before);
    expect(before.ci_last_green_sha).toBeNull();
    expect(await alerts()).toEqual([]);
  });

  it('ignores a workflow_run whose head_repository is explicitly null', async () => {
    const before = await ciColumns();
    await ci(A, 'Test', 'failure', null);

    expect(await ciColumns()).toEqual(before);
    expect(await alerts()).toEqual([]);
  });

  it('records a workflow_run whose head_repository matches the registered repo', async () => {
    await ci(A, 'Test', 'success', { id: 11, full_name: 'simnova/demo' });
    expect(await ciColumns()).toMatchObject({
      ci_health_status: 'green',
      ci_last_checked_sha: A.sha,
      ci_last_green_sha: A.sha,
    });

    await ci(B, 'Test', 'failure', { id: 11, full_name: 'simnova/demo' });
    expect(await ciColumns()).toMatchObject({
      ci_health_status: 'red',
      ci_last_checked_sha: B.sha,
      ci_consecutive_red_count: 1,
    });
    expect(await alerts()).toEqual(['flipped_red']);
  });

  it('keeps recording workflow_run payloads that omit head_repository', async () => {
    await ci(A, 'Test', 'success', undefined);
    expect(await ciColumns()).toMatchObject({
      ci_health_status: 'green',
      ci_last_checked_sha: A.sha,
      ci_last_green_sha: A.sha,
    });
  });

  it('keeps recording check_suite events as before', async () => {
    await deliver('check_suite', {
      action: 'completed',
      check_suite: {
        head_branch: 'main',
        head_sha: A.sha,
        conclusion: 'success',
        app: { name: 'CI' },
        head_commit: { id: A.sha, timestamp: A.timestamp },
      },
      repository: { id: 11 },
    });
    expect(await ciColumns()).toMatchObject({
      ci_health_status: 'green',
      ci_last_checked_sha: A.sha,
      ci_last_green_sha: A.sha,
    });
  });

  async function registerRepo(): Promise<void> {
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(registered.status).toBe(200);
  }

  async function ciColumns(): Promise<Record<string, unknown>> {
    const rows = await db.query(
      `SELECT ci_health_status, ci_last_green_sha, ci_last_checked_sha,
              ci_last_checked_commit_at, ci_health_updated_at,
              ci_consecutive_red_count, ci_failing_checks, default_branch_tip_sha
       FROM project_repos WHERE github_repo_id = 11`,
    );
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  async function alerts(): Promise<string[]> {
    const rows = await db.query(
      `SELECT payload FROM events WHERE kind = 'ci_health_alert' ORDER BY id`,
    );
    return rows.map((row) => (row.payload as { alert: string }).alert);
  }

  async function ci(
    commit: Commit,
    name: string,
    conclusion: string,
    headRepository: { id: number; full_name: string } | null | undefined,
  ): Promise<void> {
    await deliver('workflow_run', {
      action: 'completed',
      workflow_run: {
        head_branch: 'main',
        head_sha: commit.sha,
        conclusion,
        name,
        ...(headRepository === undefined ? {} : { head_repository: headRepository }),
        ...(commit.timestamp
          ? { head_commit: { id: commit.sha, timestamp: commit.timestamp } }
          : {}),
      },
      repository: { id: 11 },
    });
  }

  async function deliver(event: string, payload: Record<string, unknown>): Promise<void> {
    const body = JSON.stringify({ ...payload, installation: { id: 22 }, sender: { id: 1 } });
    const signature = createHmac('sha256', 'webhook-secret').update(body).digest('hex');
    deliveries += 1;
    const result = await handleWebhook(
      runtime,
      body,
      new Headers({
        'x-hub-signature-256': `sha256=${signature}`,
        'x-github-delivery': `d-${deliveries}`,
        'x-github-event': event,
      }),
    );
    expect(result).toMatchObject({ status: 202, body: { accepted: true } });
  }
});
