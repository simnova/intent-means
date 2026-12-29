import { GET } from '@intentmeans/api/routes/auth-github-callback';
import { encodeOauthCookie, type Runtime } from '@intentmeans/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRuntime: vi.fn(),
  createUiSession: vi.fn(),
}));

vi.mock('../src/lib/runtime', () => ({
  getRuntime: mocks.getRuntime,
}));

vi.mock('@intentmeans/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@intentmeans/engine')>();
  return { ...actual, createUiSession: mocks.createUiSession };
});

const STATE = 'oauth_state_test';
const REDIRECT = '/after-login?x=1';
const CODE = 'secret-code-value';
const CLIENT_SECRET = 'client-secret-value';
const ACCESS_TOKEN = 'access-token-value';

type ConsoleErrorSpy = { mock: { calls: unknown[][] } };
let consoleErrorSpy: ConsoleErrorSpy;

beforeEach(() => {
  vi.stubEnv('GITHUB_CLIENT_ID', 'client-id');
  vi.stubEnv('GITHUB_CLIENT_SECRET', CLIENT_SECRET);
  mocks.getRuntime.mockReset();
  mocks.createUiSession.mockReset();
  consoleErrorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation(() => undefined) as unknown as ConsoleErrorSpy;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function callbackRequest(search: string, cookieState = STATE): Request {
  return new Request(`http://localhost:3000/api/auth/github/callback?${search}`, {
    headers: {
      cookie: `im_oauth=${encodeURIComponent(encodeOauthCookie(cookieState, REDIRECT))}`,
    },
  });
}

function setCookieValues(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.();
  if (values && values.length > 0) {
    return values;
  }
  const combined = response.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function expectClearsOauth(response: Response): void {
  expect(
    setCookieValues(response).some(
      (cookie) => cookie.startsWith('im_oauth=') && cookie.includes('Max-Age=0'),
    ),
  ).toBe(true);
}

function expectNoSession(response: Response): void {
  expect(setCookieValues(response).join('\n')).not.toContain('im_session=');
}

function loggedText(): string {
  return consoleErrorSpy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
}

function expectNoSecrets(text: string): void {
  for (const value of [text, loggedText()]) {
    expect(value).not.toContain(CODE);
    expect(value).not.toContain(CLIENT_SECRET);
    expect(value).not.toContain(ACCESS_TOKEN);
  }
}

function expectNoSecretsInLogs(): void {
  expectNoSecrets('');
}

function stubFetch(impl: () => Promise<Response>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function stubTokenSuccess() {
  return stubFetch(async () => Response.json({ access_token: ACCESS_TOKEN }));
}

function stubRuntime(
  lookup: (token: string) => Promise<{ id: number; login: string }> = async () => ({
    id: 7,
    login: 'octocat',
  }),
) {
  const getAuthenticatedUser = vi.fn(lookup);
  const db = { name: 'fake-db' };
  mocks.getRuntime.mockResolvedValue({
    db,
    github: { getAuthenticatedUser },
  } as unknown as Runtime);
  return { db, getAuthenticatedUser };
}

describe('GitHub OAuth callback error handling', () => {
  it('redirects to the stored redirect when the user cancels access_denied', async () => {
    const fetchMock = stubFetch(async () => {
      throw new Error('fetch must not be called');
    });
    const response = await GET(callbackRequest(`error=access_denied&state=${STATE}`));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(REDIRECT);
    expectClearsOauth(response);
    expectNoSession(response);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.getRuntime).not.toHaveBeenCalled();
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('keeps invalid state at 401 even when error=access_denied is present', async () => {
    const fetchMock = stubFetch(async () => {
      throw new Error('fetch must not be called');
    });
    const response = await GET(callbackRequest('error=access_denied&state=oauth_forged'));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'UNAUTHORIZED' });
    expect(response.headers.get('location')).toBeNull();
    expectClearsOauth(response);
    expectNoSession(response);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('returns 502 when the token endpoint fetch fails', async () => {
    stubFetch(async () => {
      throw new Error(`network failed code=${CODE} secret=${CLIENT_SECRET}`);
    });
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(JSON.parse(text) as { error: string; message: string }).toMatchObject({
      error: 'UNAVAILABLE',
    });
    expectNoSecrets(text);
    expectClearsOauth(response);
    expectNoSession(response);
    expect(mocks.getRuntime).not.toHaveBeenCalled();
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('returns 502 for a non-2xx token response', async () => {
    stubFetch(async () => new Response(`upstream ${CLIENT_SECRET}`, { status: 502 }));
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(JSON.parse(text) as { error: string; message: string }).toMatchObject({
      error: 'UNAVAILABLE',
    });
    expect(text).not.toContain('upstream');
    expectNoSecrets(text);
    expectClearsOauth(response);
    expectNoSession(response);
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('returns 502 for a non-JSON token response body', async () => {
    stubFetch(
      async () =>
        new Response('not json', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(JSON.parse(text) as { error: string; message: string }).toMatchObject({
      error: 'UNAVAILABLE',
    });
    expectNoSecrets(text);
    expectClearsOauth(response);
    expectNoSession(response);
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('keeps a 2xx JSON token response without access_token at 401', async () => {
    stubFetch(async () => Response.json({ error: 'bad_verification_code' }));
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'UNAUTHORIZED' });
    expectClearsOauth(response);
    expectNoSession(response);
    expect(mocks.getRuntime).not.toHaveBeenCalled();
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('returns 502 when the GitHub user lookup fails', async () => {
    stubTokenSuccess();
    stubRuntime(async () => {
      throw new Error(`user lookup failed for ${ACCESS_TOKEN}`);
    });
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(502);
    const text = await response.text();
    expect(JSON.parse(text) as { error: string; message: string }).toMatchObject({
      error: 'UNAVAILABLE',
    });
    expectNoSecrets(text);
    expectClearsOauth(response);
    expectNoSession(response);
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('returns 503 when the runtime cannot be created', async () => {
    stubTokenSuccess();
    mocks.getRuntime.mockRejectedValue(
      new Error(`runtime failed ${ACCESS_TOKEN} ${CODE} ${CLIENT_SECRET}`),
    );
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text) as { error: string; message: string }).toMatchObject({
      error: 'UNAVAILABLE',
    });
    expectNoSecrets(text);
    expectClearsOauth(response);
    expectNoSession(response);
    expect(mocks.createUiSession).not.toHaveBeenCalled();
  });

  it('returns 503 when session creation fails', async () => {
    stubTokenSuccess();
    const { db, getAuthenticatedUser } = stubRuntime();
    mocks.createUiSession.mockRejectedValue(
      new Error(`session failed ${ACCESS_TOKEN} ${CODE} ${CLIENT_SECRET}`),
    );
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text) as { error: string; message: string }).toMatchObject({
      error: 'UNAVAILABLE',
    });
    expectNoSecrets(text);
    expectClearsOauth(response);
    expectNoSession(response);
    expect(getAuthenticatedUser).toHaveBeenCalledWith(ACCESS_TOKEN);
    expect(mocks.createUiSession).toHaveBeenCalledWith(db, {
      githubUserId: 7,
      login: 'octocat',
      oauthToken: ACCESS_TOKEN,
    });
  });

  it('keeps missing code without an error at 422', async () => {
    const fetchMock = stubFetch(async () => {
      throw new Error('fetch must not be called');
    });
    const response = await GET(callbackRequest(`state=${STATE}`));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: 'VALIDATION_ERROR' });
    expectClearsOauth(response);
    expectNoSession(response);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates a session and redirects on success', async () => {
    const fetchMock = stubTokenSuccess();
    const { db, getAuthenticatedUser } = stubRuntime();
    mocks.createUiSession.mockResolvedValue({
      sessionId: 'test-session-id',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const response = await GET(callbackRequest(`code=${CODE}&state=${STATE}`));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(REDIRECT);
    const cookies = setCookieValues(response).join('\n');
    expect(cookies).toContain('im_session=test-session-id');
    expectClearsOauth(response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAuthenticatedUser).toHaveBeenCalledWith(ACCESS_TOKEN);
    expect(mocks.createUiSession).toHaveBeenCalledWith(db, {
      githubUserId: 7,
      login: 'octocat',
      oauthToken: ACCESS_TOKEN,
    });
    expect(await response.text()).toBe('');
    expectNoSecretsInLogs();
  });
});
