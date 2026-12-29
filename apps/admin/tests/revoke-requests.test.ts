import { afterEach, describe, expect, it, vi } from 'vitest';
import { revokeProjectInvite, revokeProjectMember, revokeProjectToken } from '../src/api';

type RevokeCase = {
  name: string;
  projectId: string;
  targetId: string;
  expectedUrl: string;
  call: (projectId: string, targetId: string) => Promise<unknown>;
};

const cases: RevokeCase[] = [
  {
    name: 'revokeProjectMember',
    projectId: 'proj/a?b#c',
    targetId: 'member/d?e#f',
    expectedUrl: '/api/ui/admin/projects/proj%2Fa%3Fb%23c/members/member%2Fd%3Fe%23f',
    call: revokeProjectMember,
  },
  {
    name: 'revokeProjectToken',
    projectId: 'proj/g?h#i',
    targetId: 'token/j?k#l',
    expectedUrl: '/api/ui/admin/projects/proj%2Fg%3Fh%23i/tokens/token%2Fj%3Fk%23l',
    call: revokeProjectToken,
  },
  {
    name: 'revokeProjectInvite',
    projectId: 'proj/m?n#o',
    targetId: 'invite/p?q#r',
    expectedUrl: '/api/ui/admin/projects/proj%2Fm%3Fn%23o/invites/invite%2Fp%3Fq%23r',
    call: revokeProjectInvite,
  },
];

describe('admin revoke request paths', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(cases)(
    '$name issues one DELETE to the encoded collection path with same-origin credentials',
    async ({ projectId, targetId, expectedUrl, call }) => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);

      await call(projectId, targetId);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(expectedUrl);
      expect(init).toMatchObject({
        method: 'DELETE',
        credentials: 'same-origin',
      });
    },
  );
});
