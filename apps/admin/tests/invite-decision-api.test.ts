import { afterEach, describe, expect, it, vi } from 'vitest';
import { acceptAdminInvite, declineAdminInvite } from '../src/api.js';

const inviteId = 'inv/ite me%now?x#y';
const encodedId = 'inv%2Fite%20me%25now%3Fx%23y';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('invite decision API', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('POSTs accept to the once-encoded invite URL with same-origin credentials and an empty JSON body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await acceptAdminInvite(inviteId);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/ui/admin/invites/${encodedId}/accept`);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.body).toBe(JSON.stringify({}));
  });

  it('POSTs decline to the once-encoded invite URL with same-origin credentials and an empty JSON body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await declineAdminInvite(inviteId);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/ui/admin/invites/${encodedId}/decline`);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.body).toBe(JSON.stringify({}));
  });

  it('surfaces the server error for a rejected decision without retry', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ message: 'Invite no longer valid' }, 409));
    vi.stubGlobal('fetch', fetchMock);

    await expect(acceptAdminInvite(inviteId)).rejects.toThrow('Invite no longer valid');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
