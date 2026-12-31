import {
  acceptInvite,
  createInvite,
  createRuntime,
  declineInvite,
  handleHttpTool,
  issueTokenForPrincipal,
  listAdminProjects,
  listInvites,
  listMembers,
  listTokens,
  type Runtime,
  requireProjectOwner,
  revokeInvite,
  revokeMember,
  revokeToken,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

describe('admin site engine', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let projectId: string;
  let ownerSession: { githubUserId: number; login: string; oauthToken: string };
  let workerSession: { githubUserId: number; login: string; oauthToken: string };
  let outsiderSession: { githubUserId: number; login: string; oauthToken: string };

  beforeEach(async () => {
    const db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedUser('oauth-worker', { id: 2, login: 'worker' });
    github.seedUser('oauth-outsider', { id: 3, login: 'outsider' });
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
    projectId = (created.body as { project_id: string }).project_id;

    ownerSession = { githubUserId: 1, login: 'owner', oauthToken: 'oauth-owner' };
    workerSession = { githubUserId: 2, login: 'worker', oauthToken: 'oauth-worker' };
    outsiderSession = { githubUserId: 3, login: 'outsider', oauthToken: 'oauth-outsider' };
  });

  it('lists projects for active members and pending invites for invitee', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    await createInvite(runtime.db, {
      projectId: projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });

    const ownerProjects = await listAdminProjects(runtime.db, ownerSession);
    expect(ownerProjects.projects[0]).toMatchObject({ project_id: projectId, role: 'owner' });
    expect(ownerProjects.pending_invites).toHaveLength(0);

    const workerProjects = await listAdminProjects(runtime.db, workerSession);
    expect(workerProjects.projects).toHaveLength(0);
    expect(workerProjects.pending_invites[0]).toMatchObject({
      project_id: projectId,
      github_login: 'worker',
      github_user_id: 2,
      role: 'worker',
      closer_scope: null,
    });
  });

  it('lists each project once with the highest active role for a user', async () => {
    // owner + worker in one project => one entry, role owner (owner was created first).
    await runtime.db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id)
       VALUES ($1, $2, 'worker', $3)`,
      [projectId, 'wrk_owner_dup', ownerSession.githubUserId],
    );
    const ownerProjects = await listAdminProjects(runtime.db, ownerSession);
    expect(ownerProjects.projects.filter((project) => project.project_id === projectId)).toEqual([
      { project_id: projectId, name: 'Demo', role: 'owner' },
    ]);

    // two same-name projects still give two entries.
    const second = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    const secondId = (second.body as { project_id: string }).project_id;
    const sameName = await listAdminProjects(runtime.db, ownerSession);
    const sameNameEntries = sameName.projects.filter((project) =>
      [projectId, secondId].includes(project.project_id),
    );
    const expectedSameName = [
      { project_id: projectId, name: 'Demo', role: 'owner' as const },
      { project_id: secondId, name: 'Demo', role: 'owner' as const },
    ].sort((a, b) => a.name.localeCompare(b.name) || a.project_id.localeCompare(b.project_id));
    expect(sameNameEntries).toEqual(expectedSameName);

    // two worker principals => one entry, role worker.
    await runtime.db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id)
       VALUES ($1, $2, 'worker', $3), ($1, $4, 'worker', $3)`,
      [projectId, 'wrk_dup_a', workerSession.githubUserId, 'wrk_dup_b'],
    );
    const workerProjects = await listAdminProjects(runtime.db, workerSession);
    expect(workerProjects.projects.filter((project) => project.project_id === projectId)).toEqual([
      { project_id: projectId, name: 'Demo', role: 'worker' },
    ]);

    // after owner principal is revoked, remaining worker principal gives worker.
    // keep another active owner in the fixture, since the last owner cannot be revoked.
    await runtime.db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id)
       VALUES ($1, $2, 'owner', $3)`,
      [projectId, 'own_second', outsiderSession.githubUserId],
    );
    const ownerPrincipal = await runtime.db.query<{ id: string }>(
      `SELECT id FROM principals
       WHERE project_id = $1 AND github_user_id = $2 AND role = 'owner' AND revoked_at IS NULL`,
      [projectId, ownerSession.githubUserId],
    );
    expect(ownerPrincipal).toHaveLength(1);
    await revokeMember(runtime.db, projectId, ownerPrincipal[0]!.id);
    const afterRevoke = await listAdminProjects(runtime.db, ownerSession);
    const afterRevokeEntries = afterRevoke.projects.filter((project) =>
      [projectId, secondId].includes(project.project_id),
    );
    const expectedAfterRevoke = [
      { project_id: projectId, name: 'Demo', role: 'worker' as const },
      { project_id: secondId, name: 'Demo', role: 'owner' as const },
    ].sort((a, b) => a.name.localeCompare(b.name) || a.project_id.localeCompare(b.project_id));
    expect(afterRevokeEntries).toEqual(expectedAfterRevoke);
  });

  it('returns each pending closer scope only to its invitee', async () => {
    const invitee = { githubUserId: 42, login: 'reviewer', oauthToken: 'oauth-reviewer' };
    github.seedUser(invitee.oauthToken, { id: invitee.githubUserId, login: invitee.login });
    const second = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Beta', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    const secondId = (second.body as { project_id: string }).project_id;
    const expected = [];
    for (const [id, scope] of [
      [projectId, { constraint_ids: ['C-1', 'C-2'], surfaces: ['owner_review'] }],
      [secondId, { constraint_ids: ['C-3'], surfaces: ['device', 'lab'] }],
    ] as const) {
      const owner = await requireProjectOwner(runtime.db, ownerSession, id);
      await runtime.db.query(`UPDATE projects SET profile = $2::jsonb WHERE id = $1`, [
        id,
        JSON.stringify({
          ...DEFAULT_PROFILE,
          surfaces: scope.surfaces.map((surface) => ({
            id: surface,
            accepted_kinds: ['report'],
            metrics_schema: [],
          })),
        }),
      ]);
      await runtime.db.query(
        `INSERT INTO intent_versions (
          project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id, at
        ) VALUES ($1, 1, 'p', 'e', '[]'::jsonb, $2::jsonb, '[]'::jsonb, '[]'::jsonb, $3, now())`,
        [
          id,
          JSON.stringify(
            scope.constraint_ids.map((constraintId) => ({
              id: constraintId,
              definition_sha256: `sha256:${constraintId}`,
              invariant: constraintId,
              watch_paths: ['**'],
              surface: scope.surfaces[0] ?? null,
              blocks_merge: true,
              status: 'active',
            })),
          ),
          owner.principalId,
        ],
      );
      await runtime.db.query(`UPDATE projects SET intent_version = 1 WHERE id = $1`, [id]);
      const invite = await createInvite(runtime.db, {
        projectId: id,
        invitedBy: owner.principalId,
        role: 'delegated_closer',
        closerScope: scope,
        githubLogin: invitee.login,
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      });
      expected.push(
        expect.objectContaining({ id: invite.id, project_id: id, closer_scope: scope }),
      );
    }

    const { pending_invites } = await listAdminProjects(runtime.db, invitee);
    expect(pending_invites).toHaveLength(2);
    expect(pending_invites).toEqual(expect.arrayContaining(expected));
    expect((await listAdminProjects(runtime.db, outsiderSession)).pending_invites).toEqual([]);
  });

  it('owner can list/revoke members but cannot revoke last owner', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    await expect(revokeMember(runtime.db, projectId, owner.principalId)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const invite = await createInvite(runtime.db, {
      projectId: projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const accepted = await acceptInvite(runtime.db, workerSession, invite.id);
    const members = await listMembers(runtime.db, projectId);
    expect(members.some((m) => m.principal_id === accepted.principal.principal_id)).toBe(true);

    const revoked = await revokeMember(runtime.db, projectId, accepted.principal.principal_id);
    expect(revoked.status).toBe('revoked');
  });

  it('token issue returns plaintext once and list never exposes hash/plaintext; revoked token fails bearer auth', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const issued = await issueTokenForPrincipal(runtime.db, projectId, owner.principalId);
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(issued.token_record).not.toHaveProperty('token_hash');
    expect(issued.token_record).not.toHaveProperty('token');

    const stored = await runtime.db.query(`SELECT token_hash FROM tokens WHERE id = $1`, [
      issued.token_record.id,
    ]);
    expect(stored[0]?.token_hash).not.toBe(issued.token);
    expect(String(stored[0]?.token_hash)).toMatch(/^[a-f0-9]{64}$/);

    const listed = await listTokens(runtime.db, projectId);
    expect(JSON.stringify(listed)).not.toContain(issued.token);
    expect(JSON.stringify(listed)).not.toContain(String(stored[0]?.token_hash));

    const before = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      new Headers({ authorization: `Bearer ${issued.token}` }),
    );
    expect(before.status).toBe(200);

    await revokeToken(runtime.db, projectId, issued.token_record.id);
    const after = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      new Headers({ authorization: `Bearer ${issued.token}` }),
    );
    expect(after.status).toBe(401);
    expect(after.body).toMatchObject({ error: 'UNAUTHORIZED' });
  });

  it('invite by username resolves to id and acceptance is only by invited github_user_id', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    // Seed a different user who later takes over the "worker" login name.
    github.seedUser('oauth-renamed', { id: 99, login: 'worker' });
    const invite = await createInvite(runtime.db, {
      projectId: projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'Worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    // The invite was resolved to id 99 (last seeded with that login) - but we must ensure it binds to id.
    // Our FakeGithubClient returns first match by scan; to make this deterministic, use a dedicated client.
    expect(invite.github_user_id).toBe(99);
    expect(invite.github_login).toBe('worker');

    await expect(acceptInvite(runtime.db, workerSession, invite.id)).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });

    const renamedSession = { githubUserId: 99, login: 'worker', oauthToken: 'oauth-renamed' };
    const accepted = await acceptInvite(runtime.db, renamedSession, invite.id);
    expect(accepted.principal.github_user_id).toBe(99);
  });

  it('rejects duplicate, expired, revoked invites and decline works for invitee', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId: projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });

    await expect(
      createInvite(runtime.db, {
        projectId: projectId,
        invitedBy: owner.principalId,
        role: 'worker',
        githubLogin: 'worker',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const declined = await declineInvite(runtime.db, workerSession, invite.id);
    expect(declined.status).toBe('revoked');
    await expect(acceptInvite(runtime.db, workerSession, invite.id)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    // Expired invite
    github.seedUser('oauth-late', { id: 5, login: 'late' });
    const lateInvite = await createInvite(runtime.db, {
      projectId: projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'late',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await runtime.db.query(
      `UPDATE project_invites SET expires_at = '2000-01-01T00:00:00Z' WHERE id = $1`,
      [lateInvite.id],
    );
    await expect(
      acceptInvite(
        runtime.db,
        { githubUserId: 5, login: 'late', oauthToken: 'oauth-late' },
        lateInvite.id,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('keeps expired invites labeled expired after reissue; decline stays revoked after expiry; accepted stays accepted', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);

    // Expired then reissue: old row must remain expired, new row pending.
    const expired = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await runtime.db.query(
      `UPDATE project_invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = $1`,
      [expired.id],
    );

    const reissued = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });

    const invitesAfterReissue = await listInvites(runtime.db, projectId);
    const oldRow = invitesAfterReissue.find((i) => i.id === expired.id);
    const newRow = invitesAfterReissue.find((i) => i.id === reissued.id);
    expect(oldRow?.status).toBe('expired');
    expect(newRow?.status).toBe('pending');
    // Cleanup must preserve the historical expiry even though it revokes the row to free the unique index.
    const oldDb = await runtime.db.query(
      `SELECT revoked_at, expires_at FROM project_invites WHERE id = $1`,
      [expired.id],
    );
    expect(oldDb[0]?.revoked_at).toBeTruthy();
    expect(new Date(String(oldDb[0]?.expires_at)).getTime()).toBeLessThanOrEqual(
      new Date(String(oldDb[0]?.revoked_at)).getTime(),
    );

    // Deterministic: expiration coincided with cleanup => expired.
    github.seedUser('oauth-coin', { id: 8, login: 'coin' });
    const coinInvite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'coin',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await runtime.db.query(
      `UPDATE project_invites
       SET accepted_at = NULL, revoked_at = '2026-06-01T00:00:00.000Z', expires_at = '2026-06-01T00:00:00.000Z'
       WHERE id = $1`,
      [coinInvite.id],
    );
    const invitesAfterCoincide = await listInvites(runtime.db, projectId);
    expect(invitesAfterCoincide.find((i) => i.id === coinInvite.id)?.status).toBe('expired');

    // Decline/revocation before expiry must remain revoked after expiry passes.
    github.seedUser('oauth-late2', { id: 6, login: 'late2' });
    const declinedInvite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'late2',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const declined = await declineInvite(
      runtime.db,
      { githubUserId: 6, login: 'late2', oauthToken: 'oauth-late2' },
      declinedInvite.id,
    );
    expect(declined.status).toBe('revoked');
    await runtime.db.query(
      `UPDATE project_invites
       SET revoked_at = '2026-01-01T00:00:00.000Z', expires_at = '2026-01-02T00:00:00.000Z'
       WHERE id = $1`,
      [declinedInvite.id],
    );
    const invitesAfterExpiry = await listInvites(runtime.db, projectId);
    expect(invitesAfterExpiry.find((i) => i.id === declinedInvite.id)?.status).toBe('revoked');

    // Owner revocation before expiry must also remain revoked after expiry.
    github.seedUser('oauth-rev', { id: 9, login: 'rev' });
    const revInvite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'rev',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await revokeInvite(runtime.db, projectId, revInvite.id, owner.principalId);
    await runtime.db.query(
      `UPDATE project_invites
       SET revoked_at = '2026-01-01T00:00:00.000Z', expires_at = '2026-01-02T00:00:00.000Z'
       WHERE id = $1`,
      [revInvite.id],
    );
    const invitesAfterRevoke = await listInvites(runtime.db, projectId);
    expect(invitesAfterRevoke.find((i) => i.id === revInvite.id)?.status).toBe('revoked');

    // Accepted rows must stay accepted (even if expiry is in the past).
    github.seedUser('oauth-acc', { id: 7, login: 'acc' });
    const acceptedInvite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'acc',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await acceptInvite(
      runtime.db,
      { githubUserId: 7, login: 'acc', oauthToken: 'oauth-acc' },
      acceptedInvite.id,
    );
    await runtime.db.query(
      `UPDATE project_invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = $1`,
      [acceptedInvite.id],
    );
    const invitesFinal = await listInvites(runtime.db, projectId);
    expect(invitesFinal.find((i) => i.id === acceptedInvite.id)?.status).toBe('accepted');
  });

  it('requires owner for owner-only operations and forbids non-member/worker', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    await expect(requireProjectOwner(runtime.db, workerSession, projectId)).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });
    await expect(requireProjectOwner(runtime.db, outsiderSession, projectId)).rejects.toMatchObject(
      {
        code: 'FORBIDDEN_ROLE',
      },
    );

    // Make worker a member, still not owner
    const invite = await createInvite(runtime.db, {
      projectId: projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await acceptInvite(runtime.db, workerSession, invite.id);
    await expect(requireProjectOwner(runtime.db, workerSession, projectId)).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });
  });

  it('revokeMember does not set frozen_at (revocation is not a STOP_BUDGET freeze)', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const accepted = await acceptInvite(runtime.db, workerSession, invite.id);
    const revoked = await revokeMember(runtime.db, projectId, accepted.principal.principal_id);
    expect(revoked.status).toBe('revoked');
    expect(revoked.revoked_at).toBeTruthy();
    expect(revoked.frozen_at).toBeNull();
    const rows = await runtime.db.query(
      `SELECT frozen_at, revoked_at FROM principals WHERE project_id = $1 AND id = $2`,
      [projectId, accepted.principal.principal_id],
    );
    expect(rows[0]?.frozen_at).toBeNull();
    expect(rows[0]?.revoked_at).toBeTruthy();
  });

  it('revoking one owner succeeds when another active owner remains', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'owner',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const accepted = await acceptInvite(runtime.db, workerSession, invite.id);
    const revoked = await revokeMember(runtime.db, projectId, accepted.principal.principal_id);
    expect(revoked.status).toBe('revoked');
    const members = await listMembers(runtime.db, projectId);
    const owners = members.filter((m) => m.role === 'owner' && m.status === 'active');
    expect(owners).toHaveLength(1);
    expect(owners[0]?.principal_id).toBe(owner.principalId);
  });

  it('acceptInvite is atomic: double accept does not create a second principal', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const accepted = await acceptInvite(runtime.db, workerSession, invite.id);
    expect(accepted.principal.principal_id).toBeTruthy();
    await expect(acceptInvite(runtime.db, workerSession, invite.id)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    const rows = await runtime.db.query(
      `SELECT id FROM principals WHERE project_id = $1 AND github_user_id = $2`,
      [projectId, workerSession.githubUserId],
    );
    expect(rows).toHaveLength(1);
  });

  it('expired pending invite does not block re-invite for same github user', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const first = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await runtime.db.query(
      `UPDATE project_invites SET expires_at = '2000-01-01T00:00:00Z' WHERE id = $1`,
      [first.id],
    );
    // Should succeed because expired pending invite is cleaned up.
    const second = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe('pending');

    // Old invite should no longer occupy the pending slot.
    const old = await runtime.db.query(`SELECT revoked_at FROM project_invites WHERE id = $1`, [
      first.id,
    ]);
    expect(old[0]?.revoked_at).toBeTruthy();
  });

  it('rejects inviting a GitHub organization account', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    github.seedUser('oauth-org', { id: 99, login: 'acme-org', type: 'Organization' });
    await expect(
      createInvite(runtime.db, {
        projectId,
        invitedBy: owner.principalId,
        role: 'worker',
        githubLogin: 'acme-org',
        resolver: github,
        oauthToken: ownerSession.oauthToken,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('non-owner member cannot be removed by non-owner (enforced by route/requireProjectOwner)', async () => {
    // engine revokeMember itself doesn't check actor; route does via requireProjectOwner.
    // This test documents the route-level requirement by asserting requireProjectOwner blocks worker.
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId: projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    await acceptInvite(runtime.db, workerSession, invite.id);
    await expect(requireProjectOwner(runtime.db, workerSession, projectId)).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });
  });

  it('cross-project: owner of project A cannot act on project B resources by id', async () => {
    const ownerA = await requireProjectOwner(runtime.db, ownerSession, projectId);

    // Create project B owned by a different GitHub user.
    github.seedUser('oauth-other', { id: 99, login: 'other' });
    const createdB = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Other', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-other' },
      new Headers(),
    );
    const projectB = (createdB.body as { project_id: string }).project_id;
    const otherSession = { githubUserId: 99, login: 'other', oauthToken: 'oauth-other' };
    const ownerB = await requireProjectOwner(runtime.db, otherSession, projectB);

    // Owner A cannot be resolved as owner of B.
    await expect(requireProjectOwner(runtime.db, ownerSession, projectB)).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });

    // Lists are project-scoped; B's owner is not visible in A.
    const membersA = await listMembers(runtime.db, projectId);
    expect(membersA.some((m) => m.principal_id === ownerB.principalId)).toBe(false);

    // Cannot act on B's resources by id when scoped to A.
    await expect(
      revokeMember(runtime.db, projectId, ownerB.principalId, ownerA.principalId),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    // Invite created in B cannot be revoked via A context.
    const inviteB = await createInvite(runtime.db, {
      projectId: projectB,
      invitedBy: ownerB.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: otherSession.oauthToken,
    });
    await expect(
      revokeInvite(runtime.db, projectId, inviteB.id, ownerA.principalId),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    // Token issued in B cannot be revoked via A context.
    const issuedB = await issueTokenForPrincipal(
      runtime.db,
      projectB,
      ownerB.principalId,
      ownerB.principalId,
    );
    await expect(
      revokeToken(runtime.db, projectId, issuedB.token_record.id, ownerA.principalId),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('M2: revoked inviter invalidates pending invites and acceptInvite rejects removed owner', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);

    // Make a second owner who will create an invite, then be revoked.
    const inviteOwner = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'owner',
      githubLogin: 'outsider',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const acceptedOwner = await acceptInvite(runtime.db, outsiderSession, inviteOwner.id);
    expect(acceptedOwner.principal.role).toBe('owner');

    // Second owner invites a worker.
    const workerInvite = await createInvite(runtime.db, {
      projectId,
      invitedBy: acceptedOwner.principal.principal_id,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: outsiderSession.oauthToken,
    });

    // Revoke the second owner; their pending invite must be revoked too.
    await revokeMember(
      runtime.db,
      projectId,
      acceptedOwner.principal.principal_id,
      owner.principalId,
    );
    const invites = await listInvites(runtime.db, projectId);
    const workerInviteRow = invites.find((i) => i.id === workerInvite.id);
    expect(workerInviteRow?.status).toBe('revoked');

    // A fresh invite from that now-revoked owner scenario is simulated by inserting a pending row.
    // acceptInvite must reject when inviter is no longer an active owner.
    await runtime.db.query(
      `INSERT INTO project_invites (id, project_id, github_login, github_user_id, role, invited_by, created_at, expires_at)
       VALUES ('inv_stale_owner', $1, 'worker', 2, 'worker', $2, now(), now() + interval '1 day')`,
      [projectId, acceptedOwner.principal.principal_id],
    );
    await expect(acceptInvite(runtime.db, workerSession, 'inv_stale_owner')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('M3 + L2: revokeMember closes branch scopes, enqueues PRs, and records audit event', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const accepted = await acceptInvite(runtime.db, workerSession, invite.id);

    // Create an open PR evaluation and a branch scope held by the worker.
    await runtime.db.query(
      `INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
       VALUES ('repo_demo', $1, 11, 22, 'simnova/demo', 'main')
       ON CONFLICT (id) DO NOTHING`,
      [projectId],
    );
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         project_id, github_repo_id, pr_number, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval
       ) VALUES ($1, 11, 7, 11, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'feat/x', 'main', 2, 2, 'open', false)`,
      [projectId],
    );
    await runtime.db.query(
      `INSERT INTO branch_scopes (project_id, id, github_repo_id, branch, holder_id, outcome_id, paths)
       VALUES ($1, 'bs_1', 11, 'feat/x', $2, 'oc-1', '[]'::jsonb)`,
      [projectId, accepted.principal.principal_id],
    );

    const revoked = await revokeMember(
      runtime.db,
      projectId,
      accepted.principal.principal_id,
      owner.principalId,
    );
    expect(revoked.status).toBe('revoked');

    const scopes = await runtime.db.query<{ closed_at: string | null }>(
      `SELECT closed_at FROM branch_scopes WHERE project_id = $1 AND id = 'bs_1'`,
      [projectId],
    );
    expect(scopes[0]?.closed_at).not.toBeNull();

    const prs = await runtime.db.query<{ needs_eval: boolean }>(
      `SELECT needs_eval FROM pr_evaluations WHERE project_id = $1 AND pr_number = 7`,
      [projectId],
    );
    expect(prs[0]?.needs_eval).toBe(true);

    const events = await runtime.db.query<{
      kind: string;
      ref_id: string | null;
      principal_id: string | null;
    }>(
      `SELECT kind, ref_id, principal_id FROM events WHERE project_id = $1 AND kind = 'admin_member_revoked'`,
      [projectId],
    );
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'admin_member_revoked',
        ref_id: accepted.principal.principal_id,
        principal_id: owner.principalId,
      }),
    ]);
  });

  it('L1: revokeInvite and declineInvite are guarded against double-mutation', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });

    const revoked = await revokeInvite(runtime.db, projectId, invite.id, owner.principalId);
    expect(revoked.status).toBe('revoked');
    await expect(
      revokeInvite(runtime.db, projectId, invite.id, owner.principalId),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    const invite2 = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const declined = await declineInvite(runtime.db, workerSession, invite2.id);
    expect(declined.status).toBe('revoked');
    await expect(declineInvite(runtime.db, workerSession, invite2.id)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });
});
