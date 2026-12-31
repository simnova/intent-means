import {
  acceptInvite,
  createInvite,
  createRuntime,
  createUiSession,
  handleHttpTool,
  issueTokenForPrincipal,
  listAdminProjects,
  listInvites,
  listTokens,
  type Runtime,
  readUiSession,
  requireProjectOwner,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE, hashToken } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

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
    const db = await openTestDb();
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

  describe('revoke_principal invite revocation', () => {
    it('revokes pending invites created by the revoked owner and leaves others unchanged', async () => {
      github.seedUser('oauth-user4', { id: 4, login: 'user4' });

      // Create second owner (B) so A can revoke B.
      const createdB = await handleHttpTool(
        runtime,
        'create_principal',
        { role: 'owner', github_user_id: 99 },
        ownerHeaders(ownerToken),
      );
      expect(createdB.status).toBe(200);
      const ownerB = createdB.body as { principal_id: string; token: string };

      // B invites worker (C) - pending invite that should be revoked.
      const inviteC = await createInvite(runtime.db, {
        projectId,
        invitedBy: ownerB.principal_id,
        role: 'worker',
        githubLogin: 'worker',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });

      // B invites user4 and user4 accepts - accepted invite must remain unchanged.
      const inviteAccepted = await createInvite(runtime.db, {
        projectId,
        invitedBy: ownerB.principal_id,
        role: 'worker',
        githubLogin: 'user4',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });
      const accepted = await acceptInvite(
        runtime.db,
        { githubUserId: 4, login: 'user4', oauthToken: 'oauth-user4' },
        inviteAccepted.id,
      );
      expect(accepted.invite.status).toBe('accepted');

      // A invites closer - pending invite from another owner, must remain unchanged.
      const inviteOtherOwner = await createInvite(runtime.db, {
        projectId,
        invitedBy: ownerPrincipalId,
        role: 'worker',
        githubLogin: 'closer',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });

      // Revoke B via the tool (MCP path).
      const revoked = await handleHttpTool(
        runtime,
        'revoke_principal',
        { principal_id: ownerB.principal_id },
        ownerHeaders(ownerToken),
      );
      expect(revoked.status).toBe(200);
      expect(revoked.body).toMatchObject({ principal_id: ownerB.principal_id, revoked: true });

      const invitesAfterRevoke = await listInvites(runtime.db, projectId);

      // B's pending invite to C is revoked.
      const cRow = invitesAfterRevoke.find((i) => i.id === inviteC.id);
      expect(cRow?.status).toBe('revoked');
      expect(cRow?.revoked_at).not.toBeNull();

      // C no longer sees it in pending invites.
      const cProjects = await listAdminProjects(runtime.db, {
        githubUserId: 2,
        login: 'worker',
        oauthToken: 'oauth-worker',
      });
      expect(cProjects.pending_invites.find((i) => i.id === inviteC.id)).toBeUndefined();

      // A can create a new invite for C.
      const reinvite = await createInvite(runtime.db, {
        projectId,
        invitedBy: ownerPrincipalId,
        role: 'worker',
        githubLogin: 'worker',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });
      expect(reinvite.status).toBe('pending');

      // Accepted invite from B is unchanged.
      const acceptedAfter = invitesAfterRevoke.find((i) => i.id === inviteAccepted.id);
      expect(acceptedAfter?.status).toBe('accepted');
      expect(acceptedAfter?.revoked_at).toBeNull();

      // Pending invite from other owner (A) is unchanged.
      const otherOwnerAfter = invitesAfterRevoke.find((i) => i.id === inviteOtherOwner.id);
      expect(otherOwnerAfter?.status).toBe('pending');
      expect(otherOwnerAfter?.revoked_at).toBeNull();
    });

    it('rejected last-owner revoke does not change pending invites', async () => {
      const invite = await createInvite(runtime.db, {
        projectId,
        invitedBy: ownerPrincipalId,
        role: 'worker',
        githubLogin: 'worker',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });
      expect(invite.status).toBe('pending');

      const result = await handleHttpTool(
        runtime,
        'revoke_principal',
        { principal_id: ownerPrincipalId },
        ownerHeaders(ownerToken),
      );
      expect(result.status).toBe(422);

      const invites = await listInvites(runtime.db, projectId);
      const row = invites.find((i) => i.id === invite.id);
      expect(row?.status).toBe('pending');
      expect(row?.revoked_at).toBeNull();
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
      await runtime.db.query(`UPDATE projects SET profile = $2::jsonb WHERE id = $1`, [
        projectId,
        JSON.stringify({
          ...DEFAULT_PROFILE,
          surfaces: [{ id: 'launch_packet', accepted_kinds: ['report'], metrics_schema: [] }],
        }),
      ]);
      await runtime.db.query(
        `INSERT INTO intent_versions (
          project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id, at
        ) VALUES ($1, 1, 'p', 'e', '[]'::jsonb, $2::jsonb, '[]'::jsonb, '[]'::jsonb, $3, now())`,
        [
          projectId,
          JSON.stringify([
            {
              id: 'c_launch_bundle_pinned',
              definition_sha256: 'sha256:abc',
              invariant: 'x',
              watch_paths: ['**'],
              surface: 'launch_packet',
              blocks_merge: true,
              status: 'active',
            },
          ]),
          owner.principalId,
        ],
      );
      await runtime.db.query(`UPDATE projects SET intent_version = 1 WHERE id = $1`, [projectId]);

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

    it('rejects unknown/retired constraints or unknown surfaces and writes nothing', async () => {
      const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
      await runtime.db.query(`UPDATE projects SET profile = $2::jsonb WHERE id = $1`, [
        projectId,
        JSON.stringify({
          ...DEFAULT_PROFILE,
          surfaces: [{ id: 'launch_packet', accepted_kinds: ['report'], metrics_schema: [] }],
        }),
      ]);
      await runtime.db.query(
        `INSERT INTO intent_versions (
          project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id, at
        ) VALUES ($1, 1, 'p', 'e', '[]'::jsonb, $2::jsonb, '[]'::jsonb, '[]'::jsonb, $3, now())`,
        [
          projectId,
          JSON.stringify([
            {
              id: 'C-OK',
              definition_sha256: 'sha256:ok',
              invariant: 'ok',
              watch_paths: ['**'],
              surface: 'launch_packet',
              blocks_merge: true,
              status: 'active',
            },
            {
              id: 'C-OLD',
              definition_sha256: 'sha256:old',
              invariant: 'old',
              watch_paths: ['**'],
              surface: 'launch_packet',
              blocks_merge: true,
              status: 'retired',
            },
          ]),
          owner.principalId,
        ],
      );
      await runtime.db.query(`UPDATE projects SET intent_version = 1 WHERE id = $1`, [projectId]);

      // expired invite for this user must remain unchanged on rejection
      await runtime.db.query(
        `INSERT INTO project_invites (
          id, project_id, github_login, github_user_id, role, closer_scope, invited_by, created_at, expires_at, revoked_at
        ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,now(),now() - interval '1 hour', null)`,
        ['inv_expired_seed', projectId, 'closer', 3, 'delegated_closer', null, owner.principalId],
      );
      const beforeEvents = await runtime.db.query(
        `SELECT count(*)::int AS n FROM events WHERE project_id = $1 AND kind = 'admin_invite_created'`,
        [projectId],
      );

      await expect(
        createInvite(runtime.db, {
          projectId,
          invitedBy: owner.principalId,
          role: 'delegated_closer',
          githubLogin: 'closer',
          closerScope: { constraint_ids: ['C-UX-ANTISLOP'], surfaces: ['launch_packet'] },
          resolver: github,
          oauthToken: ownerSession.oauthToken,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('C-UX-ANTISLOP'),
      });

      await expect(
        createInvite(runtime.db, {
          projectId,
          invitedBy: owner.principalId,
          role: 'delegated_closer',
          githubLogin: 'closer',
          closerScope: { constraint_ids: ['C-OLD'], surfaces: ['launch_packet'] },
          resolver: github,
          oauthToken: ownerSession.oauthToken,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('C-OLD'),
      });

      await expect(
        createInvite(runtime.db, {
          projectId,
          invitedBy: owner.principalId,
          role: 'delegated_closer',
          githubLogin: 'closer',
          closerScope: { constraint_ids: ['C-OK'], surfaces: ['nope_surface'] },
          resolver: github,
          oauthToken: ownerSession.oauthToken,
        }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('nope_surface'),
      });

      const mixed = await createInvite(runtime.db, {
        projectId,
        invitedBy: owner.principalId,
        role: 'delegated_closer',
        githubLogin: 'closer',
        closerScope: { constraint_ids: ['C-OK', 'C-TYPO'], surfaces: ['launch_packet'] },
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      }).then(
        () => null,
        (error: unknown) => error as { code?: string; message?: string },
      );
      expect(mixed).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(mixed?.message).toContain('C-TYPO');
      expect(mixed?.message).not.toContain('C-OK');

      const invites = await runtime.db.query<{ id: string; revoked_at: string | null }>(
        `SELECT id, revoked_at FROM project_invites WHERE project_id = $1`,
        [projectId],
      );
      expect(invites).toEqual([
        expect.objectContaining({ id: 'inv_expired_seed', revoked_at: null }),
      ]);

      const afterEvents = await runtime.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM events WHERE project_id = $1 AND kind = 'admin_invite_created'`,
        [projectId],
      );
      expect(afterEvents[0]?.n).toBe(beforeEvents[0]?.n);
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
      await runtime.db.query(`UPDATE projects SET profile = $2::jsonb WHERE id = $1`, [
        projectId,
        JSON.stringify({
          ...DEFAULT_PROFILE,
          surfaces: [{ id: 's1', accepted_kinds: ['report'], metrics_schema: [] }],
        }),
      ]);
      await runtime.db.query(
        `INSERT INTO intent_versions (
          project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id, at
        ) VALUES ($1, 1, 'p', 'e', '[]'::jsonb, $2::jsonb, '[]'::jsonb, '[]'::jsonb, $3, now())`,
        [
          projectId,
          JSON.stringify([
            {
              id: 'c1',
              definition_sha256: 'sha256:c1',
              invariant: 'c1',
              watch_paths: ['**'],
              surface: 's1',
              blocks_merge: true,
              status: 'active',
            },
          ]),
          owner.principalId,
        ],
      );
      await runtime.db.query(`UPDATE projects SET intent_version = 1 WHERE id = $1`, [projectId]);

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
