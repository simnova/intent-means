import { getRuntime } from '@intentmeans/api';
import { GET } from '@intentmeans/api/routes/ui-console';
import { createUiSession, handleHttpTool } from '@intentmeans/engine';
import type { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE, IntentMeansError } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type TestRuntime = Awaited<ReturnType<typeof getRuntime>>;

type ConsoleBody = {
  authenticated?: boolean;
  user?: { login: string; github_user_id: number };
  projects?: Array<{ project_id: string; role: string; can_mutate: boolean }>;
  read_only?: boolean;
  error?: string;
  message?: string;
};

function cookieHeader(sessionId: string): Headers {
  return new Headers({ cookie: `im_session=${encodeURIComponent(sessionId)}` });
}

async function load() {
  const runtime = await getRuntime();
  const github = runtime.github as FakeGithubClient;
  github.seedUser('oauth-owner', { id: 1, login: 'owner' });

  const created = await handleHttpTool(
    runtime,
    'create_project',
    { name: 'Demo', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-owner' },
    new Headers(),
  );
  const createdBody = created.body as { project_id: string; token: string };

  const ownerSession = await createUiSession(runtime.db, {
    githubUserId: 1,
    login: 'owner',
    oauthToken: 'oauth-owner',
  });

  return {
    runtime,
    github,
    projectId: createdBody.project_id,
    ownerToken: createdBody.token,
    ownerSessionId: ownerSession.sessionId,
  };
}

async function makeSession(
  runtime: TestRuntime,
  github: FakeGithubClient,
  githubUserId: number,
  login: string,
): Promise<{ sessionId: string; oauthToken: string }> {
  const oauthToken = `oauth-${login}`;
  github.seedUser(oauthToken, { id: githubUserId, login });
  const session = await createUiSession(runtime.db, {
    githubUserId,
    login,
    oauthToken,
  });
  return { sessionId: session.sessionId, oauthToken };
}

async function addPrincipal(
  runtime: TestRuntime,
  projectId: string,
  principalId: string,
  role: string,
  githubUserId: number,
  revoked = false,
): Promise<void> {
  if (revoked) {
    await runtime.db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id, revoked_at)
       VALUES ($1, $2, $3, $4, now())`,
      [projectId, principalId, role, githubUserId],
    );
    return;
  }
  await runtime.db.query(
    `INSERT INTO principals (project_id, id, role, github_user_id)
     VALUES ($1, $2, $3, $4)`,
    [projectId, principalId, role, githubUserId],
  );
}

async function addRepo(
  runtime: TestRuntime,
  projectId: string,
  githubRepoId: number,
): Promise<void> {
  await runtime.db.query(
    `INSERT INTO project_repos
       (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
     VALUES ($1, $2, $3, 9001, $4, 'main')`,
    [`repo-${githubRepoId}`, projectId, githubRepoId, `simnova/repo-${githubRepoId}`],
  );
}

async function getConsole(sessionId?: string): Promise<Response> {
  return GET(
    new Request(
      'http://localhost/api/ui/console',
      sessionId ? { headers: cookieHeader(sessionId) } : undefined,
    ),
  );
}

describe('ui console route', () => {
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
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('returns 401 UNAUTHORIZED when the session cookie is missing', async () => {
    const res = await getConsole();
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'UNAUTHORIZED' });
  });

  it('returns 401 UNAUTHORIZED when the session cookie is invalid', async () => {
    const res = await getConsole('im_not-a-real-session');
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'UNAUTHORIZED' });
  });

  it('returns 401 UNAUTHORIZED instead of throwing when the session is expired', async () => {
    const { runtime, ownerSessionId } = await load();
    await runtime.db.query(`UPDATE ui_sessions SET expires_at = now() - interval '1 hour'`);
    const res = await getConsole(ownerSessionId);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'UNAUTHORIZED' });
  });

  it('lists only the own project for an active member without repo read access', async () => {
    const { runtime, github, projectId } = await load();

    // A second project the member does not belong to.
    github.seedUser('oauth-other', { id: 390, login: 'other' });
    const createdOther = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Other', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-other' },
      new Headers(),
    );
    const otherProjectId = (createdOther.body as { project_id: string }).project_id;
    expect(otherProjectId).not.toBe(projectId);

    // The registered repo is unknown to the fake GitHub client, so the
    // closer cannot read it (and is not a repo admin).
    await addRepo(runtime, projectId, 91001);
    await addPrincipal(runtime, projectId, 'closer-principal', 'delegated_closer', 301);

    const closer = await makeSession(runtime, github, 301, 'closer');
    const res = await getConsole(closer.sessionId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConsoleBody;
    expect(body.authenticated).toBe(true);
    expect(body.user).toEqual({ login: 'closer', github_user_id: 301 });
    expect(body.projects).toEqual([
      { project_id: projectId, role: 'delegated_closer', can_mutate: true },
    ]);
    expect(body.read_only).toBe(false);
  });

  it('keeps 200 and the stored role when userIsAdmin rejects like the live client', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91009);
    await addPrincipal(runtime, projectId, 'closer-principal', 'delegated_closer', 309);

    const member = await makeSession(runtime, github, 309, 'no-access-closer');
    vi.spyOn(github, 'userCanReadRepo').mockResolvedValue(false);
    const isAdminSpy = vi
      .spyOn(github, 'userIsAdmin')
      .mockRejectedValue(new Error('GitHub repo lookup failed: 404'));

    const res = await getConsole(member.sessionId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConsoleBody;
    expect(body.authenticated).toBe(true);
    expect(body.projects).toEqual([
      { project_id: projectId, role: 'delegated_closer', can_mutate: true },
    ]);
    expect(isAdminSpy).not.toHaveBeenCalled();
  });

  it('keeps 200 and the role from the readable repo when a sibling repo is unreadable', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91010);
    await addRepo(runtime, projectId, 91011);

    const viewer = await makeSession(runtime, github, 310, 'partial-viewer');
    const owner = await makeSession(runtime, github, 311, 'partial-owner');
    vi.spyOn(github, 'userCanReadRepo').mockImplementation(
      async (token, repoId) =>
        (token === viewer.oauthToken || token === owner.oauthToken) && repoId === 91010,
    );
    const isAdminSpy = vi.spyOn(github, 'userIsAdmin').mockImplementation(async (token, repoId) => {
      if (repoId !== 91010) {
        // Mirrors LiveGithubClient.userIsAdmin failing on a repo the token cannot read.
        throw new Error('GitHub repo lookup failed: 404');
      }
      return token === owner.oauthToken;
    });

    const viewerRes = await getConsole(viewer.sessionId);
    expect(viewerRes.status).toBe(200);
    const viewerBody = (await viewerRes.json()) as ConsoleBody;
    expect(viewerBody.projects).toEqual([
      { project_id: projectId, role: 'viewer', can_mutate: false },
    ]);
    expect(viewerBody.read_only).toBe(true);

    const ownerRes = await getConsole(owner.sessionId);
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as ConsoleBody;
    expect(ownerBody.projects).toEqual([
      { project_id: projectId, role: 'owner', can_mutate: true },
    ]);

    expect(isAdminSpy).toHaveBeenCalledWith(viewer.oauthToken, 91010);
    expect(isAdminSpy).toHaveBeenCalledWith(owner.oauthToken, 91010);
    expect(isAdminSpy).not.toHaveBeenCalledWith(expect.anything(), 91011);
  });

  it('still surfaces GitHub outages as SERVICE_UNAVAILABLE instead of hiding them', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91012);
    await addPrincipal(runtime, projectId, 'closer-principal', 'delegated_closer', 312);

    const member = await makeSession(runtime, github, 312, 'outage-closer');
    vi.spyOn(github, 'userCanReadRepo').mockRejectedValue(
      new IntentMeansError('SERVICE_UNAVAILABLE', 'GitHub unavailable'),
    );

    const res = await getConsole(member.sessionId);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'SERVICE_UNAVAILABLE' });
  });

  it('returns 401 for a signed-in user with no membership and no readable repo', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91002);

    const outsider = await makeSession(runtime, github, 302, 'outsider');
    const res = await getConsole(outsider.sessionId);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'UNAUTHORIZED' });
  });

  it('grants nothing for a revoked principal', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91003);
    await addPrincipal(runtime, projectId, 'revoked-principal', 'delegated_closer', 303, true);

    const revoked = await makeSession(runtime, github, 303, 'revoked-closer');
    const res = await getConsole(revoked.sessionId);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'UNAUTHORIZED' });
  });

  it('prefers delegated_closer over worker when a user has several principals', async () => {
    const { runtime, github, projectId } = await load();
    // Insert the worker principal first so an unordered query would pick it.
    await addPrincipal(runtime, projectId, 'a-worker-principal', 'worker', 304);
    await addPrincipal(runtime, projectId, 'z-closer-principal', 'delegated_closer', 304);

    const member = await makeSession(runtime, github, 304, 'multi-closer');
    const res = await getConsole(member.sessionId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConsoleBody;
    expect(body.projects).toEqual([
      { project_id: projectId, role: 'delegated_closer', can_mutate: true },
    ]);
  });

  it('prefers owner over worker when a user has several principals', async () => {
    const { runtime, github, projectId } = await load();
    await addPrincipal(runtime, projectId, 'a-worker-principal', 'worker', 305);
    await addPrincipal(runtime, projectId, 'z-owner-principal', 'owner', 305);

    const member = await makeSession(runtime, github, 305, 'multi-owner');
    const res = await getConsole(member.sessionId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConsoleBody;
    expect(body.projects).toEqual([{ project_id: projectId, role: 'owner', can_mutate: true }]);
  });

  it('lets a repo reader without a principal view the project read-only', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91006);
    const reader = await makeSession(runtime, github, 306, 'reader');
    vi.spyOn(github, 'userCanReadRepo').mockImplementation(
      async (token, repoId) => token === reader.oauthToken && repoId === 91006,
    );
    vi.spyOn(github, 'userIsAdmin').mockResolvedValue(false);

    const res = await getConsole(reader.sessionId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConsoleBody;
    expect(body.projects).toEqual([{ project_id: projectId, role: 'viewer', can_mutate: false }]);
    expect(body.read_only).toBe(true);
  });

  it('lets a repo admin without a principal mutate', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91007);
    const admin = await makeSession(runtime, github, 307, 'repo-admin');
    vi.spyOn(github, 'userCanReadRepo').mockImplementation(
      async (token, repoId) => token === admin.oauthToken && repoId === 91007,
    );
    vi.spyOn(github, 'userIsAdmin').mockImplementation(
      async (token, repoId) => token === admin.oauthToken && repoId === 91007,
    );

    const res = await getConsole(admin.sessionId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConsoleBody;
    expect(body.projects).toEqual([{ project_id: projectId, role: 'owner', can_mutate: true }]);
    expect(body.read_only).toBe(false);
  });

  it('does not report unexpected errors as 401', async () => {
    const { runtime, github, projectId } = await load();
    await addRepo(runtime, projectId, 91008);
    const outsider = await makeSession(runtime, github, 308, 'unlucky');
    vi.spyOn(github, 'userCanReadRepo').mockRejectedValue(new Error('github unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await getConsole(outsider.sessionId);
    expect(res.status).not.toBe(401);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: 'INTERNAL' });
  });

  it('keeps the Bearer path unchanged', async () => {
    const { ownerToken } = await load();
    const res = await GET(
      new Request('http://localhost/api/ui/console', {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
    );
    expect(res.status).toBe(200);
  });
});
