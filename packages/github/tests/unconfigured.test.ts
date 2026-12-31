import { type GithubClient, UnconfiguredGithubClient } from '@intentmeans/github';
import { afterEach, describe, expect, it, vi } from 'vitest';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('UnconfiguredGithubClient', () => {
  it('still resolves OAuth user and repo lookups via fetch', async () => {
    const client: GithubClient = new UnconfiguredGithubClient();
    vi.stubGlobal('fetch', async (input: string | URL | Request): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/user')) return jsonResponse({ id: 1, login: 'octo' });
      if (url.includes('/users/')) return jsonResponse({ id: 2, login: 'hubot', type: 'Bot' });
      if (url.includes('/repositories/')) {
        return jsonResponse({
          id: 42,
          full_name: 'acme/widgets',
          default_branch: 'main',
          archived: false,
        });
      }
      if (url.includes('/repos/acme/widgets'))
        return jsonResponse({ permissions: { admin: true } });
      return jsonResponse({}, 404);
    });

    await expect(client.getAuthenticatedUser('token')).resolves.toEqual({
      id: 1,
      login: 'octo',
      type: undefined,
    });
    await expect(client.getUserByLogin('token', 'hubot')).resolves.toEqual({
      id: 2,
      login: 'hubot',
      type: 'Bot',
    });
    await expect(client.getRepo('token', 42)).resolves.toEqual({
      id: 42,
      full_name: 'acme/widgets',
      default_branch: 'main',
      archived: false,
    });
    await expect(client.userIsAdmin('token', 42)).resolves.toBe(true);
    await expect(client.userCanReadRepo('token', 42)).resolves.toBe(true);
  });

  it('maps 404 user lookups to null, other failures to errors, and unreadable repos to false', async () => {
    const client: GithubClient = new UnconfiguredGithubClient();
    vi.stubGlobal('fetch', async () => jsonResponse({ message: 'Not Found' }, 404));
    await expect(client.getUserByLogin('token', 'ghost')).resolves.toBeNull();
    await expect(client.userCanReadRepo('token', 42)).resolves.toBe(false);

    vi.stubGlobal('fetch', async () => jsonResponse({}, 500));
    await expect(client.getUserByLogin('token', 'hubot')).rejects.toThrow('500');
    await expect(client.getAuthenticatedUser('token')).rejects.toThrow('500');
    await expect(client.getRepo('token', 42)).rejects.toThrow('500');
  });

  it('reports non-admins when permissions deny admin', async () => {
    const client: GithubClient = new UnconfiguredGithubClient();
    vi.stubGlobal('fetch', async (input: string | URL | Request): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/repositories/')) {
        return jsonResponse({
          id: 42,
          full_name: 'acme/widgets',
          default_branch: 'main',
          archived: false,
        });
      }
      return jsonResponse({ permissions: { admin: false } });
    });
    await expect(client.userIsAdmin('token', 42)).resolves.toBe(false);
  });

  it('throws SERVICE_UNAVAILABLE for every installation-scoped operation', async () => {
    const client: GithubClient = new UnconfiguredGithubClient();
    const unavailable = /GitHub App is not configured/;
    await expect(client.installationOwnsRepo(1, 42)).rejects.toThrow(unavailable);
    await expect(client.getCommitTreeOid(42, 'abc1234')).rejects.toThrow(unavailable);
    await expect(client.getObject(42, 'HEAD')).rejects.toThrow(unavailable);
    await expect(client.listPullRequestFiles(1, 'acme/widgets', 12)).rejects.toThrow(unavailable);
    await expect(client.listCommitFiles(1, 'acme/widgets', 'abc1234')).rejects.toThrow(unavailable);
    await expect(
      client.upsertCheckRun(1, {
        owner: 'acme',
        repo: 'widgets',
        headSha: 'abc1234',
        conclusion: 'success',
        summary: 'x',
      }),
    ).rejects.toThrow(unavailable);
    await expect(client.auditBranchProtection(1, 'acme/widgets', 'main', 99)).rejects.toThrow(
      unavailable,
    );
    await expect(client.inspectDefaultBranchProtection(1, 'acme/widgets', 'main')).rejects.toThrow(
      unavailable,
    );
    await expect(client.findMergedPullBySha(1, 'acme/widgets', 'abc1234')).rejects.toThrow(
      unavailable,
    );
    await expect(client.resolveRef(1, 'acme/widgets', 'main')).rejects.toThrow(unavailable);
    await expect(client.getPullRequest(1, 'acme/widgets', 12)).rejects.toThrow(unavailable);
    await expect(client.listOpenPullRequests(1, 'acme/widgets')).rejects.toThrow(unavailable);
    await expect(client.createIssueComment(1, 'acme/widgets', 12, 'hi')).rejects.toThrow(
      unavailable,
    );
    await expect(client.getCommitParents(1, 'acme/widgets', 'abc1234')).rejects.toThrow(
      unavailable,
    );
    await expect(client.compareCommits(1, 'acme/widgets', 'a', 'b')).rejects.toThrow(unavailable);
  });
});
