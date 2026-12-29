import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchBootstrap, resetBootstrapCache } from '../src/api.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const bootstrap = {
  enabled: true,
  project_id: 'intent-means',
  personas: {
    engineer: { role: 'engineer', display_name: 'Engineer', token: 'e' },
    closer: { role: 'closer', display_name: 'Closer', token: 'c' },
    owner: { role: 'owner', display_name: 'Owner', token: 'o' },
  },
} as const;

afterEach(() => {
  resetBootstrapCache();
  vi.unstubAllGlobals();
});

describe('fetchBootstrap cache', () => {
  it('keeps a newer bootstrap when an older request rejects late', async () => {
    const a = deferred<Response>();
    const b = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    vi.stubGlobal('fetch', fetchMock);

    const first = fetchBootstrap();
    resetBootstrapCache();
    const second = fetchBootstrap();

    a.reject(new Error('stale failure'));

    await expect(first).rejects.toThrow('stale failure');

    b.resolve(
      new Response(JSON.stringify(bootstrap), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(second).resolves.toEqual(bootstrap);
    await expect(fetchBootstrap()).resolves.toEqual(bootstrap);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears a failed current request so the next call retries', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'boom' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(bootstrap), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchBootstrap()).rejects.toThrow('boom');
    await expect(fetchBootstrap()).resolves.toEqual(bootstrap);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('resolves 404 to null', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchBootstrap()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
