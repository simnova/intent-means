import { generateKeyPairSync } from 'node:crypto';
import { type GithubClient, LiveGithubClient, UnconfiguredGithubClient } from '@intentmeans/github';
import { IntentMeansError } from '@intentmeans/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';

const TOKEN = 'oauth-secret-token-value';
const BODY_SECRET = 'response-body-secret-value';

const repoBody = {
  id: 42,
  full_name: 'acme/widgets',
  default_branch: 'main',
  archived: false,
};

type HttpCase = { label: string; status: number; headers?: Record<string, string> };

const outageCases: HttpCase[] = [
  { label: '429', status: 429 },
  { label: '500', status: 500 },
  { label: '502', status: 502 },
  { label: '503', status: 503 },
  { label: '403 rate-limited via retry-after', status: 403, headers: { 'retry-after': '60' } },
  {
    label: '403 rate-limited via x-ratelimit-remaining: 0',
    status: 403,
    headers: { 'x-ratelimit-remaining': '0' },
  },
];

const permissionCases: HttpCase[] = [
  { label: '401', status: 401 },
  { label: '404', status: 404 },
  { label: 'ordinary 403', status: 403 },
  {
    label: '403 with remaining quota',
    status: 403,
    headers: { 'x-ratelimit-remaining': '12' },
  },
];

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function secretResponse(httpCase: HttpCase): Response {
  return jsonResponse({ message: BODY_SECRET }, httpCase.status, httpCase.headers);
}

function stubFetch(handler: (url: string) => Response): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    return handler(url);
  });
}

function stubRepoOkThen(handler: (url: string) => Response): void {
  stubFetch((url) => {
    if (url.includes('/repositories/')) {
      return jsonResponse(repoBody);
    }
    return handler(url);
  });
}

let livePem: string | undefined;

function makeLiveClient(): GithubClient {
  if (!livePem) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    livePem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  }
  return new LiveGithubClient('99', livePem);
}

const factories: Array<{ name: string; make: () => GithubClient }> = [
  { name: 'LiveGithubClient', make: makeLiveClient },
  { name: 'UnconfiguredGithubClient', make: () => new UnconfiguredGithubClient() },
];

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected promise to reject');
}

function expectServiceUnavailable(error: unknown, status?: number): void {
  expect(error).toBeInstanceOf(IntentMeansError);
  const intentError = error as IntentMeansError;
  expect(intentError.code).toBe('SERVICE_UNAVAILABLE');
  expect(intentError.status).toBe(503);
  if (status !== undefined) {
    expect(intentError.message).toContain(String(status));
  }
  expect(intentError.message).not.toContain(TOKEN);
  expect(intentError.message).not.toContain(BODY_SECRET);
}

function expectNoSecrets(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  expect(message).not.toContain(TOKEN);
  expect(message).not.toContain(BODY_SECRET);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

for (const { name, make } of factories) {
  describe(`${name} repo permission outages`, () => {
    it.each(outageCases)(
      'userCanReadRepo rejects SERVICE_UNAVAILABLE on $label',
      async (httpCase) => {
        const client = make();
        stubFetch(() => secretResponse(httpCase));
        expectServiceUnavailable(
          await captureError(client.userCanReadRepo(TOKEN, 42)),
          httpCase.status,
        );
      },
    );

    it.each(outageCases)(
      'userIsAdmin rejects SERVICE_UNAVAILABLE on $label from the repo lookup',
      async (httpCase) => {
        const client = make();
        stubFetch(() => secretResponse(httpCase));
        expectServiceUnavailable(
          await captureError(client.userIsAdmin(TOKEN, 42)),
          httpCase.status,
        );
      },
    );

    it.each(outageCases)(
      'userIsAdmin rejects SERVICE_UNAVAILABLE on $label from the permissions lookup',
      async (httpCase) => {
        const client = make();
        stubRepoOkThen(() => secretResponse(httpCase));
        expectServiceUnavailable(
          await captureError(client.userIsAdmin(TOKEN, 42)),
          httpCase.status,
        );
      },
    );

    it.each(permissionCases)('userCanReadRepo returns false on $label', async (httpCase) => {
      const client = make();
      stubFetch(() => secretResponse(httpCase));
      await expect(client.userCanReadRepo(TOKEN, 42)).resolves.toBe(false);
    });

    it.each(permissionCases)(
      'userIsAdmin returns false when the permissions lookup gets $label',
      async (httpCase) => {
        const client = make();
        stubRepoOkThen(() => secretResponse(httpCase));
        await expect(client.userIsAdmin(TOKEN, 42)).resolves.toBe(false);
      },
    );

    it.each(permissionCases)(
      'userIsAdmin still surfaces $label from the repo lookup with the status code',
      async (httpCase) => {
        const client = make();
        stubFetch(() => secretResponse(httpCase));
        const error = await captureError(client.userIsAdmin(TOKEN, 42));
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(String(httpCase.status));
        expect(error instanceof IntentMeansError && error.code === 'SERVICE_UNAVAILABLE').toBe(
          false,
        );
        expectNoSecrets(error);
      },
    );

    it.each([...outageCases, ...permissionCases])(
      'getRepo errors still contain the status code for $label',
      async (httpCase) => {
        const client = make();
        stubFetch(() => secretResponse(httpCase));
        const error = await captureError(client.getRepo(TOKEN, 42));
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(String(httpCase.status));
        expectNoSecrets(error);
      },
    );

    it('userCanReadRepo rejects SERVICE_UNAVAILABLE when fetch rejects', async () => {
      const client = make();
      stubFetch(() => {
        throw new Error(`network failed with ${TOKEN} and ${BODY_SECRET}`);
      });
      expectServiceUnavailable(await captureError(client.userCanReadRepo(TOKEN, 42)));
    });

    it('userIsAdmin rejects SERVICE_UNAVAILABLE when the repo lookup fetch rejects', async () => {
      const client = make();
      stubFetch(() => {
        throw new Error(`network failed with ${TOKEN} and ${BODY_SECRET}`);
      });
      expectServiceUnavailable(await captureError(client.userIsAdmin(TOKEN, 42)));
    });

    it('userIsAdmin rejects SERVICE_UNAVAILABLE when the permissions fetch rejects', async () => {
      const client = make();
      stubRepoOkThen(() => {
        throw new Error(`network failed with ${TOKEN} and ${BODY_SECRET}`);
      });
      expectServiceUnavailable(await captureError(client.userIsAdmin(TOKEN, 42)));
    });

    it('getRepo rejects SERVICE_UNAVAILABLE when fetch rejects', async () => {
      const client = make();
      stubFetch(() => {
        throw new Error(`network failed with ${TOKEN} and ${BODY_SECRET}`);
      });
      expectServiceUnavailable(await captureError(client.getRepo(TOKEN, 42)));
    });

    it('still reports read access and admin permission from successful lookups', async () => {
      const client = make();
      stubRepoOkThen(() => jsonResponse({ permissions: { admin: true } }));
      await expect(client.userCanReadRepo(TOKEN, 42)).resolves.toBe(true);
      await expect(client.userIsAdmin(TOKEN, 42)).resolves.toBe(true);
    });

    it('still reports non-admins when permissions.admin is not true', async () => {
      const client = make();
      stubRepoOkThen(() => jsonResponse({ permissions: { admin: false } }));
      await expect(client.userIsAdmin(TOKEN, 42)).resolves.toBe(false);

      stubRepoOkThen(() => jsonResponse({}));
      await expect(client.userIsAdmin(TOKEN, 42)).resolves.toBe(false);
    });
  });
}
