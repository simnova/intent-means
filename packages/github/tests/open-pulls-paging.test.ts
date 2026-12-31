import { generateKeyPairSync } from 'node:crypto';
import { LiveGithubClient } from '@intentmeans/github';
import { afterEach, describe, expect, it, vi } from 'vitest';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function makeClient(): LiveGithubClient {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  return new LiveGithubClient('99', pem);
}

function pull(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    updated_at: '2026-12-24T00:00:00Z',
    user: { id: 42 },
    head: { sha: `sha-${number}`, ref: `feat-${number}`, repo: { id: 11 } },
    base: { ref: 'main' },
    ...overrides,
  };
}

const pulls = (count: number, start: number) =>
  Array.from({ length: count }, (_, i) => pull(start + i));

function stubPulls(handler: (page: number) => Response): URL[] {
  const requests: URL[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.endsWith('/access_tokens')) {
      return jsonResponse({ token: 'installation-token' });
    }
    if (url.pathname === '/repos/acme/widgets/pulls') {
      requests.push(url);
      return handler(Number(url.searchParams.get('page')));
    }
    return jsonResponse({}, 404);
  });
  return requests;
}

describe('LiveGithubClient.listOpenPullRequests', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads every page of open PRs', async () => {
    const requests = stubPulls((page) =>
      jsonResponse(page <= 2 ? pulls(100, page * 100) : pulls(5, 300)),
    );
    const listing = await makeClient().listOpenPullRequests(5, 'acme/widgets');

    expect(listing.complete).toBe(true);
    expect(listing.pulls.map((item) => item.number)).toEqual(
      Array.from({ length: 205 }, (_, i) => 100 + i),
    );
    expect(requests.map((url) => url.searchParams.get('page'))).toEqual(['1', '2', '3']);
    expect(requests.every((url) => url.searchParams.get('state') === 'open')).toBe(true);
  });

  it('maps in-repo, fork, deleted-fork and authorless PRs', async () => {
    stubPulls(() =>
      jsonResponse([
        pull(1),
        pull(2, { head: { sha: 'sha-2', ref: 'main', repo: { id: 77 } } }),
        pull(3, { head: { sha: 'sha-3', ref: 'main', repo: null }, user: null }),
      ]),
    );
    const { pulls: listed } = await makeClient().listOpenPullRequests(5, 'acme/widgets');

    expect(listed[0]).toEqual({
      number: 1,
      head_sha: 'sha-1',
      head_branch: 'feat-1',
      head_repo_id: 11,
      base_branch: 'main',
      author_id: 42,
      updated_at: '2026-12-24T00:00:00Z',
    });
    expect(listed[1]).toMatchObject({ head_repo_id: 77, author_id: 42 });
    expect(listed[2]).toMatchObject({ head_repo_id: null, author_id: null });
  });

  it('lists a PR once when it appears on two pages', async () => {
    stubPulls((page) => jsonResponse(page === 1 ? pulls(100, 1) : [pull(100), pull(101)]));
    const listing = await makeClient().listOpenPullRequests(5, 'acme/widgets');
    expect(listing.pulls).toHaveLength(101);
  });

  it('reports an incomplete listing at the page cap', async () => {
    const requests = stubPulls((page) => jsonResponse(pulls(100, page * 100)));
    const listing = await makeClient().listOpenPullRequests(5, 'acme/widgets');
    expect(listing.complete).toBe(false);
    expect(listing.pulls).toHaveLength(3000);
    expect(requests).toHaveLength(30);
  });

  it('throws instead of returning a partial list when a later page fails', async () => {
    stubPulls((page) => (page === 1 ? jsonResponse(pulls(100, 1)) : jsonResponse({}, 502)));
    await expect(makeClient().listOpenPullRequests(5, 'acme/widgets')).rejects.toThrow('502');
  });
});
