import { afterEach, describe, expect, it, vi } from 'vitest';

type InventoryFn = (projectId: string) => Promise<unknown>;

const apiModule = ['..', 'src', 'api.js'].join('/');
const { fetchProjectInvites, fetchProjectMembers, fetchProjectTokens } = (await import(
  /* @vite-ignore */ apiModule
)) as {
  fetchProjectInvites: InventoryFn;
  fetchProjectMembers: InventoryFn;
  fetchProjectTokens: InventoryFn;
};

const projectId = 'proj/a b%c?d';
const encodedProjectId = 'proj%2Fa%20b%25c%3Fd';

const memberInventory = {
  project_id: projectId,
  viewer_role: 'owner',
  members: [
    {
      principal_id: 'principal-1',
      project_id: projectId,
      role: 'owner',
      github_user_id: 1,
      github_login: 'octocat',
      frozen_at: null,
      revoked_at: null,
      status: 'active' as const,
    },
  ],
};

const tokenInventory = {
  project_id: projectId,
  viewer_role: 'owner',
  tokens: [
    {
      id: 'tok_1',
      project_id: projectId,
      principal_id: 'principal-1',
      principal_role: 'owner',
      github_login: 'octocat',
      github_user_id: 1,
      issued_by: 'principal-1',
      expires_at: '2027-01-01T00:00:00Z',
      revoked_at: null,
      status: 'active' as const,
    },
  ],
};

const inviteInventory = {
  project_id: projectId,
  invites: [
    {
      id: 'inv_1',
      project_id: projectId,
      github_login: 'next-person',
      github_user_id: 2,
      role: 'closer',
      closer_scope: { constraint_ids: ['C-1'], surfaces: ['owner_review'] },
      invited_by: 'octocat',
      created_at: '2026-12-29T00:00:00Z',
      expires_at: '2027-01-05T00:00:00Z',
      accepted_at: null,
      accepted_principal_id: null,
      revoked_at: null,
      status: 'pending' as const,
    },
  ],
};

describe('project inventory request scoping', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    {
      name: 'fetchProjectMembers',
      call: fetchProjectMembers,
      suffix: 'members',
      fixture: memberInventory,
    },
    {
      name: 'fetchProjectTokens',
      call: fetchProjectTokens,
      suffix: 'tokens',
      fixture: tokenInventory,
    },
    {
      name: 'fetchProjectInvites',
      call: fetchProjectInvites,
      suffix: 'invites',
      fixture: inviteInventory,
    },
  ])('$name reads only the selected project inventory', async ({ call, suffix, fixture }) => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(fixture), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await call(projectId);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/ui/admin/projects/${encodedProjectId}/${suffix}`);
    expect(url.match(/\/api\/ui\/admin\/projects\//g)).toHaveLength(1);
    expect(url.split('/').slice(-2)).toEqual([encodedProjectId, suffix]);

    expect(init.credentials).toBe('same-origin');
    expect(init.body).toBeUndefined();

    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBeNull();
    expect([...headers.keys()]).toEqual([]);

    expect(result).toEqual(fixture);
  });
});
