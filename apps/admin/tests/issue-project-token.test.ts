import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueProjectToken } from '../src/api.js';

const UNUSABLE =
  'Token issuance returned an unusable response. Check token inventory before issuing again.';

function mockFetch(response: Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function expectOnePost(fetchMock: ReturnType<typeof vi.fn>, projectId: string): void {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe(`/api/ui/admin/projects/${encodeURIComponent(projectId)}/tokens`);
  expect(init.method).toBe('POST');
  expect(init.credentials).toBe('same-origin');
  expect(init.body).toBe(JSON.stringify({ principal_id: 'principal-1' }));
}

async function expectUnusable(
  promise: Promise<unknown>,
  fetchMock: ReturnType<typeof vi.fn>,
  projectId = 'p1',
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ message: UNUSABLE });
  expectOnePost(fetchMock, projectId);
}

describe('issueProjectToken', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns a valid token response verbatim', async () => {
    const body = {
      token: 'tok_live_abc123',
      token_record: { id: 'tok-1', status: 'active' },
      warning: 'Store this token now.',
    };
    const fetchMock = mockFetch(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const result = await issueProjectToken('project 1', 'principal-1');

    expect(result).toEqual(body);
    expect(result.token).toBe('tok_live_abc123');
    expectOnePost(fetchMock, 'project 1');
  });

  it('rejects a 2xx empty body', async () => {
    const fetchMock = mockFetch(new Response('', { status: 200 }));
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('rejects a 2xx HTML body', async () => {
    const fetchMock = mockFetch(
      new Response('<!doctype html><html><body>ok</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('rejects malformed JSON', async () => {
    const fetchMock = mockFetch(
      new Response('{not json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('rejects a JSON null body', async () => {
    const fetchMock = mockFetch(
      new Response('null', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('rejects a response missing the token field', async () => {
    const fetchMock = mockFetch(
      new Response(JSON.stringify({ token_record: { id: 'tok-1' }, warning: 'x' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('rejects a non-string token', async () => {
    const fetchMock = mockFetch(
      new Response(JSON.stringify({ token: 123, token_record: {}, warning: '' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('rejects a whitespace-only token', async () => {
    const fetchMock = mockFetch(
      new Response(JSON.stringify({ token: '   \n\t  ', token_record: {}, warning: '' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('rejects an empty-string token', async () => {
    const fetchMock = mockFetch(
      new Response(JSON.stringify({ token: '', token_record: {}, warning: '' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expectUnusable(issueProjectToken('p1', 'principal-1'), fetchMock);
  });

  it('preserves existing HTTP error handling', async () => {
    const fetchMock = mockFetch(
      new Response(JSON.stringify({ message: 'Forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(issueProjectToken('p1', 'principal-1')).rejects.toMatchObject({
      message: 'Forbidden',
    });
    expectOnePost(fetchMock, 'p1');
  });

  it('does not echo response content on unusable 2xx responses', async () => {
    const secret = 'SUPER_SECRET_TOKEN_VALUE';
    const fetchMock = mockFetch(
      new Response(`{"token":"   ","leak":"${secret}"}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    let message = '';
    try {
      await issueProjectToken('p1', 'principal-1');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toBe(UNUSABLE);
    expect(message).not.toContain(secret);
    expect(message).not.toContain('leak');
    expectOnePost(fetchMock, 'p1');
  });
});
