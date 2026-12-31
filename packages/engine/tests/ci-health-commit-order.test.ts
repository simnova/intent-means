import { createHmac } from 'node:crypto';
import type { SqlClient } from '@intentmeans/db';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

type Commit = { sha: string; timestamp?: string };
type CiEvent = 'check_suite' | 'workflow_run';

const A: Commit = { sha: 'a'.repeat(40), timestamp: '2026-12-30T10:00:00Z' };
// Later than A, although its local clock time sorts before A's as text.
const B: Commit = { sha: 'b'.repeat(40), timestamp: '2026-12-30T05:05:00-05:00' };
const C: Commit = { sha: 'c'.repeat(40), timestamp: '2026-12-30T10:10:00Z' };

describe('default-branch CI health follows commit order', () => {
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

  describe.each<CiEvent>(['check_suite', 'workflow_run'])('%s', (event) => {
    it('keeps a red commit red when an older commit passes late', async () => {
      await ci(event, B, 'Lint', 'failure');
      const before = await health();
      await ci(event, A, 'Test', 'success');

      expect(await health()).toEqual(before);
      expect(before).toMatchObject({
        status: 'red',
        last_checked_sha: B.sha,
        last_green_sha: null,
        consecutive_red_count: 1,
        failing_checks: [{ name: 'Lint' }],
      });
      expect(await alerts()).toEqual(['flipped_red']);
    });

    it('keeps a green commit green when an older commit fails late', async () => {
      await ci(event, B, 'Lint', 'success');
      const before = await health();
      await ci(event, A, 'Test', 'failure');

      expect(await health()).toEqual(before);
      expect(before).toMatchObject({
        status: 'green',
        last_checked_sha: B.sha,
        last_green_sha: B.sha,
        consecutive_red_count: 0,
        failing_checks: [],
      });
      expect(await alerts()).toEqual([]);
    });
  });

  it('counts red commits even when lint passes first and reruns briefly recover', async () => {
    await ci('workflow_run', A, 'Build', 'success');
    for (const [commit, count] of [
      [B, 1],
      [C, 2],
    ] as const) {
      await ci('check_suite', commit, 'Lint', 'success');
      expect(await health()).toMatchObject({ status: 'green', last_green_sha: commit.sha });
      const red = { status: 'red', last_green_sha: A.sha, consecutive_red_count: count };
      await ci('workflow_run', commit, 'Build', 'failure');
      expect(await health()).toMatchObject(red);
      await ci('workflow_run', commit, 'Build', 'success');
      expect(await health()).toMatchObject({
        status: 'green',
        last_green_sha: commit.sha,
        consecutive_red_count: 0,
      });
      await ci('workflow_run', commit, 'Build', 'failure');
      expect(await health()).toMatchObject(red);
    }
    expect(await alerts()).toEqual(['flipped_red', 'consecutive_red']);
  });

  it('discards a legacy red SHA recorded as green without losing the known streak', async () => {
    await ci('workflow_run', A, 'Build', 'failure');
    await ci('workflow_run', B, 'Build', 'failure');
    await db.query(`UPDATE project_repos SET ci_prior_green_sha = NULL, ci_prior_red_count = NULL,
      ci_last_green_sha = ci_last_checked_sha WHERE github_repo_id = 11`);
    expect(await health()).toMatchObject({ last_green_sha: null, consecutive_red_count: 2 });
    await ci('workflow_run', B, 'Build', 'success');
    await ci('workflow_run', B, 'Build', 'failure');
    expect(await health()).toMatchObject({ last_green_sha: null, consecutive_red_count: 2 });
    expect(await alerts()).toEqual(['flipped_red', 'consecutive_red']);
  });

  it('counts consecutive reds and recovers across in-order commits', async () => {
    await ci('workflow_run', A, 'Test', 'failure');
    await ci('workflow_run', B, 'Test', 'failure');
    expect(await health()).toMatchObject({
      status: 'red',
      last_checked_sha: B.sha,
      consecutive_red_count: 2,
    });
    expect(await alerts()).toEqual(['flipped_red', 'consecutive_red']);

    await ci('workflow_run', C, 'Test', 'success');
    expect(await health()).toMatchObject({
      status: 'green',
      last_checked_sha: C.sha,
      last_green_sha: C.sha,
      consecutive_red_count: 0,
    });
  });

  it('combines several checks and re-runs on one commit', async () => {
    await ci('workflow_run', B, 'Lint', 'failure');
    await ci('workflow_run', B, 'Test', 'success');
    expect(await health()).toMatchObject({ status: 'red', failing_checks: [{ name: 'Lint' }] });

    await ci('workflow_run', B, 'Lint', 'success');
    expect(await health()).toMatchObject({
      status: 'green',
      last_green_sha: B.sha,
      failing_checks: [],
    });
  });

  it('records the latest event when a commit time is missing, invalid or equal', async () => {
    await ci('workflow_run', B, 'Test', 'success');
    await ci('workflow_run', { sha: A.sha }, 'Test', 'failure');
    expect(await health()).toMatchObject({ status: 'red', last_checked_sha: A.sha });

    // A was recorded without a time, so nothing can be older than it.
    await ci('workflow_run', { ...C, timestamp: 'not a date' }, 'Test', 'success');
    expect(await health()).toMatchObject({ status: 'green', last_checked_sha: C.sha });

    await ci('workflow_run', B, 'Test', 'failure');
    await ci('workflow_run', { ...A, timestamp: B.timestamp! }, 'Test', 'success');
    expect(await health()).toMatchObject({ status: 'green', last_checked_sha: A.sha });
  });

  it('keeps the commit time when a later event on the same commit has none', async () => {
    await ci('workflow_run', B, 'Lint', 'failure');
    await ci('workflow_run', { sha: B.sha }, 'Test', 'success');
    await ci('workflow_run', A, 'Test', 'success');
    expect(await health()).toMatchObject({ status: 'red', last_checked_sha: B.sha });
  });

  it('records CI for an older commit after a forced push makes it the tip', async () => {
    await ci('workflow_run', B, 'Test', 'failure');
    await push(A, { forced: true });
    await ci('workflow_run', A, 'Test', 'success');
    expect(await health()).toMatchObject({
      status: 'green',
      last_checked_sha: A.sha,
      last_green_sha: A.sha,
    });
  });

  it('records the forced-push tip even when the dropped commit reports in between', async () => {
    await push(B);
    await push(A, { forced: true });
    await ci('workflow_run', B, 'Test', 'failure');
    await ci('workflow_run', A, 'Test', 'success');
    expect(await health()).toMatchObject({ status: 'green', last_checked_sha: A.sha });
  });

  it('records CI for a normally pushed tip whose commit time is earlier', async () => {
    await push(B);
    await ci('workflow_run', B, 'Test', 'success');
    await push(A);
    await ci('workflow_run', A, 'Test', 'failure');
    expect(await health()).toMatchObject({ status: 'red', last_checked_sha: A.sha });
  });

  it('ignores a late result for a commit that is no longer the tip', async () => {
    await push(A);
    await push(B);
    await push(C, { ref: 'refs/heads/feature' });
    await ci('workflow_run', B, 'Lint', 'failure');
    await ci('workflow_run', A, 'Test', 'success');
    expect(await health()).toMatchObject({ status: 'red', last_checked_sha: B.sha });
  });

  describe('a CI health reset also forgets the commit order', () => {
    beforeEach(async () => {
      await ci('workflow_run', A, 'Test', 'success');
      await ci('workflow_run', B, 'Test', 'failure');
      await push(C);
      await ci('workflow_run', C, 'Test', 'success');
    });

    it('when a repository webhook changes the default branch', async () => {
      await deliver('repository', {
        action: 'edited',
        repository: { id: 11, full_name: 'simnova/demo', default_branch: 'develop' },
      });
      await expectForgotten();
      await ci('workflow_run', A, 'Test', 'failure', 'develop');
      expect(await health()).toMatchObject({ status: 'red', last_checked_sha: A.sha });
    });

    it('when register_repo finds a new default branch', async () => {
      await db.query(`UPDATE project_repos SET default_branch = 'old' WHERE github_repo_id = 11`);
      await registerRepo();
      await expectForgotten();
    });

    it('when register_repo re-activates the repo', async () => {
      await db.query(`UPDATE project_repos SET archived_at = now() WHERE github_repo_id = 11`);
      await registerRepo();
      await expectForgotten();
    });

    async function expectForgotten(): Promise<void> {
      const rows = await db.query(
        `SELECT ci_last_checked_commit_at, default_branch_tip_sha, ci_prior_green_sha, ci_prior_red_count
         FROM project_repos WHERE github_repo_id = 11`,
      );
      expect(rows).toEqual([
        {
          ci_last_checked_commit_at: null,
          default_branch_tip_sha: null,
          ci_prior_green_sha: null,
          ci_prior_red_count: null,
        },
      ]);
    }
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

  async function health(): Promise<Record<string, unknown>> {
    const status = await handleHttpTool(
      runtime,
      'get_repo_status',
      { github_repo_id: 11, refresh: false },
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(status.status).toBe(200);
    const { repos } = status.body as { repos: { default_branch_ci: Record<string, unknown> }[] };
    return repos[0]!.default_branch_ci;
  }

  async function alerts(): Promise<string[]> {
    const rows = await db.query(
      `SELECT payload FROM events WHERE kind = 'ci_health_alert' ORDER BY id`,
    );
    return rows.map((row) => (row.payload as { alert: string }).alert);
  }

  async function ci(
    event: CiEvent,
    commit: Commit,
    name: string,
    conclusion: string,
    branch = 'main',
  ): Promise<void> {
    await deliver(event, {
      action: 'completed',
      [event]: {
        head_branch: branch,
        head_sha: commit.sha,
        conclusion,
        ...(event === 'check_suite' ? { app: { name } } : { name }),
        ...(commit.timestamp
          ? { head_commit: { id: commit.sha, timestamp: commit.timestamp } }
          : {}),
      },
      repository: { id: 11 },
    });
  }

  async function push(
    commit: Commit,
    { forced = false, ref = 'refs/heads/main' } = {},
  ): Promise<void> {
    await deliver('push', { ref, after: commit.sha, forced, repository: { id: 11 } });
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
