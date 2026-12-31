import { createHmac } from 'node:crypto';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
} from '@intentmeans/engine';
import { FakeGithubClient, UnconfiguredGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO = 'simnova/demo';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const T1 = '2026-12-24T00:00:00Z';
const T2 = '2026-12-24T00:01:00Z';
const T3 = '2026-12-24T00:02:00Z';
const WORKER_ID = 42;

type SeedOptions = {
  sha?: string;
  at?: string;
  state?: string;
  headRepoId?: number | null;
  authorId?: number;
};

describe('register_repo loads already-open PRs', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let deliverySeq: number;

  beforeEach(async () => {
    deliverySeq = 0;
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: 11,
      full_name: REPO,
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    runtime = createRuntime(await openTestDb(), github, {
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
    await tool('create_principal', { role: 'worker', github_user_id: WORKER_ID });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('queues each open PR so the console, reconcile and reevaluate_pr can use it', async () => {
    seedOpenPr(1);
    seedOpenPr(2, { sha: SHA_B });
    seedOpenPr(3, { state: 'closed' });

    expect((await register()).open_prs).toEqual({ status: 'loaded', listed: 2, queued: 2 });

    const rows = await prRows();
    expect(rows.map((row) => Number(row.pr_number))).toEqual([1, 2]);
    for (const row of rows) {
      expect(row).toMatchObject({ pr_state: 'open', needs_eval: true, scope_status: null });
      expect(Number(row.pr_author_gh_id)).toBe(WORKER_ID);
    }
    expect(github.checkRuns).toHaveLength(0);

    const state = await tool('get_console_state', {});
    expect(JSON.stringify(state.body)).toContain(SHA_A);
    expect(JSON.stringify(state.body)).toContain(SHA_B);

    expect((await tool('reevaluate_pr', { github_repo_id: 11, pr_number: 1 })).status).toBe(200);
    await reconcileOnce(runtime, 'open-prs');
    for (const row of await prRows()) {
      expect(row.evaluated_at).not.toBeNull();
      expect(row.scope_status).not.toBeNull();
    }
    expect(new Set(github.checkRuns.map((run) => run.headSha))).toEqual(new Set([SHA_A, SHA_B]));
  });

  it('records more than 100 open PRs', async () => {
    for (let number = 1; number <= 130; number += 1) seedOpenPr(number);
    expect((await register()).open_prs).toEqual({ status: 'loaded', listed: 130, queued: 130 });
    expect(await prRows()).toHaveLength(130);
  });

  it('says the list is incomplete when the listing was capped', async () => {
    seedOpenPr(1);
    github.openPullListingComplete = false;
    expect((await register()).open_prs).toMatchObject({
      status: 'incomplete',
      queued: 1,
      message: expect.stringContaining('incomplete'),
    });
  });

  it('repairs a connected repo on re-registration and keeps existing results', async () => {
    seedOpenPr(1);
    await register();
    await reconcileOnce(runtime, 'first');
    const before = await prRow(1);
    expect(before.scope_status).not.toBeNull();

    seedOpenPr(1, { sha: SHA_B, at: T2 });
    seedOpenPr(2);
    expect((await register()).open_prs).toEqual({ status: 'loaded', listed: 2, queued: 1 });
    expect(await prRow(1)).toEqual(before);
    expect(await prRow(2)).toMatchObject({ pr_state: 'open', needs_eval: true });
  });

  it('loads PRs opened while the repo was archived', async () => {
    await register();
    expect((await tool('unregister_repo', { github_repo_id: 11 })).status).toBe(200);
    seedOpenPr(4);
    await deliverPr(4, 'opened', { sha: SHA_A, at: T1 });
    expect(await prRows()).toHaveLength(0);

    expect((await register()).open_prs).toEqual({ status: 'loaded', listed: 1, queued: 1 });
    expect(await prRow(4)).toMatchObject({ pr_state: 'open', needs_eval: true });
  });

  it('keeps the rows of webhooks that land during the listing', async () => {
    seedOpenPr(1);
    seedOpenPr(2);
    const list = github.listOpenPullRequests.bind(github);
    github.listOpenPullRequests = async (installationId, repoFullName) => {
      const stale = await list(installationId, repoFullName);
      await deliverPr(1, 'synchronize', { sha: SHA_B, at: T2 });
      await deliverPr(2, 'closed', { sha: SHA_A, at: T2, state: 'closed' });
      return stale;
    };

    expect((await register()).open_prs).toEqual({ status: 'loaded', listed: 2, queued: 0 });
    const pushed = await prRow(1);
    expect(pushed.head_sha).toBe(SHA_B);
    expect(Number(pushed.last_sender_gh_id)).toBe(WORKER_ID);
    expect((await prRow(2)).pr_state).toBe('closed');
  });

  it('reopens a closed row only when GitHub lists the PR as open later', async () => {
    await register();
    for (const number of [1, 2]) {
      await deliverPr(number, 'closed', { sha: SHA_A, at: T2, state: 'closed' });
    }
    seedOpenPr(1, { at: T3 });
    seedOpenPr(2, { at: T2 });

    expect((await register()).open_prs).toEqual({ status: 'loaded', listed: 2, queued: 1 });
    expect(await prRow(1)).toMatchObject({ pr_state: 'open', needs_eval: true });
    expect((await prRow(2)).pr_state).toBe('closed');
  });

  it('keeps fork ids and stores a deleted fork as 0, never as in-repo', async () => {
    seedOpenPr(1, { headRepoId: 77 });
    seedOpenPr(2, { headRepoId: null });
    seedOpenPr(3);
    await register();
    expect((await prRows()).map((row) => Number(row.head_repo_id))).toEqual([77, 0, 11]);
  });

  it('stores an unknown sender and freezes nobody for a faulty PR', async () => {
    seedOpenPr(1);
    seedOpenPr(2, { sha: SHA_B, authorId: 1 });
    await register();
    expect((await prRows()).map((row) => Number(row.last_sender_gh_id))).toEqual([0, 0]);

    await runtime.db.query(`UPDATE project_repos SET enforcement_status = 'enforced'`);
    await runtime.db.query(
      `UPDATE pr_evaluations SET head_pushed_at = now() - interval '5 minutes'`,
    );
    await reconcileOnce(runtime, 'faults');

    // PR 2 is authored by the owner, who is exempt only when also the known sender.
    expect((await prRows()).map((row) => row.scope_status)).toEqual(['fault', 'fault']);
    const frozen = await runtime.db.query(`SELECT id FROM principals WHERE frozen_at IS NOT NULL`);
    expect(frozen).toHaveLength(0);
  });

  it('registers the repo and says so when the open PRs could not be listed', async () => {
    seedOpenPr(1);
    const notLoaded = {
      status: 'not_loaded',
      listed: null,
      queued: 0,
      message: expect.stringContaining('not loaded'),
    };
    github.failListOpenPullRequests = true;
    expect((await register()).open_prs).toEqual(notLoaded);

    const unconfigured = new UnconfiguredGithubClient();
    const list = github.listOpenPullRequests;
    github.listOpenPullRequests = () => unconfigured.listOpenPullRequests();
    expect((await register()).open_prs).toEqual(notLoaded);
    expect(await prRows()).toHaveLength(0);

    github.listOpenPullRequests = list;
    github.failListOpenPullRequests = false;
    expect((await register()).open_prs).toEqual({ status: 'loaded', listed: 1, queued: 1 });
  });

  function seedOpenPr(number: number, options: SeedOptions = {}): void {
    github.seedPr(REPO, number, {
      head_sha: options.sha ?? SHA_A,
      head_branch: `feat-${number}`,
      state: options.state ?? 'open',
      updated_at: options.at ?? T1,
    });
    github.pullOrigins.set(`${REPO}#${number}`, {
      head_repo_id: options.headRepoId === undefined ? 11 : options.headRepoId,
      author_id: options.authorId ?? WORKER_ID,
    });
  }

  function tool(name: string, body: Record<string, unknown>) {
    return handleHttpTool(
      runtime,
      name,
      body,
      new Headers({ authorization: `Bearer ${ownerToken}` }),
    );
  }

  async function register(): Promise<Record<string, unknown>> {
    const result = await tool('register_repo', {
      github_repo_id: 11,
      installation_id: 22,
      github_oauth_token: 'oauth-owner',
    });
    expect(result.status).toBe(200);
    return result.body as Record<string, unknown>;
  }

  const prRows = () => runtime.db.query('SELECT * FROM pr_evaluations ORDER BY pr_number');

  const prRow = async (number: number) =>
    (await runtime.db.query('SELECT * FROM pr_evaluations WHERE pr_number = $1', [number]))[0]!;

  async function deliverPr(
    number: number,
    action: string,
    options: { sha: string; at: string; state?: string },
  ): Promise<void> {
    const payload = JSON.stringify({
      action,
      number,
      pull_request: {
        number,
        state: options.state ?? 'open',
        merged: false,
        updated_at: options.at,
        user: { id: WORKER_ID },
        head: { sha: options.sha, ref: `feat-${number}`, repo: { id: 11 } },
        base: { ref: 'main' },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: WORKER_ID },
    });
    deliverySeq += 1;
    const signature = createHmac('sha256', 'webhook-secret').update(payload).digest('hex');
    const result = await handleWebhook(
      runtime,
      payload,
      new Headers({
        'x-hub-signature-256': `sha256=${signature}`,
        'x-github-delivery': `open-prs-${deliverySeq}`,
        'x-github-event': 'pull_request',
      }),
    );
    expect(result.status).toBe(202);
  }
});
