import { generateKeyPairSync } from 'node:crypto';
import { LiveGithubClient } from '@intentmeans/github';
import { afterEach, describe, expect, it, vi } from 'vitest';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/**
 * Stub global fetch. Installation-token requests are answered automatically;
 * everything else is delegated to `handler`.
 */
function stubFetch(handler: (url: string, init?: RequestInit) => Response): void {
  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/access_tokens')) {
        return jsonResponse({ token: 'installation-token' });
      }
      return handler(url, init);
    },
  );
}

function makeClient(): LiveGithubClient {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  return new LiveGithubClient('99', pem);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const OUTAGE_STATUSES = [401, 403, 429, 500, 502, 503];
const UNKNOWN_COMMIT_STATUSES = [404, 422];

describe('LiveGithubClient merged-pull lookup during a GitHub outage', () => {
  it.each(OUTAGE_STATUSES)(
    'findMergedPullBySha throws an error containing %i instead of returning false',
    async (status) => {
      const client = makeClient();
      stubFetch(() => jsonResponse({}, status));
      await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).rejects.toThrow(
        String(status),
      );
    },
  );

  it.each(OUTAGE_STATUSES)(
    'getCommitParents throws an error containing %i instead of returning []',
    async (status) => {
      const client = makeClient();
      stubFetch(() => jsonResponse({}, status));
      await expect(client.getCommitParents(5, 'acme/widgets', 'abc1234')).rejects.toThrow(
        String(status),
      );
    },
  );

  it.each(UNKNOWN_COMMIT_STATUSES)(
    'findMergedPullBySha still returns false on %i (commit unknown)',
    async (status) => {
      const client = makeClient();
      stubFetch(() => jsonResponse({}, status));
      await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(false);
    },
  );

  it.each(UNKNOWN_COMMIT_STATUSES)(
    'getCommitParents still returns [] on %i (commit unknown)',
    async (status) => {
      const client = makeClient();
      stubFetch(() => jsonResponse({}, status));
      await expect(client.getCommitParents(5, 'acme/widgets', 'abc1234')).resolves.toEqual([]);
    },
  );

  it('throws when the parent merged-pull lookup is unanswered', async () => {
    const client = makeClient();
    stubFetch((url) => {
      if (url.endsWith('/commits/abc1234/pulls')) return jsonResponse([]);
      if (url.endsWith('/commits/abc1234')) return jsonResponse({ parents: [{ sha: 'parent1' }] });
      if (url.includes('/commits/parent1/pulls')) return jsonResponse({}, 503);
      return jsonResponse({}, 404);
    });
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).rejects.toThrow('503');
  });

  it.each(UNKNOWN_COMMIT_STATUSES)(
    'treats a %i parent merged-pull lookup as no merged PR',
    async (status) => {
      const client = makeClient();
      stubFetch((url) => {
        if (url.endsWith('/commits/abc1234/pulls')) return jsonResponse([]);
        if (url.endsWith('/commits/abc1234'))
          return jsonResponse({ parents: [{ sha: 'parent1' }] });
        if (url.includes('/commits/parent1/pulls')) return jsonResponse({}, status);
        return jsonResponse({}, 404);
      });
      await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(false);
    },
  );

  it('throws when looking up the parents of an unassociated commit fails', async () => {
    const client = makeClient();
    stubFetch((url) => {
      if (url.endsWith('/commits/abc1234/pulls')) return jsonResponse([]);
      if (url.endsWith('/commits/abc1234')) return jsonResponse({}, 429);
      return jsonResponse({}, 404);
    });
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).rejects.toThrow('429');
  });

  it('keeps successful responses behaving as before', async () => {
    const client = makeClient();

    stubFetch((url) =>
      url.endsWith('/commits/abc1234/pulls')
        ? jsonResponse([{ merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: 'abc1234' }])
        : jsonResponse({}, 404),
    );
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(true);

    stubFetch((url) => {
      if (url.endsWith('/commits/abc1234/pulls')) return jsonResponse([]);
      if (url.endsWith('/commits/abc1234'))
        return jsonResponse({ parents: [{ sha: 'parent1' }, { sha: 'p2' }] });
      return jsonResponse({}, 404);
    });
    await expect(client.getCommitParents(5, 'acme/widgets', 'abc1234')).resolves.toEqual([
      'parent1',
      'p2',
    ]);
    // Parent pulls 404 -> no merged PR for any parent.
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(false);

    stubFetch((url) => {
      if (url.endsWith('/commits/abc1234/pulls')) return jsonResponse([]);
      if (url.endsWith('/commits/abc1234')) return jsonResponse({ parents: [{ sha: 'parent1' }] });
      if (url.includes('/commits/parent1/pulls')) {
        return jsonResponse([{ merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: 'parent1' }]);
      }
      return jsonResponse({}, 404);
    });
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(true);
  });
});
