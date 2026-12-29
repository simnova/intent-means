import { afterEach, describe, expect, it, vi } from 'vitest';

type CreateProjectInvite = (
  projectId: string,
  body: {
    github_login: string;
    role: string;
    closer_scope?: { constraint_ids: string[]; surfaces: string[] };
  },
) => Promise<{ invite: Record<string, unknown> }>;

const apiModule = '../src/' + 'api.ts';
const { createProjectInvite } = (await import(apiModule)) as {
  createProjectInvite: CreateProjectInvite;
};

const projectId = 'team/proj 1%2?x#y';
const inviteUrl = '/api/ui/admin/projects/team%2Fproj%201%252%3Fx%23y/invites';

function invite(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv_1',
    project_id: projectId,
    github_login: 'alice',
    github_user_id: 7,
    role: 'closer',
    closer_scope: { constraint_ids: ['C-1'], surfaces: ['owner_review'] },
    invited_by: 'own_1',
    created_at: '2026-01-01T00:00:00Z',
    expires_at: '2026-01-15T00:00:00Z',
    accepted_at: null,
    accepted_principal_id: null,
    revoked_at: null,
    status: 'pending',
    ...overrides,
  };
}

function fetchCall(fetchMock: ReturnType<typeof vi.fn>) {
  const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit] | undefined;
  if (!call) throw new Error('expected one fetch call');
  return call;
}

describe('createProjectInvite transport', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('posts a closer invite with nested scope to the encoded project segment', async () => {
    const responseInvite = invite();
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ invite: responseInvite }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await createProjectInvite(projectId, {
      github_login: 'alice',
      role: 'closer',
      closer_scope: { constraint_ids: ['C-1'], surfaces: ['owner_review'] },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchCall(fetchMock);
    expect(url).toBe(inviteUrl);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({
      github_login: 'alice',
      role: 'closer',
      closer_scope: { constraint_ids: ['C-1'], surfaces: ['owner_review'] },
    });
    expect(result).toEqual({ invite: responseInvite });
  });

  it('omits scope for an unscoped role and returns the invite', async () => {
    const responseInvite = invite({
      role: 'worker',
      github_login: 'bob',
      closer_scope: null,
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ invite: responseInvite }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await createProjectInvite(projectId, {
      github_login: 'bob',
      role: 'worker',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchCall(fetchMock);
    expect(url).toBe(inviteUrl);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({ github_login: 'bob', role: 'worker' });
    expect('closer_scope' in body).toBe(false);
    expect(result).toEqual({ invite: responseInvite });
  });
});
