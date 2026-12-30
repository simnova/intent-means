import { POST } from '@intentmeans/api/routes/mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('MCP notifications over HTTP', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('INTENTMEANS_ALLOW_DEV_WEBHOOK_SECRET', '1');
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function post(body: Record<string, unknown>, sessionId = 'session-123'): Promise<Response> {
    return POST(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify(body),
      }),
    );
  }

  it('returns 202 with an empty body for notifications/* without an id', async () => {
    for (const method of [
      'notifications/initialized',
      'notifications/cancelled',
      'notifications/something_unknown',
    ]) {
      const res = await post({ jsonrpc: '2.0', method, params: {} });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe('');
      expect(res.headers.get('mcp-session-id')).toBe('session-123');
    }
  });

  it('still answers ping with an id as a 200 JSON-RPC result', async () => {
    const res = await post({ jsonrpc: '2.0', id: 7, method: 'ping' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
    expect(res.headers.get('mcp-session-id')).toBe('session-123');
  });
});
