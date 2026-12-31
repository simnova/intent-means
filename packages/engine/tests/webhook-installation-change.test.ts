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

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SETTLED_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

type GithubWithOwnership = FakeGithubClient & {
  ownsCalls: Array<{ installationId: number; githubRepoId: number }>;
  ownsImpl?: (installationId: number, githubRepoId: number) => Promise<boolean> | boolean;
  getPullRequestCalls: Array<{ installationId: number }>;
  listPullRequestFilesCalls: Array<{ installationId: number }>;
};

function wrapGithub(fake: FakeGithubClient): GithubWithOwnership {
  const ownsCalls: Array<{ installationId: number; githubRepoId: number }> = [];
  const getPullRequestCalls: Array<{ installationId: number }> = [];
  const listPullRequestFilesCalls: Array<{ installationId: number }> = [];
  const wrapped = fake as GithubWithOwnership;
  wrapped.ownsCalls = ownsCalls;
  wrapped.getPullRequestCalls = getPullRequestCalls;
  wrapped.listPullRequestFilesCalls = listPullRequestFilesCalls;
  const origOwns = fake.installationOwnsRepo.bind(fake);
  const origGetPr = fake.getPullRequest.bind(fake);
  const origListFiles = fake.listPullRequestFiles.bind(fake);
  wrapped.installationOwnsRepo = async (installationId: number, githubRepoId: number) => {
    ownsCalls.push({ installationId, githubRepoId });
    if (wrapped.ownsImpl) {
      return await wrapped.ownsImpl(installationId, githubRepoId);
    }
    return origOwns(installationId, githubRepoId);
  };
  wrapped.getPullRequest = async (
    installationId: number,
    repoFullName: string,
    prNumber: number,
  ) => {
    getPullRequestCalls.push({ installationId });
    return origGetPr(installationId, repoFullName, prNumber);
  };
  wrapped.listPullRequestFiles = async (
    installationId: number,
    repoFullName: string,
    prNumber: number,
  ) => {
    listPullRequestFilesCalls.push({ installationId });
    return origListFiles(installationId, repoFullName, prNumber);
  };
  return wrapped;
}

describe('webhook installation id repair', () => {
  let runtime: Runtime;
  let github: GithubWithOwnership;
  let ownerToken: string;
  let deliverySeq = 0;

  beforeEach(async () => {
    deliverySeq = 0;
    const db = await openTestDb();
    const fake = new FakeGithubClient();
    fake.seedUser('oauth-owner', { id: 1, login: 'owner' });
    fake.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    fake.trees.set(`11:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github = wrapGithub(fake);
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
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    github.ownsCalls.length = 0;
    github.getPullRequestCalls.length = 0;
    github.listPullRequestFilesCalls.length = 0;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function deliverPr(options: {
    installationId?: number | string | null;
    delivery?: string;
    signature?: string;
    action?: string;
    prNumber?: number;
    sha?: string;
    branch?: string;
  }) {
    const prNumber = options.prNumber ?? 7;
    const sha = options.sha ?? SHA;
    const branch = options.branch ?? 'feat-auth';
    const payload = JSON.stringify({
      action: options.action ?? 'opened',
      number: prNumber,
      pull_request: {
        number: prNumber,
        state: 'open',
        merged: false,
        updated_at: '2026-12-24T00:00:00Z',
        user: { id: 42 },
        head: { sha, ref: branch, repo: { id: 11 } },
        base: { ref: 'main' },
      },
      repository: { id: 11 },
      ...(options.installationId === undefined
        ? {}
        : options.installationId === null
          ? { installation: null }
          : { installation: { id: options.installationId } }),
      sender: { id: 42 },
    });
    deliverySeq += 1;
    const headers = new Headers({
      'x-hub-signature-256': options.signature ?? signGithubPayload('webhook-secret', payload),
      'x-github-delivery': options.delivery ?? `d-inst-${deliverySeq}`,
      'x-github-event': 'pull_request',
    });
    return handleWebhook(runtime, payload, headers);
  }

  async function repoRow() {
    return (
      await runtime.db.query(
        'SELECT * FROM project_repos WHERE github_repo_id = 11 AND archived_at IS NULL',
      )
    )[0]!;
  }

  async function prRow(prNumber = 7) {
    return (
      await runtime.db.query(
        'SELECT * FROM pr_evaluations WHERE github_repo_id = 11 AND pr_number = $1',
        [prNumber],
      )
    )[0];
  }

  it('stores a verified new installation id and re-queues open PRs and unfinished merge groups for reconcile', async () => {
    // Create an open PR row and back it off as if GitHub was unavailable.
    github.seedPr('simnova/demo', 7, {
      head_sha: SHA,
      head_branch: 'feat-auth',
      base_branch: 'main',
      state: 'open',
    });
    github.files.set('simnova/demo#7', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr({ installationId: 22, prNumber: 7, delivery: 'd-seed-pr' });
    await runtime.db.query(
      `INSERT INTO merge_group_evaluations (github_repo_id, head_sha, project_id, base_branch, needs_eval, eval_generation, next_run_at)
       VALUES (11, $1, (SELECT project_id FROM project_repos WHERE github_repo_id = 11 AND archived_at IS NULL), 'main', true, 3, now() + interval '10 minutes'),
              (11, $2, (SELECT project_id FROM project_repos WHERE github_repo_id = 11 AND archived_at IS NULL), 'main', false, 3, now() + interval '10 minutes')`,
      [SHA, SETTLED_SHA],
    );
    await runtime.db.query(
      `UPDATE pr_evaluations
       SET needs_eval = true, eval_generation = 5, next_run_at = now() + interval '15 minutes',
           attempts = 3, last_error = 'GITHUB_UNAVAILABLE', scope_status = NULL, proof_status = NULL
       WHERE github_repo_id = 11 AND pr_number = 7`,
    );

    // New installation is verified by GitHub.
    github.ownsImpl = (installationId: number, githubRepoId: number) =>
      installationId === 99 && githubRepoId === 11;

    const result = await deliverPr({
      installationId: 99,
      prNumber: 7,
      action: 'synchronize',
      delivery: 'd-reinstall',
    });
    expect(result.status).toBe(202);

    const repo = await repoRow();
    expect(Number(repo.installation_id)).toBe(99);

    const pr = (await prRow(7))!;
    expect(pr.needs_eval).toBe(true);
    expect(Number(pr.eval_generation)).toBeGreaterThan(5);
    expect(new Date(String(pr.next_run_at)).getTime()).toBeLessThanOrEqual(Date.now() + 5000);

    const mg = (
      await runtime.db.query(
        'SELECT * FROM merge_group_evaluations WHERE github_repo_id = 11 AND head_sha = $1',
        [SHA],
      )
    )[0]!;
    expect(mg.needs_eval).toBe(true);
    expect(Number(mg.eval_generation)).toBeGreaterThan(3);
    expect(new Date(String(mg.next_run_at)).getTime()).toBeLessThanOrEqual(Date.now() + 5000);

    // A merge group that already has its result is left alone.
    const settled = (
      await runtime.db.query(
        'SELECT * FROM merge_group_evaluations WHERE github_repo_id = 11 AND head_sha = $1',
        [SETTLED_SHA],
      )
    )[0]!;
    expect(settled.needs_eval).toBe(false);
    expect(Number(settled.eval_generation)).toBe(3);

    // Next reconcile should evaluate using the new installation id.
    github.getPullRequestCalls.length = 0;
    github.listPullRequestFilesCalls.length = 0;
    const evaluated = await reconcileOnce(runtime, 'lease-reinstall');
    expect(evaluated).toBeGreaterThan(0);
    expect(
      github.getPullRequestCalls.some(
        (call: { installationId: number }) => call.installationId === 99,
      ),
    ).toBe(true);
    expect(
      github.listPullRequestFilesCalls.some(
        (call: { installationId: number }) => call.installationId === 99,
      ),
    ).toBe(true);
    expect(
      github.getPullRequestCalls.every(
        (call: { installationId: number }) => call.installationId === 99,
      ),
    ).toBe(true);
  });

  it('keeps the stored id and still processes the event when the new id is not verified', async () => {
    github.ownsImpl = () => false;
    github.seedPr('simnova/demo', 8, {
      head_sha: SHA,
      head_branch: 'feat-unverified',
      base_branch: 'main',
      state: 'open',
    });

    const result = await deliverPr({
      installationId: 99,
      prNumber: 8,
      action: 'opened',
      delivery: 'd-unverified',
      branch: 'feat-unverified',
    });
    expect(result.status).toBe(202);

    const repo = await repoRow();
    expect(Number(repo.installation_id)).toBe(22);
    // Event was still processed.
    const pr = await prRow(8);
    expect(pr).toBeTruthy();
    expect(String(pr!.head_branch)).toBe('feat-unverified');
  });

  it('keeps the stored id and still processes the event when ownership lookup throws', async () => {
    github.ownsImpl = () => {
      throw new Error('github unavailable');
    };
    github.seedPr('simnova/demo', 9, {
      head_sha: SHA,
      head_branch: 'feat-throws',
      base_branch: 'main',
      state: 'open',
    });

    const result = await deliverPr({
      installationId: 99,
      prNumber: 9,
      action: 'opened',
      delivery: 'd-throws',
      branch: 'feat-throws',
    });
    expect(result.status).toBe(202);

    const repo = await repoRow();
    expect(Number(repo.installation_id)).toBe(22);
    const pr = await prRow(9);
    expect(pr).toBeTruthy();
    expect(String(pr!.head_branch)).toBe('feat-throws');
  });

  it('makes no ownership call when installation id is same or missing', async () => {
    github.seedPr('simnova/demo', 10, {
      head_sha: SHA,
      head_branch: 'feat-same',
      base_branch: 'main',
      state: 'open',
    });

    const same = await deliverPr({ installationId: 22, prNumber: 10, delivery: 'd-same' });
    expect(same.status).toBe(202);

    const missing = await deliverPr({
      installationId: undefined,
      prNumber: 10,
      action: 'synchronize',
      delivery: 'd-missing',
    });
    expect(missing.status).toBe(202);

    expect(github.ownsCalls).toEqual([]);
    const repo = await repoRow();
    expect(Number(repo.installation_id)).toBe(22);
  });

  it('changes nothing on a bad signature', async () => {
    const before = await repoRow();
    const result = await deliverPr({
      installationId: 99,
      prNumber: 11,
      delivery: 'd-bad-sig',
      signature: 'sha256=deadbeef',
    }).catch((error) => error);

    expect(result).toMatchObject({ status: 401 });
    expect(github.ownsCalls).toEqual([]);
    const after = await repoRow();
    expect(Number(after.installation_id)).toBe(Number(before.installation_id));
    const pr = await prRow(11);
    expect(pr).toBeUndefined();
  });
});
