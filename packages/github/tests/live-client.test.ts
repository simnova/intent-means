import { generateKeyPairSync } from 'node:crypto';
import { LiveGithubClient } from '@intentmeans/github';
import { afterEach, describe, expect, it, vi } from 'vitest';

type RecordedRequest = { url: string; method: string; body: string | undefined };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/**
 * Stub global fetch with a URL router. Installation-token requests are
 * answered automatically; everything else is delegated to `handler`.
 */
function stubFetch(handler: (url: string, init?: RequestInit) => Response): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('/access_tokens')) {
        return jsonResponse({ token: 'installation-token' });
      }
      return handler(url, init);
    },
  );
  return requests;
}

function makeClient(): LiveGithubClient {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  return new LiveGithubClient('99', pem);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LiveGithubClient OAuth user/repo lookups', () => {
  it('maps the authenticated user and surfaces HTTP failures', async () => {
    const client = makeClient();
    stubFetch((url) =>
      url.endsWith('/user')
        ? jsonResponse({ id: 7, login: 'octo', type: 'User' })
        : jsonResponse({}, 404),
    );
    await expect(client.getAuthenticatedUser('oauth-token')).resolves.toEqual({
      id: 7,
      login: 'octo',
      type: 'User',
    });

    stubFetch(() => jsonResponse({}, 401));
    await expect(client.getAuthenticatedUser('bad-token')).rejects.toThrow('401');
  });

  it('looks users up by login, returning null on 404 and throwing on other failures', async () => {
    const client = makeClient();
    stubFetch(() => jsonResponse({ id: 8, login: 'hubot' }));
    await expect(client.getUserByLogin('oauth-token', 'hub ot')).resolves.toEqual({
      id: 8,
      login: 'hubot',
      type: undefined,
    });

    stubFetch(() => jsonResponse({ message: 'Not Found' }, 404));
    await expect(client.getUserByLogin('oauth-token', 'ghost')).resolves.toBeNull();

    stubFetch(() => jsonResponse({}, 401));
    await expect(client.getUserByLogin('oauth-token', 'hubot')).rejects.toThrow(
      'GitHub user lookup failed: 401',
    );
  });

  it('reports GitHub outages during user lookup as SERVICE_UNAVAILABLE', async () => {
    const client = makeClient();

    vi.stubGlobal('fetch', async () => {
      throw new Error('network down');
    });
    await expect(client.getUserByLogin('oauth-token', 'hubot')).rejects.toMatchObject({
      name: 'IntentMeansError',
      code: 'SERVICE_UNAVAILABLE',
      message: 'GitHub user lookup failed: network error',
    });

    stubFetch(() => jsonResponse({}, 429));
    await expect(client.getUserByLogin('oauth-token', 'hubot')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'GitHub user lookup failed: 429',
    });

    stubFetch(() => jsonResponse({}, 503));
    await expect(client.getUserByLogin('oauth-token', 'hubot')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'GitHub user lookup failed: 503',
    });

    stubFetch(() => new Response('{}', { status: 403, headers: { 'retry-after': '60' } }));
    await expect(client.getUserByLogin('oauth-token', 'hubot')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'GitHub user lookup failed: 403',
    });

    stubFetch(() => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
    await expect(client.getUserByLogin('oauth-token', 'hubot')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'GitHub user lookup failed: 403',
    });
  });

  it('keeps non-outage user lookup failures as plain errors', async () => {
    const client = makeClient();

    stubFetch(() => jsonResponse({}, 401));
    const err401 = await client.getUserByLogin('oauth-token', 'hubot').catch((e: unknown) => e);
    expect(err401).toBeInstanceOf(Error);
    expect((err401 as Error).name).toBe('Error');
    expect((err401 as Error).message).toBe('GitHub user lookup failed: 401');

    stubFetch(() => jsonResponse({}, 403));
    const err403 = await client.getUserByLogin('oauth-token', 'hubot').catch((e: unknown) => e);
    expect(err403).toBeInstanceOf(Error);
    expect((err403 as Error).name).toBe('Error');
    expect((err403 as Error).message).toBe('GitHub user lookup failed: 403');
  });

  it('maps repositories and derives admin/read access from them', async () => {
    const client = makeClient();
    stubFetch((url) => {
      if (url.includes('/repositories/42')) {
        return jsonResponse({
          id: 42,
          full_name: 'acme/widgets',
          default_branch: 'main',
          archived: false,
        });
      }
      if (url.includes('/repos/acme/widgets')) {
        return jsonResponse({ permissions: { admin: true } });
      }
      return jsonResponse({}, 404);
    });
    await expect(client.getRepo('oauth-token', 42)).resolves.toEqual({
      id: 42,
      full_name: 'acme/widgets',
      default_branch: 'main',
      archived: false,
    });
    await expect(client.userIsAdmin('oauth-token', 42)).resolves.toBe(true);
    await expect(client.userCanReadRepo('oauth-token', 42)).resolves.toBe(true);
  });

  it('reports non-admins, unreadable repos, and lookup failures', async () => {
    const client = makeClient();
    stubFetch((url) => {
      if (url.includes('/repositories/')) {
        return jsonResponse({
          id: 42,
          full_name: 'acme/widgets',
          default_branch: 'main',
          archived: true,
        });
      }
      return jsonResponse({ permissions: { admin: false } });
    });
    await expect(client.userIsAdmin('oauth-token', 42)).resolves.toBe(false);

    stubFetch((url) => {
      if (url.includes('/repositories/')) return jsonResponse({}, 403);
      return jsonResponse({ permissions: { admin: true } });
    });
    await expect(client.userIsAdmin('oauth-token', 42)).rejects.toThrow('403');
    await expect(client.userCanReadRepo('oauth-token', 42)).resolves.toBe(false);
    await expect(client.getRepo('oauth-token', 42)).rejects.toThrow('403');

    stubFetch((url) => {
      if (url.includes('/repositories/')) {
        return jsonResponse({
          id: 42,
          full_name: 'acme/widgets',
          default_branch: 'main',
          archived: false,
        });
      }
      return jsonResponse({}, 404);
    });
    await expect(client.userIsAdmin('oauth-token', 42)).resolves.toBe(false);
  });

  it('checks installation repository ownership through the installation token', async () => {
    const client = makeClient();
    stubFetch((url) =>
      url.includes('/installation/repositories')
        ? jsonResponse({ repositories: [{ id: 1 }, { id: 42 }] })
        : jsonResponse({}, 404),
    );
    await expect(client.installationOwnsRepo(5, 42)).resolves.toBe(true);
    await expect(client.installationOwnsRepo(5, 999)).resolves.toBe(false);

    stubFetch(() => jsonResponse({}, 500));
    await expect(client.installationOwnsRepo(5, 42)).resolves.toBe(false);
  });

  it('throws for installation-token failures', async () => {
    const client = makeClient();
    vi.stubGlobal('fetch', async () => jsonResponse({}, 401));
    await expect(client.installationOwnsRepo(5, 42)).rejects.toThrow('401');
  });
});

describe('LiveGithubClient installation-scoped lookups', () => {
  it('rejects the legacy repo-id-only tree/object lookups', async () => {
    const client = makeClient();
    stubFetch(() => jsonResponse({}));
    await expect(client.getCommitTreeOid(42, 'abc1234')).rejects.toThrow(
      'requires installation context',
    );
    await expect(client.getObject(42, 'HEAD')).rejects.toThrow('requires installation context');
  });

  it('resolves commit trees for a repository and rejects malformed SHAs', async () => {
    const client = makeClient();
    stubFetch((url) =>
      url.includes('/git/commits/abc1234')
        ? jsonResponse({ tree: { sha: 'tree42' } })
        : jsonResponse({}, 404),
    );
    await expect(client.getCommitTreeOidForRepo(5, 'acme/widgets', 'abc1234')).resolves.toBe(
      'tree42',
    );
    await expect(client.getCommitTreeOidForRepo(5, 'acme/widgets', 'not a sha!')).rejects.toThrow(
      'Malformed head_sha',
    );

    stubFetch(() => jsonResponse({}, 404));
    await expect(client.getCommitTreeOidForRepo(5, 'acme/widgets', 'abc1234')).rejects.toThrow(
      '404',
    );
  });

  it('queries GraphQL objects and maps errors/null results', async () => {
    const client = makeClient();
    stubFetch(() =>
      jsonResponse({ data: { repository: { object: { oid: 'o1', __typename: 'Commit' } } } }),
    );
    await expect(client.getObjectForRepo(5, 'acme/widgets', 'HEAD')).resolves.toEqual({
      oid: 'o1',
      typename: 'Commit',
    });

    stubFetch(() => jsonResponse({ data: { repository: { object: null } } }));
    await expect(client.getObjectForRepo(5, 'acme/widgets', 'HEAD')).resolves.toBeNull();

    stubFetch(() => jsonResponse({ errors: [{ message: 'nope' }] }));
    await expect(client.getObjectForRepo(5, 'acme/widgets', 'HEAD')).rejects.toThrow(
      'GraphQL returned errors',
    );

    stubFetch(() => jsonResponse({}, 502));
    await expect(client.getObjectForRepo(5, 'acme/widgets', 'HEAD')).rejects.toThrow('502');
  });

  it('lists pull request files across pages and surfaces failures', async () => {
    const client = makeClient();
    const pageOf = (count: number, offset: number) =>
      Array.from({ length: count }, (_, i) => ({
        filename: `src/f-${offset + i}.ts`,
        status: 'modified',
        sha: `s${offset + i}`,
      }));
    stubFetch((url) => {
      if (url.endsWith('page=1')) return jsonResponse(pageOf(100, 0));
      if (url.endsWith('page=2')) return jsonResponse(pageOf(2, 100));
      return jsonResponse({}, 404);
    });
    const files = await client.listPullRequestFiles(5, 'acme/widgets', 12);
    expect(files).toHaveLength(102);
    expect(files[101]).toEqual({ filename: 'src/f-101.ts', status: 'modified', sha: 's101' });

    stubFetch(() => jsonResponse({}, 500));
    await expect(client.listPullRequestFiles(5, 'acme/widgets', 12)).rejects.toThrow('500');
  });

  it('lists commit files, de-duplicating repeated pages', async () => {
    const client = makeClient();
    const batch = Array.from({ length: 100 }, (_, i) => ({
      filename: `src/c-${i}.ts`,
      status: 'added',
    }));
    stubFetch((url) => {
      if (url.endsWith('page=1')) return jsonResponse({ files: batch });
      // Page 2 repeats page 1: the client must stop instead of looping.
      return jsonResponse({ files: batch });
    });
    const files = await client.listCommitFiles(5, 'acme/widgets', 'abc1234');
    expect(files).toHaveLength(100);

    stubFetch(() => jsonResponse({}, 503));
    await expect(client.listCommitFiles(5, 'acme/widgets', 'abc1234')).rejects.toThrow('503');

    stubFetch(() => jsonResponse({}));
    await expect(client.listCommitFiles(5, 'acme/widgets', 'abc1234')).resolves.toEqual([]);
  });

  it('creates and updates check runs', async () => {
    const client = makeClient();
    const requests = stubFetch((url, init) => {
      if (url.endsWith('/check-runs') && init?.method === 'POST')
        return jsonResponse({ id: 77 }, 201);
      if (url.includes('/check-runs/77')) return jsonResponse({ id: 77 });
      return jsonResponse({}, 404);
    });
    const created = await client.upsertCheckRun(5, {
      owner: 'acme',
      repo: 'widgets',
      headSha: 'abc1234',
      conclusion: 'success',
      summary: 'all good',
    });
    expect(created).toBe(77);
    const createRequest = requests.find(
      (r) => r.url.endsWith('/check-runs') && r.method === 'POST',
    );
    expect(JSON.parse(createRequest?.body ?? '{}')).toMatchObject({
      name: 'IntentMeans / Scope Gate',
      head_sha: 'abc1234',
      conclusion: 'success',
    });

    const updated = await client.upsertCheckRun(5, {
      owner: 'acme',
      repo: 'widgets',
      headSha: 'abc1234',
      conclusion: 'failure',
      summary: 'broken',
      checkRunId: 77,
      checkName: 'Custom Check',
    });
    expect(updated).toBe(77);

    stubFetch(() => jsonResponse({}, 422));
    await expect(
      client.upsertCheckRun(5, {
        owner: 'acme',
        repo: 'widgets',
        headSha: 'abc1234',
        conclusion: 'success',
        summary: 'x',
      }),
    ).rejects.toThrow('create failed');
    await expect(
      client.upsertCheckRun(5, {
        owner: 'acme',
        repo: 'widgets',
        headSha: 'abc1234',
        conclusion: 'success',
        summary: 'x',
        checkRunId: 77,
      }),
    ).rejects.toThrow('update failed');
  });

  it('resolves refs and pull requests, mapping missing values', async () => {
    const client = makeClient();
    stubFetch((url) => {
      if (url.includes('/commits/')) return jsonResponse({ sha: 'deadbeef' });
      if (url.includes('/pulls/')) {
        return jsonResponse({
          number: 12,
          html_url: 'https://github.com/acme/widgets/pull/12',
          state: 'open',
          base: { ref: 'main' },
          head: { sha: 'abc1234', ref: 'feat/x' },
        });
      }
      return jsonResponse({}, 404);
    });
    await expect(client.resolveRef(5, 'acme/widgets', 'main')).resolves.toBe('deadbeef');
    await expect(client.getPullRequest(5, 'acme/widgets', 12)).resolves.toEqual({
      number: 12,
      head_sha: 'abc1234',
      head_branch: 'feat/x',
      base_branch: 'main',
      state: 'open',
      updated_at: null,
      html_url: 'https://github.com/acme/widgets/pull/12',
    });

    stubFetch(() => jsonResponse({}, 404));
    await expect(client.resolveRef(5, 'acme/widgets', 'missing')).resolves.toBeNull();
    await expect(client.getPullRequest(5, 'acme/widgets', 12)).rejects.toThrow('404');

    stubFetch(() => jsonResponse({ sha: 42 }));
    await expect(client.resolveRef(5, 'acme/widgets', 'main')).resolves.toBeNull();
  });

  it('posts issue comments and maps commit parents', async () => {
    const client = makeClient();
    const requests = stubFetch((url) => {
      if (url.includes('/issues/12/comments')) return jsonResponse({ id: 1 }, 201);
      if (url.includes('/commits/abc1234'))
        return jsonResponse({ parents: [{ sha: 'p1' }, { sha: 'p2' }] });
      return jsonResponse({}, 404);
    });
    await expect(
      client.createIssueComment(5, 'acme/widgets', 12, 'hello'),
    ).resolves.toBeUndefined();
    const commentRequest = requests.find((r) => r.url.includes('/issues/12/comments'));
    expect(JSON.parse(commentRequest?.body ?? '{}')).toEqual({ body: 'hello' });
    await expect(client.getCommitParents(5, 'acme/widgets', 'abc1234')).resolves.toEqual([
      'p1',
      'p2',
    ]);

    stubFetch(() => jsonResponse({}, 500));
    await expect(client.createIssueComment(5, 'acme/widgets', 12, 'hello')).rejects.toThrow('500');
    await expect(client.getCommitParents(5, 'acme/widgets', 'abc1234')).rejects.toThrow('500');

    stubFetch(() => jsonResponse({}));
    await expect(client.getCommitParents(5, 'acme/widgets', 'abc1234')).resolves.toEqual([]);
  });

  it('finds merged pulls only by exact merge_commit_sha', async () => {
    const client = makeClient();
    const merged = (sha: string) => [{ merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: sha }];
    stubFetch((url) =>
      url.endsWith('/commits/abc1234/pulls')
        ? jsonResponse(merged('abc1234'))
        : jsonResponse({}, 404),
    );
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(true);

    const requests = stubFetch((url) => {
      if (url.endsWith('/commits/abc1234/pulls')) return jsonResponse([]);
      if (url.endsWith('/commits/abc1234')) return jsonResponse({ parents: [{ sha: 'parent1' }] });
      if (url.endsWith('/commits/parent1/pulls')) return jsonResponse(merged('parent1'));
      return jsonResponse({}, 404);
    });
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(false);
    expect(requests.some((r) => r.url.includes('parent1'))).toBe(false);

    // A PR that contains the commit but merged as another SHA, or is not merged, is no match.
    stubFetch(() =>
      jsonResponse([...merged('other'), { merged_at: null, merge_commit_sha: 'abc1234' }]),
    );
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(false);

    stubFetch(() => jsonResponse({}, 500));
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).rejects.toThrow('500');
  });
});

describe('LiveGithubClient branch protection', () => {
  function protectionStub(classic: () => Response): RecordedRequest[] {
    return stubFetch((url) => {
      if (url.includes('/branches/') && url.includes('/protection')) return classic();
      if (url.includes('/rules/branches/')) return jsonResponse({}, 404);
      if (url.includes('/rulesets')) return jsonResponse({}, 404);
      return jsonResponse({}, 404);
    });
  }

  it('reports classic protection that blocks direct pushes', async () => {
    const client = makeClient();
    protectionStub(() =>
      jsonResponse({
        required_pull_request_reviews: { required_approving_review_count: 1 },
        required_status_checks: {
          strict: true,
          checks: [{ context: 'IntentMeans / Scope Gate', app_id: 99 }],
        },
        enforce_admins: { enabled: true },
        allow_force_pushes: { enabled: false },
        allow_deletions: { enabled: false },
      }),
    );
    const protection = await client.inspectDefaultBranchProtection(5, 'acme/widgets', 'main');
    expect(protection.status).toBe('protected');
    expect(protection.sources).toContain('classic');
    await expect(client.auditBranchProtection(5, 'acme/widgets', 'main', 99)).resolves.toEqual({
      ok: true,
      reasons: [],
      unknown: false,
    });
  });

  it('reports unprotected branches when protection APIs 404', async () => {
    const client = makeClient();
    protectionStub(() => jsonResponse({}, 404));
    const protection = await client.inspectDefaultBranchProtection(5, 'acme/widgets', 'main');
    expect(protection.status).toBe('unprotected');
    const audit = await client.auditBranchProtection(5, 'acme/widgets', 'main', 99);
    expect(audit.ok).toBe(false);
    expect(audit.reasons).toContain('branch protection missing');
  });

  it('flags an unpinned required check and unavailable APIs', async () => {
    const client = makeClient();
    protectionStub(() =>
      jsonResponse({
        required_pull_request_reviews: { required_approving_review_count: 1 },
        required_status_checks: { strict: false, checks: [{ context: 'Other Check', app_id: 1 }] },
        enforce_admins: { enabled: false },
        allow_force_pushes: { enabled: true },
        allow_deletions: { enabled: true },
      }),
    );
    const audit = await client.auditBranchProtection(5, 'acme/widgets', 'main', 99);
    expect(audit.ok).toBe(false);
    expect(audit.reasons).toContain(
      'required check IntentMeans / Scope Gate is not pinned to this app_id',
    );
    expect(audit.reasons).toContain('force pushes must be blocked');
    expect(audit.reasons).toContain('branch deletions must be blocked');

    protectionStub(() => jsonResponse({}, 502));
    const unavailable = await client.inspectDefaultBranchProtection(5, 'acme/widgets', 'main');
    expect(unavailable.status).toBe('unknown');
    const unavailableAudit = await client.auditBranchProtection(5, 'acme/widgets', 'main', 99);
    expect(unavailableAudit.unknown).toBe(true);
  });
});
