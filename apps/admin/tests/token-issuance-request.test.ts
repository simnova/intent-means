import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueProjectToken } from '../src/api.js';

describe('issueProjectToken', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('posts only the original principal_id to the once-encoded project tokens URL and returns the token unchanged', async () => {
    const projectId = 'proj/a b%c?d#e';
    const principalId = 'user/1 name?x#y%z';
    const responseBody = {
      token: 'synthetic-token-value',
      token_record: {
        id: 'tok_1',
        project_id: projectId,
        principal_id: principalId,
        principal_role: 'worker',
        github_login: null,
        github_user_id: null,
        issued_by: 'own_1',
        expires_at: '2026-02-01T00:00:00Z',
        revoked_at: null,
        status: 'active' as const,
      },
      warning: '',
    };

    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await issueProjectToken(projectId, principalId);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/ui/admin/projects/proj%2Fa%20b%25c%3Fd%23e/tokens');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');

    const headers = new Headers(init.headers);
    expect(headers.get('content-type')).toBe('application/json');

    expect(JSON.parse(String(init.body))).toEqual({ principal_id: principalId });
    expect(Object.keys(JSON.parse(String(init.body)) as Record<string, unknown>)).toEqual([
      'principal_id',
    ]);

    expect(result).toEqual(responseBody);
  });
});
