import { createDb } from '@intentmeans/db';
import { createRuntime, handleMcp, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('MCP notifications', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('returns 202 with an empty body for notifications/* without an id', async () => {
    for (const method of [
      'notifications/initialized',
      'notifications/cancelled',
      'notifications/something_unknown',
    ]) {
      const res = await handleMcp(
        runtime,
        { jsonrpc: '2.0', method, params: {} },
        new Headers({ 'mcp-session-id': 'session-123' }),
      );
      expect(res.status).toBe(202);
      expect(res.body).toBe('');
      expect(res.headers?.['mcp-session-id']).toBe('session-123');
    }
  });

  it('mints an mcp-session-id for a notification when none was sent', async () => {
    const res = await handleMcp(
      runtime,
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      new Headers(),
    );
    expect(res.status).toBe(202);
    expect(res.body).toBe('');
    expect(res.headers?.['mcp-session-id']).toBeTruthy();
  });

  it('still answers ping with an id as a 200 empty result', async () => {
    const res = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      new Headers({ 'mcp-session-id': 'session-123' }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
    expect(res.headers?.['mcp-session-id']).toBe('session-123');
  });

  it('still answers an unknown method with an id as -32601', async () => {
    const res = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 9, method: 'no/such/method' },
      new Headers({ 'mcp-session-id': 'session-123' }),
    );
    expect(res.status).toBe(200);
    const body = res.body as { jsonrpc: string; id: number; error: { code: number } };
    expect(body.id).toBe(9);
    expect(body.error.code).toBe(-32601);
  });

  it('keeps tools/call without an id on the existing path, not the 202 path', async () => {
    const tokens = await seedDevConsole(runtime);
    const res = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'intentmeans_list_agent_personas', arguments: {} },
      },
      new Headers({ authorization: `Bearer ${tokens.owner}` }),
    );
    expect(res.status).toBe(200);
    expect(res.status).not.toBe(202);
    const body = res.body as {
      id: number | null;
      result: { structuredContent: { personas: unknown[] } };
    };
    expect(body.id).toBeNull();
    expect(Array.isArray(body.result.structuredContent.personas)).toBe(true);
  });
});
