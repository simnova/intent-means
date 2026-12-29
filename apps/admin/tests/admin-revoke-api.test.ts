import { afterEach, describe, expect, it, vi } from 'vitest';

type RevokeFn = (projectId: string, targetId: string) => Promise<unknown>;

type AdminApi = {
  revokeProjectInvite: RevokeFn;
  revokeProjectMember: RevokeFn;
  revokeProjectToken: RevokeFn;
};

const apiPath = '../src/api.js';

async function loadApi(): Promise<AdminApi> {
  return (await import(apiPath)) as AdminApi;
}

type RevokeCase = {
  name: keyof AdminApi;
  segment: 'members' | 'tokens' | 'invites';
  projectId: string;
  targetId: string;
};

const cases: RevokeCase[] = [
  {
    name: 'revokeProjectMember',
    segment: 'members',
    projectId: 'project/ A?B#1',
    targetId: 'member/ C?D#2',
  },
  {
    name: 'revokeProjectToken',
    segment: 'tokens',
    projectId: 'project/ E?F#3',
    targetId: 'token/ G?H#4',
  },
  {
    name: 'revokeProjectInvite',
    segment: 'invites',
    projectId: 'project/ I?J#5',
    targetId: 'invite/ K?L#6',
  },
];

describe('admin revoke API requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(cases)(
    '$name sends one bodyless same-origin DELETE to the exact $segment URL',
    async ({ name, segment, projectId, targetId }) => {
      const api = await loadApi();
      const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      await api[name](projectId, targetId);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(
        `/api/ui/admin/projects/${encodeURIComponent(projectId)}/${segment}/${encodeURIComponent(targetId)}`,
      );
      expect(init.method).toBe('DELETE');
      expect(init.credentials).toBe('same-origin');
      expect(init.body).toBeUndefined();
    },
  );

  it.each(cases)('$name rejects a 403 without retry', async ({ name, projectId, targetId }) => {
    const api = await loadApi();
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(api[name](projectId, targetId)).rejects.toThrow('Forbidden');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
