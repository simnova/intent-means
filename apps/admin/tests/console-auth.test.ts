import { afterEach, describe, expect, it, vi } from 'vitest';
import { callTool, fetchConsole } from '../src/api.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('admin console request auth', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the current persona token for each console request in sequence', async () => {
    const engineerToken = 'persona-token-engineer-synthetic';
    const closerToken = 'persona-token-closer-synthetic';
    const ownerToken = 'persona-token-owner-synthetic';

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/get_console_state')) {
        return jsonResponse({ ok: true, route: 'console_state' });
      }
      if (url.endsWith('/v1/get_decision_pack')) {
        return jsonResponse({ ok: true, route: 'get_decision_pack' });
      }
      return jsonResponse({ message: `unexpected ${url}` }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const consoleState = await fetchConsole(engineerToken);
    expect(consoleState).toEqual({ ok: true, route: 'console_state' });

    const nestedPayload = {
      decision_id: 'decision-1',
      filters: { status: ['open'], include: { receipts: true } },
    };
    const toolResult = await callTool(closerToken, 'get_decision_pack', nestedPayload);
    expect(toolResult).toEqual({ ok: true, route: 'get_decision_pack' });

    // A 401 must reject and must not replay an earlier credential.
    fetchMock.mockImplementationOnce(async () => jsonResponse({ message: 'Unauthorized' }, 401));
    await expect(fetchConsole(ownerToken)).rejects.toThrow('Unauthorized');

    // The next call uses its own token (not the failed/replayed one).
    const afterFailure = await callTool(engineerToken, 'get_decision_pack', {
      decision_id: 'decision-2',
      scope: { nested: { value: 1 } },
    });
    expect(afterFailure).toEqual({ ok: true, route: 'get_decision_pack' });

    expect(fetchMock).toHaveBeenCalledTimes(4);

    const [consoleUrl, consoleInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(consoleUrl).toBe('/v1/get_console_state');
    expect(consoleInit.method).toBe('POST');
    expect(consoleInit.body).toBe('{}');
    expect(new Headers(consoleInit.headers).get('content-type')).toBe('application/json');
    expect(new Headers(consoleInit.headers).get('authorization')).toBe(`Bearer ${engineerToken}`);

    const [toolUrl, toolInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(toolUrl).toBe('/v1/get_decision_pack');
    expect(toolInit.method).toBe('POST');
    expect(toolInit.body).toBe(JSON.stringify(nestedPayload));
    expect(new Headers(toolInit.headers).get('content-type')).toBe('application/json');
    expect(new Headers(toolInit.headers).get('authorization')).toBe(`Bearer ${closerToken}`);

    const [unauthorizedUrl, unauthorizedInit] = fetchMock.mock.calls[2] as unknown as [
      string,
      RequestInit,
    ];
    expect(unauthorizedUrl).toBe('/v1/get_console_state');
    expect(unauthorizedInit.method).toBe('POST');
    expect(unauthorizedInit.body).toBe('{}');
    expect(new Headers(unauthorizedInit.headers).get('content-type')).toBe('application/json');
    expect(new Headers(unauthorizedInit.headers).get('authorization')).toBe(`Bearer ${ownerToken}`);

    const [afterFailureUrl, afterFailureInit] = fetchMock.mock.calls[3] as unknown as [
      string,
      RequestInit,
    ];
    expect(afterFailureUrl).toBe('/v1/get_decision_pack');
    expect(afterFailureInit.method).toBe('POST');
    expect(afterFailureInit.body).toBe(
      JSON.stringify({ decision_id: 'decision-2', scope: { nested: { value: 1 } } }),
    );
    expect(new Headers(afterFailureInit.headers).get('content-type')).toBe('application/json');
    expect(new Headers(afterFailureInit.headers).get('authorization')).toBe(
      `Bearer ${engineerToken}`,
    );

    // Ensure no earlier credential was replayed on later requests.
    const authHeaders = fetchMock.mock.calls.map((call) => {
      const [, init] = call as unknown as [string, RequestInit];
      return new Headers(init.headers).get('authorization');
    });
    expect(authHeaders).toEqual([
      `Bearer ${engineerToken}`,
      `Bearer ${closerToken}`,
      `Bearer ${ownerToken}`,
      `Bearer ${engineerToken}`,
    ]);
  });
});
