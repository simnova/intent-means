import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleMcp,
  handleMcpGet,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('admin personas and console', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    github = new FakeGithubClient();
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('seeds dogfood personas and attributes automated agent evidence', async () => {
    const tokens = await seedDevConsole(runtime);
    const registered = await handleHttpTool(
      runtime,
      'register_agent_persona',
      {
        agent_id: 'claude',
        display_name: 'Claude',
        harness: 'claude',
        personality: 'Careful patch author',
        capabilities: ['code', 'review'],
      },
      new Headers({ authorization: `Bearer ${tokens.agents.claude}` }),
    );
    expect(registered.status).toBe(200);

    const listed = await handleHttpTool(
      runtime,
      'list_evidence',
      {},
      new Headers({ authorization: `Bearer ${tokens.owner}` }),
    );
    expect(listed.status).toBe(200);
    const evidence = (
      listed.body as {
        evidence: Array<{ automated: boolean; persona: { display_name: string } | null }>;
      }
    ).evidence;
    expect(evidence.some((row) => row.automated && row.persona?.display_name === 'Claude')).toBe(
      true,
    );

    const consoleState = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      new Headers({ authorization: `Bearer ${tokens.engineer}` }),
    );
    expect(consoleState.status).toBe(200);
    const body = consoleState.body as {
      pull_requests: Array<{ path_groups: unknown[]; amber: boolean }>;
      decisions: Array<{ settle_unlocked: boolean }>;
    };
    expect(body.pull_requests[0]?.path_groups.length).toBe(3);
    expect(body.pull_requests[0]?.amber).toBe(true);
    expect(body.decisions[0]?.settle_unlocked).toBe(false);
  });

  it('blocks a closer verdict when the PR head moved mid-review', async () => {
    const tokens = await seedDevConsole(runtime);
    await runtime.db.query(
      `UPDATE pr_evaluations SET head_sha = '8b4d110aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' WHERE pr_number = 13`,
    );
    const stale = await handleHttpTool(
      runtime,
      'confirm_human_verdict',
      {
        expected_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        github_repo_id: 1230462619,
        pr_number: 13,
      },
      new Headers({ authorization: `Bearer ${tokens.closer}` }),
    );
    expect(stale.status).toBe(422);
    expect((stale.body as { message: string }).message).toMatch(/STALE_HEAD/);
  });

  it('announces persona during MCP initialize and tools/call', async () => {
    const tokens = await seedDevConsole(runtime);
    const init = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          clientInfo: { name: 'grok', version: '1' },
          intentmeans: {
            agent_id: 'grok',
            display_name: 'Grok',
            harness: 'grok',
            personality: 'Direct implementer',
            capabilities: ['code', 'mcp'],
          },
        },
      },
      new Headers({ authorization: `Bearer ${tokens.agents.grok}` }),
    );
    expect(init.status).toBe(200);
    const session = init.headers?.['mcp-session-id'];
    expect(session).toBeTruthy();
    const call = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'intentmeans_list_agent_personas', arguments: {} },
      },
      new Headers({
        authorization: `Bearer ${tokens.agents.grok}`,
        'mcp-session-id': session ?? '',
      }),
    );
    expect(call.status).toBe(200);
    const personas = await handleHttpTool(
      runtime,
      'list_agent_personas',
      {},
      new Headers({ authorization: `Bearer ${tokens.owner}` }),
    );
    const list = (
      personas.body as { personas: Array<{ agent_id: string; personality: string | null }> }
    ).personas;
    expect(list.some((persona) => persona.agent_id === 'grok')).toBe(true);
  });

  it('exposes Streamable HTTP MCP GET metadata and SSE', () => {
    const json = handleMcpGet(new Headers({ accept: 'application/json' }));
    expect(json.status).toBe(200);
    const sse = handleMcpGet(new Headers({ accept: 'text/event-stream' }));
    expect(sse.headers?.['content-type']).toBe('text/event-stream');
    expect(String(sse.body)).toContain('/api/mcp');
  });
});
