import { isIntentMeansError } from '@intentmeans/kernel';
import { authenticateBearer } from './auth.js';
import type { Runtime } from './runtime.js';
import { CLOSER_MCP_TOOLS, dispatchTool, TOOL_NAMES, WORKER_MCP_TOOLS } from './tools.js';

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const TOOL_DESCRIPTIONS: Record<string, string> = {
  get_intent_context: 'Return the Intent Capsule for the authenticated project.',
  get_repo_status:
    'Return default-branch protection and advisory CI health for registered repositories.',
  claim_branch_scope: 'Claim or update a durable branch scope.',
  release_branch_scope: 'Release a branch scope when no open in-repo PR remains.',
  record_evidence: 'Append evidence. Workers always stamp agent_harness.',
  decision: 'Open or advance a Decision lifecycle action.',
  get_decision: 'Fetch a Decision, including version.',
  record_note: 'Record a blocker or adaptation note.',
  select_winner: 'Certify, tweak, or fail a Decision awaiting real-surface review.',
  get_tasting_flight: 'Return the batched real-surface review queue.',
  list_evidence: 'List recorded evidence, newest first, with optional filters.',
  list_notes: 'List blocker and adaptation notes, newest first, with optional filters.',
  add_watch_paths: 'Append watch paths to an outcome or constraint (owner only).',
};

function rpcResult(id: JsonRpc['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id: JsonRpc['id'], code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, data } };
}

export async function handleMcp(
  runtime: Runtime,
  body: unknown,
  headers: Headers,
): Promise<{ status: number; body: unknown }> {
  const request = (body ?? {}) as JsonRpc;
  const id = request.id ?? null;
  try {
    if (request.method === 'initialize') {
      return {
        status: 200,
        body: rpcResult(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'intentmeans', version: '0.0.0-m1.1' },
        }),
      };
    }
    if (request.method === 'tools/list') {
      const principal = await authenticateBearer(runtime.db, headers.get('authorization'));
      const names =
        principal.role === 'owner'
          ? TOOL_NAMES.filter((name) => name !== 'create_project')
          : principal.role === 'delegated_closer'
            ? [...CLOSER_MCP_TOOLS]
            : [...WORKER_MCP_TOOLS];
      return {
        status: 200,
        body: rpcResult(id, {
          tools: names.map((name) => ({
            name: `intentmeans_${name}`,
            description: TOOL_DESCRIPTIONS[name] ?? name,
            inputSchema: { type: 'object', additionalProperties: true },
          })),
        }),
      };
    }
    if (request.method === 'tools/call') {
      const rawName = typeof request.params?.name === 'string' ? request.params.name : '';
      const name = rawName.startsWith('intentmeans_')
        ? rawName.slice('intentmeans_'.length)
        : rawName;
      const args = request.params?.arguments ?? {};
      const result = await dispatchTool(runtime, name, args, headers);
      return {
        status: 200,
        body: rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
        }),
      };
    }
    return { status: 200, body: rpcError(id, -32601, `Unknown method ${request.method ?? ''}`) };
  } catch (error) {
    if (isIntentMeansError(error)) {
      return {
        status: error.status === 401 ? 401 : 200,
        body: rpcError(id, error.status, error.message, { code: error.code }),
      };
    }
    console.error('intentmeans mcp tool failed', error instanceof Error ? error.message : error);
    return {
      status: 500,
      body: rpcError(id, -32603, 'internal error'),
    };
  }
}
