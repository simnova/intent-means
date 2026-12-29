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

const bootstrapPayload = {
  enabled: true,
  project_id: 'intent-means',
  personas: {
    engineer: { role: 'engineer', display_name: 'Engineer', token: 'e' },
    closer: { role: 'closer', display_name: 'Closer', token: 'c' },
    owner: { role: 'owner', display_name: 'Owner', token: 'o' },
  },
};

function bootstrapResponse(): Response {
  return new Response(JSON.stringify(bootstrapPayload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('bootstrap cache', () => {
  afterEach(() => {
    resetBootstrapCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps a newer cache entry when an older in-flight request fails late', async () => {
    const a = deferred<Response>();
    const b = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    vi.stubGlobal('fetch', fetchMock);

    const firstRead = fetchBootstrap();
    resetBootstrapCache();
    const secondRead = fetchBootstrap();

    a.reject(new Error('stale bootstrap failure'));

    await expect(firstRead).rejects.toThrow('stale bootstrap failure');

    b.resolve(bootstrapResponse());
    await expect(secondRead).resolves.toEqual(bootstrapPayload);

    const thirdRead = fetchBootstrap();
    await expect(thirdRead).resolves.toEqual(bootstrapPayload);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears a current failure so the next read retries', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('bootstrap unavailable'))
      .mockResolvedValueOnce(bootstrapResponse());
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchBootstrap()).rejects.toThrow('bootstrap unavailable');
    await expect(fetchBootstrap()).resolves.toEqual(bootstrapPayload);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
