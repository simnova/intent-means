import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleMcp,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

type PrincipalRow = {
  agent_id: string | null;
  display_name: string | null;
  harness: string | null;
  model: string | null;
  personality: string | null;
};

type RpcBody = {
  error?: { code: number; message: string; data?: { code?: string } };
  result?: { structuredContent?: Record<string, unknown> };
};

describe('MCP clientInfo persona handling', () => {
  let runtime: Runtime;
  let tokens: Awaited<ReturnType<typeof seedDevConsole>>;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    tokens = await seedDevConsole(runtime);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function principal(id: string): Promise<PrincipalRow> {
    const rows = await runtime.db.query(
      `SELECT agent_id, display_name, harness, model, personality FROM principals WHERE id = $1`,
      [id],
    );
    return rows[0] as PrincipalRow;
  }

  async function clearPersona(id: string): Promise<void> {
    await runtime.db.query(
      `UPDATE principals
       SET agent_id = NULL, display_name = NULL, harness = NULL, model = NULL,
           personality = NULL, capabilities = '[]'::jsonb
       WHERE id = $1`,
      [id],
    );
  }

  async function initialize(token: string, params: Record<string, unknown>): Promise<string> {
    const init = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params },
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(init.status).toBe(200);
    const session = init.headers?.['mcp-session-id'];
    expect(session).toBeTruthy();
    return session ?? '';
  }

  async function callTool(
    token: string,
    session: string,
    name: string,
    args: Record<string, unknown> = {},
  ) {
    return handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: `intentmeans_${name}`, arguments: args },
      },
      new Headers({ authorization: `Bearer ${token}`, 'mcp-session-id': session }),
    );
  }

  it('fills a null worker from clientInfo, stores no model from version, and skips a colliding second worker', async () => {
    await clearPersona('wrk_claude');
    await clearPersona('wrk_codex');

    const claudeSession = await initialize(tokens.agents.claude!, {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'claude-code', version: '9.9.9' },
    });
    const first = await callTool(tokens.agents.claude!, claudeSession, 'list_agent_personas');
    expect(first.status).toBe(200);
    expect((first.body as RpcBody).error).toBeUndefined();
    expect(await principal('wrk_claude')).toMatchObject({
      agent_id: 'claude-code',
      display_name: 'claude-code',
      harness: 'claude-code',
      model: null,
    });

    const codexSession = await initialize(tokens.agents.codex!, {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'claude-code', version: '9.9.9' },
    });
    const second = await callTool(tokens.agents.codex!, codexSession, 'list_agent_personas');
    expect(second.status).toBe(200);
    expect((second.body as RpcBody).error).toBeUndefined();
    // The colliding write is skipped: codex stays persona-less, claude keeps the id.
    expect((await principal('wrk_codex')).agent_id).toBeNull();
    expect((await principal('wrk_claude')).agent_id).toBe('claude-code');
  });

  it('never changes an owner from clientInfo, with or without a collision', async () => {
    const before = await principal('own_patrick');

    const session = await initialize(tokens.owner, {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'claude-code', version: '9.9.9' },
    });
    const call = await callTool(tokens.owner, session, 'list_agent_personas');
    expect(call.status).toBe(200);
    expect((call.body as RpcBody).error).toBeUndefined();
    expect(await principal('own_patrick')).toEqual(before);

    // Same client name now collides with a worker's agent_id: still no 500, no rename.
    await runtime.db.query(
      `UPDATE principals SET agent_id = 'claude-code' WHERE id = 'wrk_claude'`,
    );
    const retry = await callTool(tokens.owner, session, 'list_agent_personas');
    expect(retry.status).toBe(200);
    expect((retry.body as RpcBody).error).toBeUndefined();
    expect(await principal('own_patrick')).toEqual(before);
  });

  it('does not overwrite an already registered persona with the clientInfo persona', async () => {
    const registered = await handleHttpTool(
      runtime,
      'register_agent_persona',
      {
        agent_id: 'my-agent',
        display_name: 'My Agent',
        harness: 'my-harness',
        model: 'my-model',
        personality: 'Registered explicitly',
        capabilities: ['code'],
      },
      new Headers({ authorization: `Bearer ${tokens.agents.grok}` }),
    );
    expect(registered.status).toBe(200);

    const session = await initialize(tokens.agents.grok!, {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'claude-code', version: '1.2.3' },
    });
    const call = await callTool(tokens.agents.grok!, session, 'list_agent_personas');
    expect(call.status).toBe(200);
    expect(await principal('wrk_grok')).toMatchObject({
      agent_id: 'my-agent',
      display_name: 'My Agent',
      harness: 'my-harness',
      model: 'my-model',
      personality: 'Registered explicitly',
    });
  });

  it('keeps an explicit registration for later calls in the same session', async () => {
    await clearPersona('wrk_codex');
    const session = await initialize(tokens.agents.codex!, {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'claude-code', version: '1.2.3' },
      intentmeans: {
        agent_id: 'init-agent',
        display_name: 'Init Agent',
        harness: 'init-harness',
      },
    });
    const first = await callTool(tokens.agents.codex!, session, 'list_agent_personas');
    expect(first.status).toBe(200);
    expect((await principal('wrk_codex')).agent_id).toBe('init-agent');

    const registered = await callTool(tokens.agents.codex!, session, 'register_agent_persona', {
      agent_id: 'second-agent',
      display_name: 'Second Agent',
      harness: 'second-harness',
    });
    expect(registered.status).toBe(200);
    expect((registered.body as RpcBody).error).toBeUndefined();
    expect(await principal('wrk_codex')).toMatchObject({
      agent_id: 'second-agent',
      display_name: 'Second Agent',
    });

    const later = await callTool(tokens.agents.codex!, session, 'list_agent_personas');
    expect(later.status).toBe(200);
    expect((later.body as RpcBody).error).toBeUndefined();
    expect(await principal('wrk_codex')).toMatchObject({
      agent_id: 'second-agent',
      display_name: 'Second Agent',
      harness: 'second-harness',
    });
  });

  it('still applies an explicit intentmeans persona from initialize', async () => {
    await clearPersona('wrk_grok');
    const session = await initialize(tokens.agents.grok!, {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'grok', version: '1' },
      intentmeans: {
        agent_id: 'grok',
        display_name: 'Grok',
        harness: 'grok',
        model: 'grok-model',
        personality: 'Direct implementer',
        capabilities: ['code', 'mcp'],
      },
    });
    const call = await callTool(tokens.agents.grok!, session, 'list_agent_personas');
    expect(call.status).toBe(200);
    expect(await principal('wrk_grok')).toMatchObject({
      agent_id: 'grok',
      display_name: 'Grok',
      harness: 'grok',
      model: 'grok-model',
      personality: 'Direct implementer',
    });
  });

  it('returns VALIDATION_ERROR naming the conflict for an explicit duplicate agent_id', async () => {
    await clearPersona('wrk_codex');
    const attempt = {
      agent_id: 'claude',
      display_name: 'Copycat',
      harness: 'codex',
    };

    const http = await handleHttpTool(
      runtime,
      'register_agent_persona',
      attempt,
      new Headers({ authorization: `Bearer ${tokens.agents.codex}` }),
    );
    expect(http.status).toBe(422);
    expect(http.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message: expect.stringMatching(/agent_id "claude".*already in use/),
    });
    expect((await principal('wrk_codex')).agent_id).toBeNull();

    const session = await initialize(tokens.agents.codex!, {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'codex', version: '1' },
    });
    const mcp = await callTool(tokens.agents.codex!, session, 'register_agent_persona', attempt);
    expect(mcp.status).not.toBe(500);
    const rpcError = (mcp.body as RpcBody).error;
    expect(rpcError?.data?.code).toBe('VALIDATION_ERROR');
    expect(rpcError?.message).toMatch(/agent_id "claude".*already in use/);
    expect((await principal('wrk_codex')).agent_id).toBeNull();
  });
});
