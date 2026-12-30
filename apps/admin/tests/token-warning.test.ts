import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueProjectToken } from '../src/api.js';

const TOKEN = 'tok_secret_once_123';
const PROJECT_ID = 'prj_demo';
const PRINCIPAL_ID = 'own_1';

function tokenResponse(warning: unknown): string {
  return JSON.stringify({
    token: TOKEN,
    token_record: { id: 'tok_1' },
    warning,
  });
}

describe('issueProjectToken warning normalization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['missing warning', JSON.stringify({ token: TOKEN, token_record: { id: 'tok_1' } })],
    ['blank warning', tokenResponse('   ')],
    ['object warning', tokenResponse({ note: 'server-note' })],
    ['numeric warning', tokenResponse(7)],
  ])('returns the token with a safe fallback for %s', async (_name, body) => {
    const fetchMock = vi.fn(async () => new Response(body, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await issueProjectToken(PROJECT_ID, PRINCIPAL_ID);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit];
    expect(String(url)).toBe(`/api/ui/admin/projects/${PROJECT_ID}/tokens`);
    expect((init.method ?? 'GET').toUpperCase()).toBe('POST');

    expect(result.token).toBe(TOKEN);
    expect(typeof result.warning).toBe('string');
    expect(result.warning.trim().length).toBeGreaterThan(0);
    expect(result.warning.toLowerCase()).toContain('shown once');
    expect(result.warning.toLowerCase()).toContain('save');
    expect(result.warning.toLowerCase()).toContain('secure');
    expect(result.warning).not.toContain(TOKEN);
  });

  it('preserves the exact token and a valid warning', async () => {
    const warning = 'This token is shown only once. Copy it now.';
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: TOKEN,
            token_record: { id: 'tok_1', project_id: PROJECT_ID },
            warning,
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await issueProjectToken(PROJECT_ID, PRINCIPAL_ID);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit];
    expect((init.method ?? 'GET').toUpperCase()).toBe('POST');
    expect(result.token).toBe(TOKEN);
    expect(result.warning).toBe(warning);
  });
});
