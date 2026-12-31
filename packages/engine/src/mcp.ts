import { isIntentMeansError, randomId } from '@intentmeans/kernel';
import { authenticateBearer } from './auth.js';
import { personaFromUnknown } from './personas.js';
import type { Runtime } from './runtime.js';
import { CLOSER_MCP_TOOLS, dispatchTool, TOOL_NAMES, WORKER_MCP_TOOLS } from './tools.js';

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const TOOL_DESCRIPTIONS: Record<string, string> = {
  get_intent_context:
    'Return the Intent Capsule for the authenticated project, including Bounded Contexts, Ubiquitous Language, additive totals, constraint coverage, glossary_aliases for terms trimmed to alias-only, labelled related constraints/contexts, active_work from peer branch claims, descriptive evidence_by_environment result counts when tiered evidence exists, and (with include_session) the full session block with provisional operating means.',
  get_repo_status:
    'Return workflow_mode, default-branch protection (including degraded, true only when an unprotected branch is unexpected for a pr_gated repo), and advisory CI health for registered repositories.',
  register_repo:
    'Register or update a repository (owner GitHub admin only). Optional workflow_mode is pr_gated (default) or trunk_direct; moving an active repo to trunk_direct requires enforcement_status notify_only first. Also queues already-open PRs that have no evaluation row; open_prs.status in the response is loaded, incomplete or not_loaded.',
  claim_branch_scope:
    'Claim or update a durable branch scope. Optional advisory_paths (coordination-only, may fall outside the outcome watch paths), expires_at, base_sha and host are stored and returned to peers as shared_paths overlaps.',
  release_branch_scope: 'Release a branch scope when no open in-repo PR remains.',
  record_evidence:
    'Append evidence. Workers always stamp agent_harness. Optional environment_tier (offline_ci, local_gpu or headset_live) is descriptive only: omitted is stored null, never inferred, and it never satisfies any gate.',
  decision: 'Open or advance a Decision lifecycle action.',
  get_decision: 'Fetch a Decision, including version.',
  record_note:
    'Record a blocker/adaptation note, or (owner only) a provisional operating-means entry with kind means, means_key, message up to 280 chars and source_ref.',
  select_winner:
    'Certify, tweak, or fail a Decision awaiting real-surface review. Optional environment_tier (offline_ci, local_gpu or headset_live) is descriptive only and never satisfies a review-surface requirement.',
  get_tasting_flight: 'Return the batched real-surface review queue.',
  list_evidence:
    'List recorded evidence, newest first, with optional filters including environment_tier; each row returns its environment_tier (null when omitted at record time).',
  list_notes:
    'List blocker, adaptation and operating-means notes, newest first, with optional filters.',
  add_watch_paths:
    'Append watch paths to an outcome or constraint (owner only). Refused for a merge-blocking constraint with no watch paths: it applies to every PR, so a first path would narrow it. Use upsert_intent to do that on purpose.',
  register_agent_persona:
    'Announce this agent identity, personality, harness, and capability profile.',
  list_agent_personas: 'List registered agent personalities and human display names.',
  get_console_state: 'Return the Admin UI console snapshot for the authenticated project.',
  list_bounded_contexts: 'List Bounded Contexts for the authenticated project.',
  upsert_bounded_context: 'Create or update a Bounded Context (owner only).',
  archive_bounded_context: 'Archive a Bounded Context (owner only).',
  list_glossary_terms: 'List Ubiquitous Language glossary terms for the authenticated project.',
  upsert_glossary_term: 'Create or update a Ubiquitous Language glossary term (owner only).',
  archive_glossary_term: 'Archive a Ubiquitous Language glossary term (owner only).',
  get_telemetry_summary:
    'Return owner-only per-tool call telemetry: counts, errors, availability, p95 latency, and token sizes.',
};

const sessions = new Map<string, { persona: ReturnType<typeof personaFromUnknown> }>();

function rpcResult(id: JsonRpc['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id: JsonRpc['id'], code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, data } };
}

type McpHttpResult = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

export async function handleMcp(
  runtime: Runtime,
  body: unknown,
  headers: Headers,
): Promise<McpHttpResult> {
  const request = (body ?? {}) as JsonRpc;
  const id = request.id ?? null;
  const sessionId = headers.get('mcp-session-id') ?? randomId('mcp');
  try {
    if (
      (request.id === undefined || request.id === null) &&
      typeof request.method === 'string' &&
      request.method.startsWith('notifications/')
    ) {
      return { status: 202, headers: { 'mcp-session-id': sessionId }, body: '' };
    }
    if (request.method === 'initialize') {
      const persona = personaFromUnknown(request.params ?? {});
      sessions.set(sessionId, { persona });
      return {
        status: 200,
        headers: { 'mcp-session-id': sessionId },
        body: rpcResult(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'intentmeans', version: '0.0.0-m1.1' },
        }),
      };
    }
    if (request.method === 'ping') {
      return { status: 200, headers: { 'mcp-session-id': sessionId }, body: rpcResult(id, {}) };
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
        headers: { 'mcp-session-id': sessionId },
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
      const args = {
        ...((request.params?.arguments as Record<string, unknown> | undefined) ?? {}),
      };
      const sessionKey = headers.get('mcp-session-id') ?? '';
      const hasExplicitPersona =
        args.agent_persona !== undefined ||
        args.intentmeans !== undefined ||
        typeof args.agent_id === 'string';
      if (!hasExplicitPersona) {
        const sessionPersona = sessions.get(sessionKey)?.persona;
        if (sessionPersona) {
          args.agent_persona = sessionPersona;
        }
      }
      const result = await dispatchTool(runtime, name, args, headers);
      // An explicit persona on this call supersedes the initialize persona;
      // remember it so later calls in this session do not resurrect the old one.
      if (hasExplicitPersona && sessionKey) {
        const persona = personaFromUnknown(args);
        if (persona) {
          sessions.set(sessionKey, { persona });
        }
      }
      return {
        status: 200,
        headers: { 'mcp-session-id': sessionId },
        body: rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
        }),
      };
    }
    return {
      status: 200,
      headers: { 'mcp-session-id': sessionId },
      body: rpcError(id, -32601, `Unknown method ${request.method ?? ''}`),
    };
  } catch (error) {
    if (isIntentMeansError(error)) {
      return {
        status: error.status === 401 ? 401 : 200,
        headers: { 'mcp-session-id': sessionId },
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

export function handleMcpGet(headers: Headers, endpoint = '/api/mcp'): McpHttpResult {
  const accept = headers.get('accept') ?? '';
  const sessionId = headers.get('mcp-session-id') ?? randomId('mcp');
  if (accept.includes('text/event-stream')) {
    return {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'mcp-session-id': sessionId,
      },
      body: `event: endpoint\ndata: ${endpoint}\n\n: intentmeans mcp stream ready\n\n`,
    };
  }
  return {
    status: 200,
    headers: { 'mcp-session-id': sessionId },
    body: {
      ok: true,
      transport: 'streamable-http',
      endpoint,
      protocolVersion: '2024-11-05',
    },
  };
}
