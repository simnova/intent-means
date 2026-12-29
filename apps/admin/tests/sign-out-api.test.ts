import { afterEach, describe, expect, it, vi } from 'vitest';
import { signOut } from '../src/api';

describe('signOut', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends one same-origin DELETE to /api/ui/session and resolves on an empty 204', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(signOut()).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined];
    const [url, init] = call;
    expect(url).toBe('/api/ui/session');
    expect(init?.method).toBe('DELETE');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.body ?? undefined).toBeUndefined();

    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect([...headers.keys()]).toEqual([]);
  });

  it('rejects with HTTP 500 for an HTML error response without exposing markup', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('<!doctype html><html><body>Server Error</body></html>', {
          status: 500,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const error = await signOut().then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('HTTP 500');
    expect((error as Error).message).not.toContain('<');
    expect((error as Error).message).not.toContain('Server Error');
  });
});
