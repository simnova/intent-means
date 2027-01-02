import { getRuntime } from '@intentmeans/api';
import { POST as acceptInviteRoute } from '@intentmeans/api/routes/ui-admin-invite-accept';
import { GET as getConsole } from '@intentmeans/api/routes/ui-admin-project-console';
import { POST as postInvite } from '@intentmeans/api/routes/ui-admin-project-invites';
import { GET as getMembers } from '@intentmeans/api/routes/ui-admin-project-members';
import {
  GET as getTokens,
  POST as postToken,
} from '@intentmeans/api/routes/ui-admin-project-tokens';
import { GET as getProjects } from '@intentmeans/api/routes/ui-admin-projects';
import { DELETE as deleteSession } from '@intentmeans/api/routes/ui-session';
import { createUiSession, handleHttpTool } from '@intentmeans/engine';
import type { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE, hashToken } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function cookieHeader(sessionId: string): Headers {
  return new Headers({ cookie: `im_session=${encodeURIComponent(sessionId)}` });
}

describe('admin API routes', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('INTENTMEANS_DEV_UI', '1');
    vi.stubEnv('INTENTMEANS_LOCAL_GITHUB_FAKE', '1');
    vi.stubEnv('INTENTMEANS_ALLOW_DEV_WEBHOOK_SECRET', '1');
    vi.stubEnv('GITHUB_CLIENT_ID', '');
    vi.stubEnv('GITHUB_CLIENT_SECRET', '');
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function load() {
    const runtime = await getRuntime();
    const github = runtime.github as FakeGithubClient;
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedUser('oauth-worker', { id: 2, login: 'worker' });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      {
        name: 'Demo',
        profile: DEFAULT_PROFILE,
        github_oauth_token: 'oauth-owner',
      },
      new Headers(),
    );
    const projectId = (created.body as { project_id: string }).project_id;

    const ownerSession = await createUiSession(runtime.db, {
      githubUserId: 1,
      login: 'owner',
      oauthToken: 'oauth-owner',
    });
    const workerSession = await createUiSession(runtime.db, {
      githubUserId: 2,
      login: 'worker',
      oauthToken: 'oauth-worker',
    });

    return {
      runtime,
      projectId,
      ownerSessionId: ownerSession.sessionId,
      workerSessionId: workerSession.sessionId,
    };
  }

  it('returns only the signed-in closer’s scope for the requested project', async () => {
    const { runtime, projectId, ownerSessionId, workerSessionId } = await load();
    const other = await load();
    const read = (id: string, session = workerSessionId) =>
      getMembers(
        new Request(`http://localhost/api/ui/admin/projects/${id}/members`, {
          headers: cookieHeader(session),
        }),
        { params: Promise.resolve({ projectId: id }) },
      );
    expect((await read(projectId)).status).toBe(403);
    for (const [id, surface] of [
      [projectId, 'web'],
      [other.projectId, 'api'],
    ] as const) {
      const scope = { constraint_ids: [`C-${surface}`], surfaces: [surface] };
      await runtime.db.query(
        `INSERT INTO principals (project_id, id, role, github_user_id, github_login, closer_scope)
         VALUES ($1, 'self', 'delegated_closer', 2, 'worker', $2),
                ($1, 'peer', 'delegated_closer', 3, 'peer', $3)`,
        [id, JSON.stringify(scope), JSON.stringify({ constraint_ids: ['private'], surfaces: [] })],
      );
      const body = await (await read(id)).json();
      expect(body.viewer_closer_scope).toEqual(scope);
      expect(JSON.stringify(body)).not.toContain('private');
      for (const member of body.members) expect(member).not.toHaveProperty('closer_scope');
    }
    expect((await (await read(projectId)).json()).viewer_closer_scope.surfaces).toEqual(['web']);
    expect(await (await read(projectId, ownerSessionId)).json()).not.toHaveProperty(
      'viewer_closer_scope',
    );
    await runtime.db.query(
      "UPDATE principals SET closer_scope = NULL WHERE project_id = $1 AND id = 'self'",
      [projectId],
    );
    expect(await (await read(projectId)).json()).toMatchObject({ viewer_closer_scope: null });
    await runtime.db.query(
      "UPDATE principals SET role = 'worker' WHERE project_id = $1 AND id = 'self'",
      [projectId],
    );
    expect(await (await read(projectId)).json()).not.toHaveProperty('viewer_closer_scope');
  });

  it('reads console state only for an active session and project principal', async () => {
    const { runtime, projectId, ownerSessionId, workerSessionId } = await load();
    const read = (id?: string) =>
      getConsole(
        new Request(`http://localhost/api/ui/admin/projects/${projectId}/console`, {
          headers: id ? cookieHeader(id) : new Headers(),
        }),
        { params: Promise.resolve({ projectId }) },
      );
    expect((await read()).status).toBe(401);
    const denied = await read(workerSessionId);
    expect(denied.status).toBe(403);
    const forbidden = await denied.json();
    expect(forbidden).toEqual({
      error: 'FORBIDDEN_ROLE',
      message: 'You are not a member of this project',
    });
    const owner = await read(ownerSessionId);
    expect(owner.status).toBe(200);
    expect(owner.headers.get('cache-control')).toContain('no-store');
    expect(await owner.json()).toMatchObject({
      project: { id: projectId },
      viewer: { role: 'owner' },
    });

    const scope = { constraint_ids: ['C1'], surfaces: ['web'] };
    await runtime.db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id, github_login, closer_scope)
       VALUES ($1, 'closer', 'delegated_closer', 2, 'worker', $2)`,
      [projectId, JSON.stringify(scope)],
    );
    const closer = await read(workerSessionId);
    expect(closer.status).toBe(200);
    expect(await closer.json()).toMatchObject({
      viewer: { principal_id: 'closer', role: 'delegated_closer', closer_scope: scope },
    });
    await runtime.db.query(
      "UPDATE principals SET revoked_at = now() WHERE project_id = $1 AND id = 'closer'",
      [projectId],
    );
    const revoked = await read(workerSessionId);
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toEqual(forbidden);
    await runtime.db.query(
      "UPDATE ui_sessions SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [hashToken(ownerSessionId)],
    );
    expect((await read(ownerSessionId)).status).toBe(401);
  });

  it('returns 401 for unauthenticated admin requests', async () => {
    await load();
    const res = await getProjects(new Request('http://localhost/api/ui/admin/projects'));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'UNAUTHORIZED' });
  });

  it('rejects cross-origin and cross-site mutations (CSRF)', async () => {
    const { projectId, ownerSessionId } = await load();

    const crossOrigin = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(crossOrigin.status).toBe(403);

    const crossSite = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          'sec-fetch-site': 'cross-site',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(crossSite.status).toBe(403);

    const crossSiteDelete = await deleteSession(
      new Request('http://localhost/api/ui/session', {
        method: 'DELETE',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'sec-fetch-site': 'cross-site',
        },
      }),
    );
    expect(crossSiteDelete.status).toBe(403);
  });

  it('rejects missing Origin and missing Sec-Fetch-Site on mutation', async () => {
    const { projectId, ownerSessionId } = await load();
    const res = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(res.status).toBe(403);
  });

  it('allows same-origin Origin and same-origin Sec-Fetch-Site on mutation', async () => {
    const { projectId, ownerSessionId } = await load();

    const byOrigin = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(byOrigin.status).toBe(201);

    // same-origin via Sec-Fetch-Site (no Origin) is accepted (browser nav/fetch metadata case)
    const bySec = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ github_login: 'outsider', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    // outsider not seeded so this will fail with NOT_FOUND from github lookup, not CSRF
    expect(bySec.status).not.toBe(403);
  });

  it('forbids non-owner member on invite mutation but allows owner', async () => {
    const { projectId, ownerSessionId, workerSessionId } = await load();

    const forbidden = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(workerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(forbidden.status).toBe(403);

    const ok = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { invite: { github_login: string; github_user_id: number } };
    expect(body.invite.github_login).toBe('worker');
    expect(body.invite.github_user_id).toBe(2);
  });

  it('lists tokens only for owners and returns no-store', async () => {
    const { projectId, ownerSessionId, workerSessionId } = await load();

    // make worker a member
    const inviteRes = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { invite: { id: string } };

    const acceptRes = await acceptInviteRoute(
      new Request(`http://localhost/api/ui/admin/invites/${inviteBody.invite.id}/accept`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(workerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ inviteId: inviteBody.invite.id }) },
    );
    expect(acceptRes.status).toBe(200);

    const memberTokens = await getTokens(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/tokens`, {
        headers: cookieHeader(workerSessionId),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(memberTokens.status).toBe(403);

    const ownerTokens = await getTokens(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/tokens`, {
        headers: cookieHeader(ownerSessionId),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(ownerTokens.status).toBe(200);
    expect(ownerTokens.headers.get('cache-control')).toBe('no-store');
  });

  it('returns no-store on issued token responses', async () => {
    const { projectId, ownerSessionId, runtime } = await load();
    // get owner principal id
    const membersRes = await getMembers(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/members`, {
        headers: cookieHeader(ownerSessionId),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    const membersBody = (await membersRes.json()) as {
      members: Array<{ principal_id: string; role: string }>;
    };
    const owner = membersBody.members.find((m) => m.role === 'owner');
    expect(owner).toBeTruthy();

    const issued = await postToken(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/tokens`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ principal_id: owner?.principal_id }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(issued.status).toBe(200);
    expect(issued.headers.get('cache-control')).toBe('no-store');
    const issuedBody = (await issued.json()) as { token: string };
    expect(issuedBody.token).toBeTruthy();
    // confirm runtime is the one we created (sanity)
    expect(runtime).toBeTruthy();
  });

  it('rejects same-host origin with mismatched scheme (x-forwarded-proto aware)', async () => {
    const { projectId, ownerSessionId } = await load();

    const res = await postInvite(
      new Request(`https://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
          host: 'localhost',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'FORBIDDEN_ROLE' });

    // Same scheme is accepted (local http dev still works).
    const ok = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectId}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(ownerSessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId }) },
    );
    expect(ok.status).toBe(201);
  });

  it('expired session returns 401 on admin routes', async () => {
    const { runtime, ownerSessionId } = await load();
    await runtime.db.query(
      `UPDATE ui_sessions SET expires_at = now() - interval '1 hour' WHERE id = (SELECT id FROM ui_sessions LIMIT 1)`,
    );
    // Expire the specific session by hashing? easier: expire all.
    await runtime.db.query(`UPDATE ui_sessions SET expires_at = now() - interval '1 hour'`);
    const res = await getProjects(
      new Request('http://localhost/api/ui/admin/projects', {
        headers: cookieHeader(ownerSessionId),
      }),
    );
    expect(res.status).toBe(401);
  });

  it('owner of project A cannot access project B admin resources (cross-project)', async () => {
    const { runtime, projectId: projectA, ownerSessionId } = await load();

    // Create project B owned by a different GitHub user.
    const github = runtime.github as FakeGithubClient;
    github.seedUser('oauth-other', { id: 99, login: 'other' });
    const createdB = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Other', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-other' },
      new Headers(),
    );
    const projectB = (createdB.body as { project_id: string }).project_id;
    expect(projectB).not.toBe(projectA);

    const membersB = await getMembers(
      new Request(`http://localhost/api/ui/admin/projects/${projectB}/members`, {
        headers: cookieHeader(ownerSessionId),
      }),
      { params: Promise.resolve({ projectId: projectB }) },
    );
    expect(membersB.status).toBe(403);

    const tokensB = await getTokens(
      new Request(`http://localhost/api/ui/admin/projects/${projectB}/tokens`, {
        headers: cookieHeader(ownerSessionId),
      }),
      { params: Promise.resolve({ projectId: projectB }) },
    );
    expect(tokensB.status).toBe(403);

    // Create invite on project B as its real owner, then try to revoke via project A owner.
    const otherSession = await createUiSession(runtime.db, {
      githubUserId: 99,
      login: 'other',
      oauthToken: 'oauth-other',
    });
    const inviteRes = await postInvite(
      new Request(`http://localhost/api/ui/admin/projects/${projectB}/invites`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(cookieHeader(otherSession.sessionId)),
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ github_login: 'worker', role: 'worker' }),
      }),
      { params: Promise.resolve({ projectId: projectB }) },
    );
    expect(inviteRes.status).toBe(201);
    const inviteBody = (await inviteRes.json()) as { invite: { id: string } };

    // Owner of A cannot revoke B's invite by id.
    const { DELETE: deleteInvite } = await import(
      '@intentmeans/api/routes/ui-admin-project-invite'
    );
    const revokeRes = await deleteInvite(
      new Request(
        `http://localhost/api/ui/admin/projects/${projectB}/invites/${inviteBody.invite.id}`,
        {
          method: 'DELETE',
          headers: {
            ...Object.fromEntries(cookieHeader(ownerSessionId)),
            origin: 'http://localhost',
          },
        },
      ),
      { params: Promise.resolve({ projectId: projectB, inviteId: inviteBody.invite.id }) },
    );
    expect(revokeRes.status).toBe(403);
  });
});
