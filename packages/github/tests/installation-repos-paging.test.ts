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

function repos(count: number, startId: number): Array<{ id: number }> {
  return Array.from({ length: count }, (_, i) => ({ id: startId + i }));
}

function stubInstallationRepos(handler: (page: number) => Response): {
  urls: string[];
  tokenRequests: () => number;
  repositoryRequests: () => string[];
} {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (url.includes('/access_tokens')) {
      return jsonResponse({ token: 'installation-token' });
    }
    if (url.includes('/installation/repositories')) {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      return handler(page);
    }
    return jsonResponse({}, 404);
  });
  return {
    urls,
    tokenRequests: () => urls.filter((url) => url.includes('/access_tokens')).length,
    repositoryRequests: () => urls.filter((url) => url.includes('/installation/repositories')),
  };
}

describe('LiveGithubClient.installationOwnsRepo paging', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns true when found on page 1 without requesting page 2', async () => {
    const client = makeClient();
    const { tokenRequests, repositoryRequests } = stubInstallationRepos(() =>
      jsonResponse({ repositories: [{ id: 1 }, { id: 42 }] }),
    );

    await expect(client.installationOwnsRepo(5, 42)).resolves.toBe(true);

    expect(repositoryRequests()).toEqual([
      'https://api.github.com/installation/repositories?per_page=100&page=1',
    ]);
    expect(tokenRequests()).toBe(1);
  });

  it('returns true when found on page 2 with a single installation token', async () => {
    const client = makeClient();
    const { tokenRequests, repositoryRequests } = stubInstallationRepos((page) => {
      if (page === 1) return jsonResponse({ repositories: repos(100, 1000) });
      if (page === 2) return jsonResponse({ repositories: [{ id: 42 }] });
      return jsonResponse({ repositories: [] });
    });

    await expect(client.installationOwnsRepo(5, 42)).resolves.toBe(true);

    expect(repositoryRequests()).toEqual([
      'https://api.github.com/installation/repositories?per_page=100&page=1',
      'https://api.github.com/installation/repositories?per_page=100&page=2',
    ]);
    expect(tokenRequests()).toBe(1);
  });

  it('returns false when absent after several full pages followed by an empty page', async () => {
    const client = makeClient();
    const { tokenRequests, repositoryRequests } = stubInstallationRepos((page) => {
      if (page >= 1 && page <= 3) {
        return jsonResponse({ repositories: repos(100, page * 1000) });
      }
      return jsonResponse({ repositories: [] });
    });

    await expect(client.installationOwnsRepo(5, 42)).resolves.toBe(false);

    expect(repositoryRequests()).toEqual([
      'https://api.github.com/installation/repositories?per_page=100&page=1',
      'https://api.github.com/installation/repositories?per_page=100&page=2',
      'https://api.github.com/installation/repositories?per_page=100&page=3',
      'https://api.github.com/installation/repositories?per_page=100&page=4',
    ]);
    expect(tokenRequests()).toBe(1);
  });

  it('returns false when page 2 responds with an error', async () => {
    const client = makeClient();
    const { tokenRequests, repositoryRequests } = stubInstallationRepos((page) => {
      if (page === 1) return jsonResponse({ repositories: repos(100, 1000) });
      return jsonResponse({ message: 'Server Error' }, 500);
    });

    await expect(client.installationOwnsRepo(5, 42)).resolves.toBe(false);

    expect(repositoryRequests()).toHaveLength(2);
    expect(repositoryRequests()[1]).toContain('page=2');
    expect(tokenRequests()).toBe(1);
  });
});
