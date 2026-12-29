import { generateKeyPairSync } from 'node:crypto';
import { LiveGithubClient } from '@intentmeans/github';
import { IntentMeansError } from '@intentmeans/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SECRET_TOKEN = 'secret-installation-token';
const SECRET_BODY = 'secret-response-body';

function makeClient(): LiveGithubClient {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  return new LiveGithubClient('99', pem);
}

function stubFetch(status: number, body: unknown = { message: SECRET_BODY }): void {
  vi.stubGlobal('fetch', async (u: string | URL | Request) => {
    const url = String(u instanceof Request ? u.url : u);
    const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
    if (url.includes('/access_tokens')) return j({ token: SECRET_TOKEN });
    return j(body, status);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LiveGithubClient.resolveRef outage handling', () => {
  it('returns the sha on 200', async () => {
    const client = makeClient();
    stubFetch(200, { sha: 'deadbeefcafe' });
    await expect(client.resolveRef(5, 'acme/widgets', 'main')).resolves.toBe('deadbeefcafe');
  });

  it.each([404, 422])('resolves to null on %s', async (status) => {
    const client = makeClient();
    stubFetch(status);
    await expect(client.resolveRef(5, 'acme/widgets', 'missing')).resolves.toBeNull();
  });

  it.each([401, 403, 429, 500, 503])(
    'rejects with SERVICE_UNAVAILABLE on %s without leaking token or body',
    async (status) => {
      const client = makeClient();
      stubFetch(status);
      let caught: unknown;
      try {
        await client.resolveRef(5, 'acme/widgets', 'main');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(IntentMeansError);
      expect((caught as IntentMeansError).code).toBe('SERVICE_UNAVAILABLE');
      expect((caught as Error).message).toContain(String(status));
      expect((caught as Error).message).not.toContain(SECRET_TOKEN);
      expect((caught as Error).message).not.toContain(SECRET_BODY);
    },
  );
});
