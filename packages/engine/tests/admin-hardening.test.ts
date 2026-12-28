import { createDb } from '@intentmeans/db';
import {
  acceptInvite,
  createInvite,
  createRuntime,
  createUiSession,
  handleHttpTool,
  issueTokenForPrincipal,
  listInvites,
  listTokens,
  type Runtime,
  readUiSession,
  requireProjectOwner,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE, hashToken } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function ownerHeaders(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('admin hardening', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let projectId: string;
  let ownerToken: string;
  let ownerPrincipalId: string;
  let ownerSession: { githubUserId: number; login: string; oauthToken: string };

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedUser('oauth-worker', { id: 2, login: 'worker' });
    github.seedUser('oauth-closer', { id: 3, login: 'closer' });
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
    const body = created.body as { project_id: string; token: string; owner_principal_id: string };
    projectId = body.project_id;
    ownerToken = body.token;
    ownerPrincipalId = body.owner_principal_id;
    ownerSession = { githubUserId: 1, login: 'owner', oauthToken: 'oauth-owner' };
  });

  describe('revoke_principal last-owner protection', () => {
    it('revoking the sole owner via revoke_principal fails and leaves owner active with tokens intact', async () => {
      const result = await handleHttpTool(
        runtime,
        'revoke_principal',
        { principal_id: ownerPrincipalId },
        ownerHeaders(ownerToken),
      );
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({
        error: 'VALIDATION_ERROR',
        message: 'Cannot revoke the last active owner',
      });

      const owners = await runtime.db.query(
        `SELECT id, revoked_at FROM principals WHERE project_id = $1 AND id = $2`,
        [projectId, ownerPrincipalId],
      );
      expect(owners[0]?.revoked_at).toBeNull();

      const tokens = await runtime.db.query(
        `SELECT id, revoked_at FROM tokens WHERE project_id = $1 AND principal_id = $2`,
        [projectId, ownerPrincipalId],
      );
      expect(tokens.length).toBeGreaterThan(0);
      expect(tokens.every((row) => row.revoked_at === null)).toBe(true);

      // Owner token still works.
      const state = await handleHttpTool(
        runtime,
        'get_console_state',
        {},
        ownerHeaders(ownerToken),
      );
      expect(state.status).toBe(200);
    });

    it('with two owners, revoking one owner via revoke_principal succeeds', async () => {
      const created = await handleHttpTool(
        runtime,
        'create_principal',
        { role: 'owner', github_user_id: 99 },
        ownerHeaders(ownerToken),
      );
      expect(created.status).toBe(200);
      const secondOwner = created.body as { principal_id: string; token: string };

      const revoked = await handleHttpTool(
        runtime,
        'revoke_principal',
        { principal_id: secondOwner.principal_id },
        ownerHeaders(ownerToken),
      );
      expect(revoked.status).toBe(200);
      expect(revoked.body).toMatchObject({ principal_id: secondOwner.principal_id, revoked: true });

      // Revoked owner's token no longer works.
      const after = await handleHttpTool(
        runtime,
        'get_console_state',
        {},
        ownerHeaders(secondOwner.token),
      );
      expect(after.status).toBe(401);
    });

    it('revoking a worker/closer via revoke_principal still succeeds', async () => {
      const worker = await handleHttpTool(
        runtime,
        'create_principal',
        { role: 'worker', github_user_id: 2 },
        ownerHeaders(ownerToken),
      );
      expect(worker.status).toBe(200);
      const workerBody = worker.body as { principal_id: string; token: string };

      const revoked = await handleHttpTool(
        runtime,
        'revoke_principal',
        { principal_id: workerBody.principal_id },
        ownerHeaders(ownerToken),
      );
      expect(revoked.status).toBe(200);
      expect(revoked.body).toMatchObject({ principal_id: workerBody.principal_id, revoked: true });
    });
  });

  describe('token provenance', () => {
    it('migration adds issued_by column and legacy NULL rows still list', async () => {
      const cols = await runtime.db.query<{ column_name: string; is_nullable: string }>(
        `SELECT column_name, is_nullable
         FROM information_schema.columns
         WHERE table_name = 'tokens' AND column_name = 'issued_by'`,
      );
      expect(cols[0]).toMatchObject({ column_name: 'issued_by', is_nullable: 'YES' });

      // Simulate a legacy row with NULL issued_by.
      const legacyPrincipal = await handleHttpTool(
        runtime,
        'create_principal',
        { role: 'worker', github_user_id: 2, issue_token: false },
        ownerHeaders(ownerToken),
      );
      const legacyPrincipalId = (legacyPrincipal.body as { principal_id: string }).principal_id;
      await runtime.db.query(
        `INSERT INTO tokens (id, project_id, principal_id, token_hash, expires_at, issued_by)
         VALUES ($1, $2, $3, $4, $5, NULL)`,
        [
          'tok_legacy',
          projectId,
          legacyPrincipalId,
          hashToken('legacy-plain'),
          new Date(Date.now() + 86400000).toISOString(),
        ],
      );

      const tokens = await listTokens(runtime.db, projectId);
      const legacy = tokens.find((t) => t.id === 'tok_legacy');
      expect(legacy).toBeTruthy();
      expect(legacy?.issued_by).toBeNull();
    });

    it('admin-issued token records the owner principal id', async () => {
      const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
      const issued = await issueTokenForPrincipal(
        runtime.db,
        projectId,
        owner.principalId,
        owner.principalId,
      );
      expect(issued.token_record.issued_by).toBe(owner.principalId);

      const rows = await runtime.db.query(`SELECT issued_by FROM tokens WHERE id = $1`, [
        issued.token_record.id,
      ]);
      expect(rows[0]?.issued_by).toBe(owner.principalId);
    });
  });

  describe('ui_sessions expiry purge and encryption', () => {
    const originalSecret = process.env.INTENTMEANS_SESSION_SECRET;
    const originalGhSecret = process.env.GITHUB_CLIENT_SECRET;

    afterEach(() => {
      if (originalSecret === undefined) delete process.env.INTENTMEANS_SESSION_SECRET;
      else process.env.INTENTMEANS_SESSION_SECRET = originalSecret;
      if (originalGhSecret === undefined) delete process.env.GITHUB_CLIENT_SECRET;
      else process.env.GITHUB_CLIENT_SECRET = originalGhSecret;
    });

    it('purges expired rows on new login and deletes expired row on read', async () => {
      delete process.env.INTENTMEANS_SESSION_SECRET;
      delete process.env.GITHUB_CLIENT_SECRET;

      // Insert an already-expired session row directly.
      const expiredId = hashToken('expired-session');
      await runtime.db.query(
        `INSERT INTO ui_sessions (id, github_user_id, login, oauth_token, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [expiredId, 1, 'owner', 'old-token', new Date(Date.now() - 60_000).toISOString()],
      );

      // Creating a new session should purge the expired one.
      await createUiSession(runtime.db, {
        githubUserId: 1,
        login: 'owner',
        oauthToken: 'fresh-token',
      });
      const expiredRows = await runtime.db.query(`SELECT id FROM ui_sessions WHERE id = $1`, [
        expiredId,
      ]);
      expect(expiredRows).toHaveLength(0);

      // An expired session read deletes that specific row.
      const expiredId2 = hashToken('expired-session-2');
      await runtime.db.query(
        `INSERT INTO ui_sessions (id, github_user_id, login, oauth_token, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [expiredId2, 1, 'owner', 'old-token-2', new Date(Date.now() - 60_000).toISOString()],
      );
      await expect(readUiSession(runtime.db, 'expired-session-2')).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      const gone = await runtime.db.query(`SELECT id FROM ui_sessions WHERE id = $1`, [expiredId2]);
      expect(gone).toHaveLength(0);
    });

    it('encrypts oauth_token at rest when secret is set; read returns decrypted token; legacy plaintext still reads', async () => {
      process.env.INTENTMEANS_SESSION_SECRET = 'test-session-secret';

      const created = await createUiSession(runtime.db, {
        githubUserId: 1,
        login: 'owner',
        oauthToken: 'oauth-secret-value',
      });

      const rows = await runtime.db.query<{ oauth_token: string }>(
        `SELECT oauth_token FROM ui_sessions WHERE id = $1`,
        [hashToken(created.sessionId)],
      );
      const stored = String(rows[0]?.oauth_token ?? '');
      expect(stored.startsWith('enc:v1:')).toBe(true);
      expect(stored).not.toContain('oauth-secret-value');

      const session = await readUiSession(runtime.db, created.sessionId);
      expect(session.oauthToken).toBe('oauth-secret-value');

      // Legacy plaintext row still readable.
      const legacyId = hashToken('legacy-plain-session');
      await runtime.db.query(
        `INSERT INTO ui_sessions (id, github_user_id, login, oauth_token, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [legacyId, 1, 'owner', 'plaintext-oauth', new Date(Date.now() + 60_000).toISOString()],
      );
      const legacy = await readUiSession(runtime.db, 'legacy-plain-session');
      expect(legacy.oauthToken).toBe('plaintext-oauth');
    });

    it('tampered ciphertext is rejected (invalid session)', async () => {
      process.env.INTENTMEANS_SESSION_SECRET = 'test-session-secret';
      const created = await createUiSession(runtime.db, {
        githubUserId: 1,
        login: 'owner',
        oauthToken: 'oauth-secret-value',
      });
      await runtime.db.query(`UPDATE ui_sessions SET oauth_token = $2 WHERE id = $1`, [
        hashToken(created.sessionId),
        'enc:v1:AAAA',
      ]);
      await expect(readUiSession(runtime.db, created.sessionId)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    });
  });

  describe('invite closer_scope', () => {
    it('invited delegated closer with scope gets that scope on acceptance', async () => {
      const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
      const closerSession = { githubUserId: 3, login: 'closer', oauthToken: 'oauth-closer' };
      const scope = { constraint_ids: ['c_launch_bundle_pinned'], surfaces: ['launch_packet'] };
      const invite = await createInvite(runtime.db, {
        projectId,
        invitedBy: owner.principalId,
        role: 'delegated_closer',
        githubLogin: 'closer',
        closerScope: scope,
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });
      expect(invite.closer_scope).toEqual(scope);

      const accepted = await acceptInvite(runtime.db, closerSession, invite.id);
      expect(accepted.invite.closer_scope).toEqual(scope);

      const rows = await runtime.db.query(
        `SELECT closer_scope FROM principals WHERE project_id = $1 AND id = $2`,
        [projectId, accepted.principal.principal_id],
      );
      expect(rows[0]?.closer_scope).toEqual(scope);
    });

    it('invited delegated closer without scope gets NULL and remains fail-closed', async () => {
      const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
      const closerSession = { githubUserId: 3, login: 'closer', oauthToken: 'oauth-closer' };
      const invite = await createInvite(runtime.db, {
        projectId,
        invitedBy: owner.principalId,
        role: 'delegated_closer',
        githubLogin: 'closer',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });
      expect(invite.closer_scope).toBeNull();

      const accepted = await acceptInvite(runtime.db, closerSession, invite.id);
      const rows = await runtime.db.query(
        `SELECT closer_scope FROM principals WHERE project_id = $1 AND id = $2`,
        [projectId, accepted.principal.principal_id],
      );
      expect(rows[0]?.closer_scope).toBeNull();
    });

    it('rejects closer_scope for non-delegated_closer roles and rejects malformed scope', async () => {
      const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
      await expect(
        createInvite(runtime.db, {
          projectId,
          invitedBy: owner.principalId,
          role: 'worker',
          githubLogin: 'worker',
          closerScope: { constraint_ids: [], surfaces: [] },
          resolver: github,
          oauthToken: ownerSession.oauthToken,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      await expect(
        createInvite(runtime.db, {
          projectId,
          invitedBy: owner.principalId,
          role: 'delegated_closer',
          githubLogin: 'closer',
          closerScope: { constraint_ids: 'nope', surfaces: [] },
          resolver: github,
          oauthToken: ownerSession.oauthToken,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('invite listings expose closer_scope', async () => {
      const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
      const scope = { constraint_ids: ['c1'], surfaces: ['s1'] };
      await createInvite(runtime.db, {
        projectId,
        invitedBy: owner.principalId,
        role: 'delegated_closer',
        githubLogin: 'closer',
        closerScope: scope,
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });
      const invites = await listInvites(runtime.db, projectId);
      expect(invites[0]?.closer_scope).toEqual(scope);
    });
  });
});
