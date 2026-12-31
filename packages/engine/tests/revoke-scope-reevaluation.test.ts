import { createHmac } from 'node:crypto';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
  revokeMember,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

function signedHeaders(payload: string, delivery: string, event: string): Headers {
  const signature = `sha256=${createHmac('sha256', 'webhook-secret').update(payload).digest('hex')}`;
  return new Headers({
    'x-hub-signature-256': signature,
    'x-github-delivery': delivery,
    'x-github-event': event,
  });
}

type PrRow = {
  needs_eval: boolean;
  eval_generation: number;
  outcome_id: string | null;
};

describe('revoke re-queues PRs on revoked worker scopes', () => {
  let runtime: Runtime;
  let db: Awaited<ReturnType<typeof openTestDb>>;
  let github: FakeGithubClient;
  let projectId: string;
  let ownerToken: string;
  let ownerId: string;

  beforeEach(async () => {
    db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedUser('oauth-other', { id: 99, login: 'other' });
    github.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.seedRepo({
      id: 12,
      full_name: 'simnova/other',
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
    expect(created.status).toBe(200);
    const body = created.body as { project_id: string; token: string; principal_id: string };
    projectId = body.project_id;
    ownerToken = body.token;
    ownerId = body.principal_id;

    for (const repoId of [11, 12]) {
      const registered = await handleHttpTool(
        runtime,
        'register_repo',
        { github_repo_id: repoId, installation_id: 22, github_oauth_token: 'oauth-owner' },
        auth(ownerToken),
      );
      expect(registered.status).toBe(200);
    }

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
            watch_paths: [
              { github_repo_id: 11, prefix: 'packages/auth/' },
              { github_repo_id: 12, prefix: 'packages/auth/' },
            ],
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
  });

  afterEach(async () => {
    await db.close();
  });

  async function loadPr(repoId: number, prNumber: number): Promise<PrRow> {
    const rows = await runtime.db.query(
      `SELECT needs_eval, eval_generation, outcome_id
       FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [repoId, prNumber],
    );
    const row = rows[0] as {
      needs_eval: boolean;
      eval_generation: number | string;
      outcome_id: string | null;
    };
    return {
      needs_eval: row.needs_eval === true,
      eval_generation: Number(row.eval_generation),
      outcome_id: row.outcome_id ?? null,
    };
  }

  async function deliverPr(args: {
    repoId: number;
    repoFullName: string;
    prNumber: number;
    branch: string;
    authorId: number;
    senderId: number;
    state?: 'open' | 'closed';
  }): Promise<void> {
    const state = args.state ?? 'open';
    github.seedPr(args.repoFullName, args.prNumber, {
      head_sha: SHA,
      head_branch: args.branch,
      base_branch: 'main',
      state,
      updated_at: '2026-12-24T00:00:00.000Z',
    });
    github.files.set(`${args.repoFullName}#${args.prNumber}`, [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    const payload = JSON.stringify({
      action: 'opened',
      number: args.prNumber,
      pull_request: {
        number: args.prNumber,
        state,
        merged: false,
        user: { id: args.authorId },
        head: { sha: SHA, ref: args.branch, repo: { id: args.repoId } },
        base: { ref: 'main' },
      },
      repository: { id: args.repoId },
      installation: { id: 22 },
      sender: { id: args.senderId },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-${args.repoId}-${args.prNumber}`, 'pull_request'),
    );
    expect(result.status).toBe(202);
  }

  async function createWorker(
    githubUserId?: number,
  ): Promise<{ principal_id: string; token: string }> {
    const body: Record<string, unknown> = { role: 'worker' };
    if (githubUserId !== undefined) body.github_user_id = githubUserId;
    const created = await handleHttpTool(runtime, 'create_principal', body, auth(ownerToken));
    expect(created.status).toBe(200);
    return created.body as { principal_id: string; token: string };
  }

  async function claimScope(workerToken: string, repoId: number, branch: string): Promise<string> {
    const claimed = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: repoId, branch, outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    expect(claimed.status).toBe(200);
    return (claimed.body as { scope_id: string }).scope_id;
  }

  async function revokeByTool(principalId: string): Promise<void> {
    const revoked = await handleHttpTool(
      runtime,
      'revoke_principal',
      { principal_id: principalId },
      auth(ownerToken),
    );
    expect(revoked.status).toBe(200);
  }

  async function revokeByMember(principalId: string): Promise<void> {
    await revokeMember(runtime.db, projectId, principalId, ownerId);
  }

  it('revoke_principal re-queues scoped PR when worker has null github_user_id (owner-authored PR)', async () => {
    const worker = await createWorker(undefined);
    const branch = 'wt/null-gh';
    await claimScope(worker.token, 11, branch);

    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 50,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 51,
      branch: 'wt/other-branch',
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 12,
      repoFullName: 'simnova/other',
      prNumber: 50,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 52,
      branch,
      authorId: 1,
      senderId: 1,
      state: 'closed',
    });

    await reconcileOnce(runtime, 'eval');
    const before = await loadPr(11, 50);
    expect(before.needs_eval).toBe(false);
    expect(before.outcome_id).toBe('O-1');

    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = false, eval_generation = 5, next_run_at = now() + interval '1 hour'
       WHERE (github_repo_id = 11 AND pr_number IN (51, 52))
          OR (github_repo_id = 12 AND pr_number = 50)`,
    );
    const beforeOtherBranch = await loadPr(11, 51);
    const beforeOtherRepo = await loadPr(12, 50);
    const beforeClosed = await loadPr(11, 52);

    await revokeByTool(worker.principal_id);

    const after = await loadPr(11, 50);
    expect(after.needs_eval).toBe(true);
    expect(after.eval_generation).toBeGreaterThan(before.eval_generation);

    const otherBranch = await loadPr(11, 51);
    const otherRepo = await loadPr(12, 50);
    const closed = await loadPr(11, 52);
    expect(otherBranch.needs_eval).toBe(false);
    expect(otherBranch.eval_generation).toBe(beforeOtherBranch.eval_generation);
    expect(otherRepo.needs_eval).toBe(false);
    expect(otherRepo.eval_generation).toBe(beforeOtherRepo.eval_generation);
    expect(closed.needs_eval).toBe(false);
    expect(closed.eval_generation).toBe(beforeClosed.eval_generation);

    await reconcileOnce(runtime, 'eval-after-revoke');
    const final = await loadPr(11, 50);
    expect(final.needs_eval).toBe(false);
    expect(final.outcome_id).not.toBe('O-1');
  });

  it('revokeMember re-queues scoped PR when worker has null github_user_id (owner-authored PR)', async () => {
    const worker = await createWorker(undefined);
    const branch = 'wt/null-gh-member';
    await claimScope(worker.token, 11, branch);

    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 60,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 61,
      branch: 'wt/other-branch',
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 12,
      repoFullName: 'simnova/other',
      prNumber: 60,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 62,
      branch,
      authorId: 1,
      senderId: 1,
      state: 'closed',
    });

    await reconcileOnce(runtime, 'eval');
    const before = await loadPr(11, 60);
    expect(before.needs_eval).toBe(false);
    expect(before.outcome_id).toBe('O-1');

    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = false, eval_generation = 5, next_run_at = now() + interval '1 hour'
       WHERE (github_repo_id = 11 AND pr_number IN (61, 62))
          OR (github_repo_id = 12 AND pr_number = 60)`,
    );
    const beforeOtherBranch = await loadPr(11, 61);
    const beforeOtherRepo = await loadPr(12, 60);
    const beforeClosed = await loadPr(11, 62);

    await revokeByMember(worker.principal_id);

    const after = await loadPr(11, 60);
    expect(after.needs_eval).toBe(true);
    expect(after.eval_generation).toBeGreaterThan(before.eval_generation);

    expect((await loadPr(11, 61)).needs_eval).toBe(false);
    expect((await loadPr(11, 61)).eval_generation).toBe(beforeOtherBranch.eval_generation);
    expect((await loadPr(12, 60)).needs_eval).toBe(false);
    expect((await loadPr(12, 60)).eval_generation).toBe(beforeOtherRepo.eval_generation);
    expect((await loadPr(11, 62)).needs_eval).toBe(false);
    expect((await loadPr(11, 62)).eval_generation).toBe(beforeClosed.eval_generation);

    await reconcileOnce(runtime, 'eval-after-revoke');
    const final = await loadPr(11, 60);
    expect(final.needs_eval).toBe(false);
    expect(final.outcome_id).not.toBe('O-1');
  });

  it('revoke_principal re-queues scoped PR when worker github_user_id differs from PR author/sender', async () => {
    // Worker is github user 99, but PR is authored/sent by owner (1).
    const worker = await createWorker(99);
    const branch = 'wt/different-gh';
    await claimScope(worker.token, 11, branch);

    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 70,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 71,
      branch: 'wt/other-branch',
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 12,
      repoFullName: 'simnova/other',
      prNumber: 70,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 72,
      branch,
      authorId: 1,
      senderId: 1,
      state: 'closed',
    });

    await reconcileOnce(runtime, 'eval');
    const before = await loadPr(11, 70);
    expect(before.needs_eval).toBe(false);
    expect(before.outcome_id).toBe('O-1');

    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = false, eval_generation = 5, next_run_at = now() + interval '1 hour'
       WHERE (github_repo_id = 11 AND pr_number IN (71, 72))
          OR (github_repo_id = 12 AND pr_number = 70)`,
    );
    const beforeOtherBranch = await loadPr(11, 71);
    const beforeOtherRepo = await loadPr(12, 70);
    const beforeClosed = await loadPr(11, 72);

    await revokeByTool(worker.principal_id);

    const after = await loadPr(11, 70);
    expect(after.needs_eval).toBe(true);
    expect(after.eval_generation).toBeGreaterThan(before.eval_generation);

    expect((await loadPr(11, 71)).needs_eval).toBe(false);
    expect((await loadPr(11, 71)).eval_generation).toBe(beforeOtherBranch.eval_generation);
    expect((await loadPr(12, 70)).needs_eval).toBe(false);
    expect((await loadPr(12, 70)).eval_generation).toBe(beforeOtherRepo.eval_generation);
    expect((await loadPr(11, 72)).needs_eval).toBe(false);
    expect((await loadPr(11, 72)).eval_generation).toBe(beforeClosed.eval_generation);

    await reconcileOnce(runtime, 'eval-after-revoke');
    const final = await loadPr(11, 70);
    expect(final.needs_eval).toBe(false);
    expect(final.outcome_id).not.toBe('O-1');
  });

  it('revokeMember re-queues scoped PR when worker github_user_id differs from PR author/sender', async () => {
    const worker = await createWorker(99);
    const branch = 'wt/different-gh-member';
    await claimScope(worker.token, 11, branch);

    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 80,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 81,
      branch: 'wt/other-branch',
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 12,
      repoFullName: 'simnova/other',
      prNumber: 80,
      branch,
      authorId: 1,
      senderId: 1,
    });
    await deliverPr({
      repoId: 11,
      repoFullName: 'simnova/demo',
      prNumber: 82,
      branch,
      authorId: 1,
      senderId: 1,
      state: 'closed',
    });

    await reconcileOnce(runtime, 'eval');
    const before = await loadPr(11, 80);
    expect(before.needs_eval).toBe(false);
    expect(before.outcome_id).toBe('O-1');

    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = false, eval_generation = 5, next_run_at = now() + interval '1 hour'
       WHERE (github_repo_id = 11 AND pr_number IN (81, 82))
          OR (github_repo_id = 12 AND pr_number = 80)`,
    );
    const beforeOtherBranch = await loadPr(11, 81);
    const beforeOtherRepo = await loadPr(12, 80);
    const beforeClosed = await loadPr(11, 82);

    await revokeByMember(worker.principal_id);

    const after = await loadPr(11, 80);
    expect(after.needs_eval).toBe(true);
    expect(after.eval_generation).toBeGreaterThan(before.eval_generation);

    expect((await loadPr(11, 81)).needs_eval).toBe(false);
    expect((await loadPr(11, 81)).eval_generation).toBe(beforeOtherBranch.eval_generation);
    expect((await loadPr(12, 80)).needs_eval).toBe(false);
    expect((await loadPr(12, 80)).eval_generation).toBe(beforeOtherRepo.eval_generation);
    expect((await loadPr(11, 82)).needs_eval).toBe(false);
    expect((await loadPr(11, 82)).eval_generation).toBe(beforeClosed.eval_generation);

    await reconcileOnce(runtime, 'eval-after-revoke');
    const final = await loadPr(11, 80);
    expect(final.needs_eval).toBe(false);
    expect(final.outcome_id).not.toBe('O-1');
  });
});
