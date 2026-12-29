import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchBootstrap, resetBootstrapCache } from '../src/api.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const bootstrap = {
  enabled: true,
  project_id: 'p1',
  personas: {
    engineer: { role: 'engineer', display_name: 'Eng', token: 't1' },
    closer: { role: 'closer', display_name: 'Closer', token: 't2' },
    owner: { role: 'owner', display_name: 'Owner', token: 't3' },
  },
};

afterEach(() => {
  resetBootstrapCache();
  vi.unstubAllGlobals();
});

describe('fetchBootstrap cache', () => {
  it('keeps a newer in-flight request when an older one rejects', async () => {
    const a = deferred<Response>();
    const b = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    vi.stubGlobal('fetch', fetchMock);

    const first = fetchBootstrap();
    resetBootstrapCache();
    const second = fetchBootstrap();
    a.reject(new Error('A failed'));
    const third = fetchBootstrap();

    await expect(first).rejects.toThrow('A failed');

    b.resolve(new Response(JSON.stringify(bootstrap), { status: 200 }));

    await expect(second).resolves.toEqual(bootstrap);
    await expect(third).resolves.toEqual(bootstrap);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('permits retry after a current rejection', async () => {
    const firstResponse = deferred<Response>();
    const secondResponse = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(firstResponse.promise)
      .mockReturnValueOnce(secondResponse.promise);
    vi.stubGlobal('fetch', fetchMock);

    const first = fetchBootstrap();
    firstResponse.reject(new Error('boom'));
    await expect(first).rejects.toThrow('boom');

    const retry = fetchBootstrap();
    secondResponse.resolve(new Response(JSON.stringify(bootstrap), { status: 200 }));

    await expect(retry).resolves.toEqual(bootstrap);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
