import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA3 = 'cccccccccccccccccccccccccccccccccccccccc';
const CHECK_RUNS_URL = 'https://api.github.com/repos/simnova/demo/check-suites/1/check-runs';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

type HealthSnapshot = {
  enforcement_status: string;
  ci_health_status: string;
  ci_last_green_sha: string | null;
  ci_last_checked_sha: string | null;
  ci_health_updated_at: string | null;
  ci_consecutive_red_count: number;
  ci_failing_checks: Array<{ name: string; url?: string }>;
  default_branch_protection: string;
  default_branch_protection_checked_at: string | null;
};

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : String(value);
}

describe('default-branch change resets CI and protection health', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;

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

  it('resets stale CI/protection health when the default branch changes, keeps enforcement, and re-queues old/new-base PRs', async () => {
    await registerRepo();
    await seedStaleHealth();
    await deliverPr(1, 'feat-1', 'main', SHA);
    await deliverPr(2, 'feat-2', 'develop', SHA2);
    await deliverPr(3, 'feat-3', 'release', SHA3);
    await runtime.db.query(`UPDATE pr_evaluations SET needs_eval = false`);
    const before = await loadPrGenerations();

    await deliverRepository('d-repo-branch-change', 'simnova/demo', 'develop');

    const health = await loadHealth();
    expect(health).toEqual({
      enforcement_status: 'enforced',
      ci_health_status: 'unknown',
      ci_last_green_sha: null,
      ci_last_checked_sha: null,
      ci_health_updated_at: null,
      ci_consecutive_red_count: 0,
      ci_failing_checks: [],
      default_branch_protection: 'unknown',
      default_branch_protection_checked_at: null,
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
        repos: Array<{
          default_branch: string;
          enforcement_status: string;
          default_branch_protection: { status: string; checked_at: string | null };
          default_branch_ci: {
            status: string;
            last_green_sha: string | null;
            last_checked_sha: string | null;
            consecutive_red_count: number;
            failing_checks: unknown[];
            updated_at: string | null;
          };
        }>;
      }
    ).repos[0];
    expect(repo?.default_branch).toBe('develop');
    expect(repo?.enforcement_status).toBe('enforced');
    expect(repo?.default_branch_protection).toEqual({
      status: 'unknown',
      checked_at: null,
      degraded: false,
    });
    expect(repo?.default_branch_ci).toEqual({
      status: 'unknown',
      last_green_sha: null,
      last_checked_sha: null,
      consecutive_red_count: 0,
      failing_checks: [],
      updated_at: null,
    });

    const after = await loadPrGenerations();
    expect(after.get(1)).toEqual({
      base_branch: 'main',
      needs_eval: true,
      eval_generation: (before.get(1)?.eval_generation ?? 0) + 1,
    });
    expect(after.get(2)).toEqual({
      base_branch: 'develop',
      needs_eval: true,
      eval_generation: (before.get(2)?.eval_generation ?? 0) + 1,
    });
    expect(after.get(3)).toEqual(before.get(3));
  });

  it('leaves CI/protection health unchanged when a repository event keeps the same default branch', async () => {
    await registerRepo();
    await seedStaleHealth();
    const before = await loadHealth();

    await deliverRepository('d-repo-rename', 'simnova/demo-renamed', 'main');

    expect(await loadHealth()).toEqual(before);
    const rows = await runtime.db.query(
      `SELECT repo_full_name, default_branch FROM project_repos WHERE github_repo_id = 11`,
    );
    expect(rows[0]?.repo_full_name).toBe('simnova/demo-renamed');
    expect(rows[0]?.default_branch).toBe('main');
  });

  it('ignores check_suite events on the old branch and sets health from the new branch alone', async () => {
    await registerRepo();
    await seedStaleHealth();
    await deliverRepository('d-repo-branch-change-2', 'simnova/demo', 'develop');

    await deliverCheckSuite('d-old-branch-ci', SHA3, 'main', 'success', 'CI');
    let health = await loadHealth();
    expect(health.ci_health_status).toBe('unknown');
    expect(health.ci_last_green_sha).toBeNull();
    expect(health.ci_last_checked_sha).toBeNull();
    expect(health.ci_health_updated_at).toBeNull();
    expect(health.ci_consecutive_red_count).toBe(0);
    expect(health.ci_failing_checks).toEqual([]);

    await deliverCheckSuite('d-new-branch-ci', SHA3, 'develop', 'failure', 'CI');
    health = await loadHealth();
    expect(health.ci_health_status).toBe('red');
    expect(health.ci_last_green_sha).toBeNull();
    expect(health.ci_last_checked_sha).toBe(SHA3);
    expect(health.ci_health_updated_at).not.toBeNull();
    expect(health.ci_consecutive_red_count).toBe(1);
    expect(health.ci_failing_checks).toEqual([{ name: 'CI', url: CHECK_RUNS_URL }]);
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

  async function seedStaleHealth() {
    await runtime.db.query(
      `UPDATE project_repos
       SET enforcement_status = 'enforced',
           ci_health_status = 'red',
           ci_last_green_sha = $1,
           ci_last_checked_sha = $2,
           ci_health_updated_at = now(),
           ci_consecutive_red_count = 3,
           ci_failing_checks = $3::jsonb,
           default_branch_protection = 'protected',
           default_branch_protection_checked_at = now()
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
      default_branch_protection: String(row.default_branch_protection),
      default_branch_protection_checked_at: isoOrNull(row.default_branch_protection_checked_at),
    };
  }

  async function loadPrGenerations() {
    const rows = await runtime.db.query(
      `SELECT pr_number, base_branch, needs_eval, eval_generation FROM pr_evaluations ORDER BY pr_number ASC`,
    );
    return new Map(
      rows.map((row) => [
        Number(row.pr_number),
        {
          base_branch: String(row.base_branch),
          needs_eval: row.needs_eval === true,
          eval_generation: Number(row.eval_generation),
        },
      ]),
    );
  }

  async function deliverRepository(delivery: string, fullName: string, defaultBranch: string) {
    const payload = JSON.stringify({
      action: 'edited',
      repository: { id: 11, full_name: fullName, default_branch: defaultBranch },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, delivery, 'repository'),
    );
    expect(result.status).toBe(202);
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

  async function deliverPr(prNumber: number, branch: string, base: string, sha: string) {
    github.seedPr('simnova/demo', prNumber, {
      head_sha: sha,
      head_branch: branch,
      base_branch: base,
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
        user: { id: 42 },
        head: { sha, ref: branch, repo: { id: 11 } },
        base: { ref: base },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 42 },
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
