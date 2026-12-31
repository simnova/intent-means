import { createHmac } from 'node:crypto';
import {
  acceptInvite,
  createInvite,
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
  requireProjectOwner,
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
  scope_status: string | null;
  proof_status: string | null;
};

describe('new owner re-evaluates open PRs', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let projectId: string;
  let ownerToken: string;
  let ownerSession: { githubUserId: number; login: string; oauthToken: string };
  let newOwnerSession: { githubUserId: number; login: string; oauthToken: string };
  let otherSession: { githubUserId: number; login: string; oauthToken: string };
  let closerSession: { githubUserId: number; login: string; oauthToken: string };
  let closer2Session: { githubUserId: number; login: string; oauthToken: string };

  beforeEach(async () => {
    const db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedUser('oauth-newowner', { id: 2, login: 'newowner' });
    github.seedUser('oauth-other', { id: 3, login: 'other' });
    github.seedUser('oauth-closer', { id: 4, login: 'closer' });
    github.seedUser('oauth-closer2', { id: 5, login: 'closer2' });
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
    const body = created.body as { project_id: string; token: string };
    projectId = body.project_id;
    ownerToken = body.token;

    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    expect(registered.status).toBe(200);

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

    ownerSession = { githubUserId: 1, login: 'owner', oauthToken: 'oauth-owner' };
    newOwnerSession = { githubUserId: 2, login: 'newowner', oauthToken: 'oauth-newowner' };
    otherSession = { githubUserId: 3, login: 'other', oauthToken: 'oauth-other' };
    closerSession = { githubUserId: 4, login: 'closer', oauthToken: 'oauth-closer' };
    closer2Session = { githubUserId: 5, login: 'closer2', oauthToken: 'oauth-closer2' };
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function insertPr(args: {
    prNumber: number;
    author: number;
    sender: number;
    state?: string;
    project?: string;
    repoId?: number;
    generation?: number;
  }): Promise<void> {
    const repoId = args.repoId ?? 11;
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         project_id, github_repo_id, pr_number, head_repo_id, head_sha, head_pushed_at,
         head_branch, base_branch, pr_author_gh_id, last_sender_gh_id, pr_state,
         needs_eval, eval_generation, next_run_at
       ) VALUES ($1, $2, $3, $2, $4, now() - interval '2 hours', $5, 'main', $6, $7, $8, false, $9, now() + interval '1 hour')`,
      [
        args.project ?? projectId,
        repoId,
        args.prNumber,
        SHA,
        `feat/pr-${args.prNumber}`,
        args.author,
        args.sender,
        args.state ?? 'open',
        args.generation ?? 7,
      ],
    );
  }

  async function loadPr(repoId: number, prNumber: number): Promise<PrRow> {
    const rows = await runtime.db.query(
      `SELECT needs_eval, eval_generation, scope_status, proof_status
       FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [repoId, prNumber],
    );
    const row = rows[0] as {
      needs_eval: boolean;
      eval_generation: number | string;
      scope_status: string | null;
      proof_status: string | null;
    };
    return {
      needs_eval: row.needs_eval === true,
      eval_generation: Number(row.eval_generation),
      scope_status: row.scope_status,
      proof_status: row.proof_status,
    };
  }

  async function createSecondProject(): Promise<string> {
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Other', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    const body = created.body as { project_id: string; token: string };
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 12, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(body.token),
    );
    expect(registered.status).toBe(200);
    return body.project_id;
  }

  async function deliverPr(prNumber: number, branch: string, actor: number): Promise<void> {
    github.seedPr('simnova/demo', prNumber, {
      head_sha: SHA,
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
        head: { sha: SHA, ref: branch, repo: { id: 11 } },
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

  it("accepting an owner invite re-queues only that person's open PRs in that project", async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const otherProjectId = await createSecondProject();

    await insertPr({ prNumber: 10, author: 2, sender: 2 });
    await insertPr({ prNumber: 11, author: 2, sender: 3 });
    await insertPr({ prNumber: 12, author: 3, sender: 2 });
    await insertPr({ prNumber: 13, author: 3, sender: 3 });
    await insertPr({ prNumber: 14, author: 2, sender: 2, state: 'closed' });
    await insertPr({ prNumber: 15, author: 2, sender: 2, project: otherProjectId, repoId: 12 });

    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'owner',
      githubLogin: 'newowner',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const accepted = await acceptInvite(runtime.db, newOwnerSession, invite.id);
    expect(accepted.principal.role).toBe('owner');

    for (const prNumber of [10, 11, 12]) {
      const row = await loadPr(11, prNumber);
      expect(row.needs_eval).toBe(true);
      expect(row.eval_generation).toBe(8);
    }
    const untouched = await loadPr(11, 13);
    expect(untouched.needs_eval).toBe(false);
    expect(untouched.eval_generation).toBe(7);
    const closed = await loadPr(11, 14);
    expect(closed.needs_eval).toBe(false);
    expect(closed.eval_generation).toBe(7);
    const otherProject = await loadPr(12, 15);
    expect(otherProject.needs_eval).toBe(false);
    expect(otherProject.eval_generation).toBe(7);
  });

  it("create_principal with role owner re-queues only that person's open PRs", async () => {
    await insertPr({ prNumber: 20, author: 2, sender: 2 });
    await insertPr({ prNumber: 21, author: 3, sender: 3 });

    const created = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 2 },
      auth(ownerToken),
    );
    expect(created.status).toBe(200);
    const body = created.body as { principal_id: string; token?: string };
    expect(body.principal_id).toBeTruthy();
    expect(body.token).toBeTruthy();

    const row = await loadPr(11, 20);
    expect(row.needs_eval).toBe(true);
    expect(row.eval_generation).toBe(8);
    const untouched = await loadPr(11, 21);
    expect(untouched.needs_eval).toBe(false);
    expect(untouched.eval_generation).toBe(7);
  });

  it('worker and delegated_closer additions keep current behavior (no re-queue)', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    await insertPr({ prNumber: 30, author: 2, sender: 2 });
    await insertPr({ prNumber: 31, author: 4, sender: 4 });
    await insertPr({ prNumber: 32, author: 3, sender: 3 });
    await insertPr({ prNumber: 33, author: 5, sender: 5, state: 'merged' });
    await insertPr({ prNumber: 34, author: 5, sender: 5 });

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 2 },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);

    const closer = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 4,
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      auth(ownerToken),
    );
    expect(closer.status).toBe(200);

    const workerInvite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'other',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await acceptInvite(runtime.db, otherSession, workerInvite.id);

    const closerInvite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'delegated_closer',
      githubLogin: 'closer2',
      closerScope: { constraint_ids: [], surfaces: [] },
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await acceptInvite(runtime.db, closer2Session, closerInvite.id);

    for (const prNumber of [30, 31, 32, 33, 34]) {
      const row = await loadPr(11, prNumber);
      expect(row.needs_eval).toBe(false);
      expect(row.eval_generation).toBe(7);
    }
    expect(closerSession.githubUserId).toBe(4);
  });

  it('a failed accept re-queues nothing', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    await insertPr({ prNumber: 40, author: 2, sender: 2 });

    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'owner',
      githubLogin: 'newowner',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });

    await expect(acceptInvite(runtime.db, otherSession, invite.id)).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });
    let row = await loadPr(11, 40);
    expect(row.needs_eval).toBe(false);
    expect(row.eval_generation).toBe(7);

    await acceptInvite(runtime.db, newOwnerSession, invite.id);
    row = await loadPr(11, 40);
    expect(row.needs_eval).toBe(true);
    expect(row.eval_generation).toBe(8);

    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = false WHERE github_repo_id = 11 AND pr_number = 40`,
    );
    await expect(acceptInvite(runtime.db, newOwnerSession, invite.id)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    row = await loadPr(11, 40);
    expect(row.needs_eval).toBe(false);
    expect(row.eval_generation).toBe(8);
  });

  it('a failed create_principal re-queues nothing and leaves no partial principal/token', async () => {
    await insertPr({ prNumber: 50, author: 2, sender: 2 });

    const missingGhId = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner' },
      auth(ownerToken),
    );
    expect(missingGhId.status).toBe(422);
    let row = await loadPr(11, 50);
    expect(row.needs_eval).toBe(false);
    expect(row.eval_generation).toBe(7);

    const created = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 2 },
      auth(ownerToken),
    );
    expect(created.status).toBe(200);
    row = await loadPr(11, 50);
    expect(row.needs_eval).toBe(true);
    expect(row.eval_generation).toBe(8);

    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = false WHERE github_repo_id = 11 AND pr_number = 50`,
    );
    const duplicate = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 2 },
      auth(ownerToken),
    );
    expect(duplicate.status).toBe(422);
    expect(duplicate.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message:
        'GitHub user already has an active owner or delegated_closer principal in this project',
    });
    row = await loadPr(11, 50);
    expect(row.needs_eval).toBe(false);
    expect(row.eval_generation).toBe(8);

    const principals = await runtime.db.query(
      `SELECT id FROM principals WHERE project_id = $1 AND github_user_id = 2 AND role = 'owner' AND revoked_at IS NULL`,
      [projectId],
    );
    expect(principals).toHaveLength(1);
    const tokens = await runtime.db.query(
      `SELECT id FROM tokens WHERE project_id = $1 AND principal_id = $2`,
      [projectId, principals[0]?.id],
    );
    expect(tokens).toHaveLength(1);
  });

  it('duplicate delegated_closer and closer-for-an-existing-owner return a clear 422', async () => {
    await insertPr({ prNumber: 51, author: 4, sender: 4 });

    const closer = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 4,
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      auth(ownerToken),
    );
    expect(closer.status).toBe(200);
    let row = await loadPr(11, 51);
    expect(row.needs_eval).toBe(false);
    expect(row.eval_generation).toBe(7);

    const duplicateCloser = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 4,
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      auth(ownerToken),
    );
    expect(duplicateCloser.status).toBe(422);
    expect(duplicateCloser.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message:
        'GitHub user already has an active owner or delegated_closer principal in this project',
    });
    row = await loadPr(11, 51);
    expect(row.needs_eval).toBe(false);
    expect(row.eval_generation).toBe(7);

    const closerPrincipals = await runtime.db.query(
      `SELECT id FROM principals WHERE project_id = $1 AND github_user_id = 4 AND role = 'delegated_closer' AND revoked_at IS NULL`,
      [projectId],
    );
    expect(closerPrincipals).toHaveLength(1);
    const closerTokens = await runtime.db.query(
      `SELECT id FROM tokens WHERE project_id = $1 AND principal_id = $2`,
      [projectId, closerPrincipals[0]?.id],
    );
    expect(closerTokens).toHaveLength(1);

    // closer-for-an-existing-owner: user 1 is already the active owner
    await insertPr({ prNumber: 52, author: 1, sender: 1 });
    const closerForOwner = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 1,
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      auth(ownerToken),
    );
    expect(closerForOwner.status).toBe(422);
    expect(closerForOwner.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message:
        'GitHub user already has an active owner or delegated_closer principal in this project',
    });
    row = await loadPr(11, 52);
    expect(row.needs_eval).toBe(false);
    expect(row.eval_generation).toBe(7);

    const ownerAsCloser = await runtime.db.query(
      `SELECT id FROM principals WHERE project_id = $1 AND github_user_id = 1 AND role = 'delegated_closer' AND revoked_at IS NULL`,
      [projectId],
    );
    expect(ownerAsCloser).toHaveLength(0);
  });

  it('allows multiple workers for one GitHub user and re-creating owner/closer after revocation', async () => {
    const worker1 = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 3 },
      auth(ownerToken),
    );
    expect(worker1.status).toBe(200);
    const worker2 = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 3 },
      auth(ownerToken),
    );
    expect(worker2.status).toBe(200);
    const workers = await runtime.db.query(
      `SELECT id FROM principals WHERE project_id = $1 AND github_user_id = 3 AND role = 'worker' AND revoked_at IS NULL`,
      [projectId],
    );
    expect(workers).toHaveLength(2);

    const owner = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 2 },
      auth(ownerToken),
    );
    expect(owner.status).toBe(200);
    const ownerId = (owner.body as { principal_id: string }).principal_id;
    const revokedOwner = await handleHttpTool(
      runtime,
      'revoke_principal',
      { principal_id: ownerId },
      auth(ownerToken),
    );
    expect(revokedOwner.status).toBe(200);
    const recreatedOwner = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 2 },
      auth(ownerToken),
    );
    expect(recreatedOwner.status).toBe(200);

    const closer = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 4,
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      auth(ownerToken),
    );
    expect(closer.status).toBe(200);
    const closerId = (closer.body as { principal_id: string }).principal_id;
    const revokedCloser = await handleHttpTool(
      runtime,
      'revoke_principal',
      { principal_id: closerId },
      auth(ownerToken),
    );
    expect(revokedCloser.status).toBe(200);
    const recreatedCloser = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 4,
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      auth(ownerToken),
    );
    expect(recreatedCloser.status).toBe(200);
  });

  it('after reconcileOnce, a PR that failed only for provenance/identity passes once its author becomes owner', async () => {
    github.protection = { ok: true, reasons: [] };
    const enforced = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(enforced.status).toBe(200);

    github.files.set('simnova/demo#60', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr(60, 'feat-owner', 2);
    await runtime.db.query(
      `UPDATE pr_evaluations SET head_pushed_at = now() - interval '2 hours'
       WHERE github_repo_id = 11 AND pr_number = 60`,
    );

    await reconcileOnce(runtime, 'eval-before-owner');
    let row = await loadPr(11, 60);
    expect(row.scope_status).toBe('fault');
    expect(github.checkRuns.at(-1)?.conclusion).toBe('failure');
    const generationBefore = row.eval_generation;
    expect(row.needs_eval).toBe(false);

    const created = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 2 },
      auth(ownerToken),
    );
    expect(created.status).toBe(200);

    row = await loadPr(11, 60);
    expect(row.needs_eval).toBe(true);
    expect(row.eval_generation).toBe(generationBefore + 1);

    await reconcileOnce(runtime, 'eval-after-owner');
    row = await loadPr(11, 60);
    expect(row.scope_status).toBe('ok');
    expect(row.proof_status).toBe('verified');
    expect(row.needs_eval).toBe(false);
    expect(github.checkRuns.at(-1)?.conclusion).toBe('success');
  });
});
