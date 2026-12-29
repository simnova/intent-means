import type { CodingAgentId, DiscoveredAgent } from './agent-discovery.js';

export type LanTaskStatus =
  | 'open'
  | 'pending'
  | 'deferred'
  | 'hold'
  | 'claimed'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskStatus = LanTaskStatus;

export const LAN_TASK_STATUSES: readonly LanTaskStatus[] = [
  'open',
  'pending',
  'deferred',
  'hold',
  'claimed',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
];

/**
 * Minimal structural shape of a shared task that ranking/suitability helpers
 * operate on. `LanTaskRecord` satisfies this shape.
 */
export interface RankableTask {
  id: string;
  status: string;
  intentId?: string | null;
  priority?: number;
  requiredCapabilities?: string[];
  requiredAgent?: CodingAgentId | null;
  preferredAgent?: CodingAgentId | null;
  assignedNodeId?: string | null;
  createdAt?: string;
  [key: string]: unknown;
}

export type TaskQueueTask = RankableTask;

export interface TaskMatchContext {
  nodeId: string;
  agents: CodingAgentId[];
  capabilities: string[];
}

export interface RankTasksOptions {
  status?: string | readonly string[] | null;
  intentId?: string | null;
  minPriority?: number;
  suitableFor?: TaskMatchContext | null;
  ctx?: TaskMatchContext | null;
  context?: TaskMatchContext | null;
  forNode?: TaskMatchContext | null;
  matchContext?: TaskMatchContext | null;
  openOnly?: boolean;
  // Direct-context shorthand: `rankTasks(tasks, ctx)`-style options.
  nodeId?: string;
  agents?: readonly string[];
  capabilities?: readonly string[] | string;
}

const MAX_CAPABILITIES = 32;
const MAX_CAPABILITY_LENGTH = 64;
const CAPABILITY_PATTERN = /^[a-z0-9._:-]+$/;

const CODING_AGENT_IDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'antigravity',
]);

const MAX_RAW_CAPABILITY_STRING_LENGTH = 2048;
const MAX_RAW_CAPABILITY_ENTRIES = 128;
const MAX_RAW_CAPABILITY_CANDIDATES = 128;

/**
 * Normalize raw capability values to lowercase, trimmed, unique tokens.
 * Accepts only a comma-separated string, a flat array of strings, or a
 * flat set of strings. Nested arrays/iterables and other non-string
 * entries are ignored (never recursed into), and raw input is bounded
 * before splitting so adversarial input cannot force unbounded work.
 * Invalid tokens (empty, longer than 64 chars, or containing characters
 * outside `[a-z0-9._:-]`) are dropped and the result is capped at 32
 * entries, preserving first-seen order.
 */
export function normalizeCapabilities(raw: unknown): string[] {
  const candidates: string[] = [];
  const collectString = (value: string): void => {
    // Bound the raw string before splitting it into tokens.
    const bounded = value.slice(0, MAX_RAW_CAPABILITY_STRING_LENGTH);
    for (const part of bounded.split(',')) {
      candidates.push(part);
      if (candidates.length >= MAX_RAW_CAPABILITY_CANDIDATES) {
        return;
      }
    }
  };
  if (typeof raw === 'string') {
    collectString(raw);
  } else if (Array.isArray(raw)) {
    // Flat arrays only: non-string entries (including nested arrays) are
    // ignored rather than recursed into. Bound the raw entry count from
    // `raw.length` before iterating so oversized arrays are never walked.
    const entryLimit = Math.min(raw.length, MAX_RAW_CAPABILITY_ENTRIES);
    for (let index = 0; index < entryLimit; index += 1) {
      if (candidates.length >= MAX_RAW_CAPABILITY_CANDIDATES) {
        break;
      }
      const entry: unknown = raw[index];
      if (typeof entry === 'string') {
        collectString(entry);
      }
    }
  } else if (raw instanceof Set) {
    let entriesSeen = 0;
    for (const entry of raw) {
      if (entriesSeen >= MAX_RAW_CAPABILITY_ENTRIES) {
        break;
      }
      entriesSeen += 1;
      if (candidates.length >= MAX_RAW_CAPABILITY_CANDIDATES) {
        break;
      }
      if (typeof entry === 'string') {
        collectString(entry);
      }
    }
  }
  // Nullish, scalar, and other iterable/object inputs are not capabilities.
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = candidate.trim().toLowerCase();
    if (normalized === '' || normalized.length > MAX_CAPABILITY_LENGTH) {
      continue;
    }
    if (!CAPABILITY_PATTERN.test(normalized)) {
      continue;
    }
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= MAX_CAPABILITIES) {
      break;
    }
  }
  return result;
}

export function isTaskOpen(task: { status: string; assignedNodeId?: string | null }): boolean {
  return (task.status === 'open' || task.status === 'pending') && task.assignedNodeId === null;
}

export function isTaskDeferred(task: { status: string }): boolean {
  return task.status === 'deferred' || task.status === 'hold';
}

export function isTaskTerminalStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function agentIdFromEntry(entry: unknown): CodingAgentId | null {
  if (typeof entry === 'string') {
    const normalized = entry.trim().toLowerCase();
    return CODING_AGENT_IDS.has(normalized) ? (normalized as CodingAgentId) : null;
  }
  if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
    const record = entry as Partial<DiscoveredAgent> & Record<string, unknown>;
    if (typeof record.id !== 'string') {
      return null;
    }
    const id = record.id.trim().toLowerCase();
    if (!CODING_AGENT_IDS.has(id)) {
      return null;
    }
    const installed = record.installed;
    const signedIn = record.signedIn;
    const canDelegate = record.canDelegate;
    // Explicit installed/signedIn verdicts win over the derived
    // `canDelegate` flag (which is installed && signedIn in discovery).
    const usable =
      installed !== false &&
      signedIn !== false &&
      ((installed === true && signedIn === true) ||
        canDelegate === true ||
        (installed === undefined && signedIn === undefined && canDelegate === undefined));
    return usable ? (id as CodingAgentId) : null;
  }
  return null;
}

/**
 * Agent ids a node can actually run: installed and signed-in coding agents
 * from the node's discovery report (a bare `{ id }` stub also counts).
 */
export function deriveNodeAgents(
  node: { agents?: unknown; capabilities?: unknown } | null | undefined,
  extraAgents?: unknown,
): CodingAgentId[] {
  const result: CodingAgentId[] = [];
  const seen = new Set<string>();
  const add = (entry: unknown): void => {
    const id = agentIdFromEntry(entry);
    if (id !== null && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  };
  const collectList = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        add(entry);
      }
    } else if (value !== null && value !== undefined) {
      add(value);
    }
  };
  if (Array.isArray(node)) {
    collectList(node);
  } else if (node !== null && node !== undefined) {
    collectList(node.agents);
  }
  collectList(extraAgents);
  return result;
}

/**
 * Combine a node's usable coding-agent ids with its advertised
 * `capabilities` and any extra (per-request) capabilities into one
 * normalized capability list.
 */
export function deriveNodeCapabilities(
  node: { agents?: unknown; capabilities?: unknown } | null | undefined,
  extraCapabilities?: unknown,
): string[] {
  const combined: string[] = [];
  if (Array.isArray(node)) {
    combined.push(...deriveNodeAgents(node));
  } else if (node !== null && node !== undefined) {
    combined.push(...deriveNodeAgents(node));
    combined.push(...normalizeCapabilities(node.capabilities));
  }
  combined.push(...normalizeCapabilities(extraCapabilities));
  return normalizeCapabilities(combined);
}

export function isTaskSuitableForNode(task: RankableTask, ctx: TaskMatchContext): boolean {
  if (!isTaskOpen(task)) {
    return false;
  }
  const ctxAgents = ctx.agents ?? [];
  if (task.requiredAgent !== null && task.requiredAgent !== undefined) {
    if (!ctxAgents.includes(task.requiredAgent)) {
      return false;
    }
  }
  const required = normalizeCapabilities(task.requiredCapabilities ?? []);
  if (required.length === 0) {
    return true;
  }
  const available = new Set<string>([
    ...normalizeCapabilities(ctx.capabilities ?? []),
    ...ctxAgents.map((agent) => String(agent).toLowerCase()),
  ]);
  return required.every((capability) => available.has(capability));
}

function priorityOf(task: RankableTask): number {
  return typeof task.priority === 'number' && Number.isFinite(task.priority) ? task.priority : 0;
}

function createdAtMs(task: RankableTask): number {
  if (typeof task.createdAt !== 'string' || task.createdAt.trim() === '') {
    return Number.NaN;
  }
  return Date.parse(task.createdAt);
}

/**
 * Rank order: priority descending, then (when a context is given) tasks
 * whose `preferredAgent` is one of the context's agents above the rest,
 * then `createdAt` ascending, then `id` ascending.
 */
export function compareTasksByRank(
  a: RankableTask,
  b: RankableTask,
  ctx?: TaskMatchContext | null,
): number {
  const byPriority = priorityOf(b) - priorityOf(a);
  if (byPriority !== 0) {
    return byPriority;
  }
  if (ctx !== null && ctx !== undefined) {
    const agents = ctx.agents ?? [];
    const aMatches =
      a.preferredAgent !== null &&
      a.preferredAgent !== undefined &&
      agents.includes(a.preferredAgent);
    const bMatches =
      b.preferredAgent !== null &&
      b.preferredAgent !== undefined &&
      agents.includes(b.preferredAgent);
    if (aMatches !== bMatches) {
      return aMatches ? -1 : 1;
    }
  }
  const aTime = createdAtMs(a);
  const bTime = createdAtMs(b);
  if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && aTime !== bTime) {
    return aTime - bTime;
  }
  const aCreated = typeof a.createdAt === 'string' ? a.createdAt : '';
  const bCreated = typeof b.createdAt === 'string' ? b.createdAt : '';
  if (aCreated !== bCreated) {
    return aCreated < bCreated ? -1 : 1;
  }
  const aId = typeof a.id === 'string' ? a.id : '';
  const bId = typeof b.id === 'string' ? b.id : '';
  if (aId !== bId) {
    return aId < bId ? -1 : 1;
  }
  return 0;
}

export function rankTasks(
  tasks: readonly RankableTask[],
  options: RankTasksOptions = {},
): RankableTask[] {
  const opts = options ?? {};
  const directCtx: TaskMatchContext | null =
    opts.suitableFor === undefined &&
    opts.ctx === undefined &&
    opts.context === undefined &&
    opts.forNode === undefined &&
    opts.matchContext === undefined &&
    (opts.agents !== undefined || opts.capabilities !== undefined || opts.nodeId !== undefined)
      ? {
          nodeId: opts.nodeId ?? '',
          agents: (opts.agents ?? []) as CodingAgentId[],
          capabilities: normalizeCapabilities(opts.capabilities ?? []),
        }
      : null;
  const ctx =
    opts.suitableFor ?? opts.ctx ?? opts.context ?? opts.forNode ?? opts.matchContext ?? directCtx;
  let statuses: string[] | null = null;
  if (opts.status !== null && opts.status !== undefined) {
    statuses = normalizeCapabilities(opts.status);
    // Status tokens follow the same lowercase token shape; fall back to the
    // raw values so exact statuses are still honored.
    if (statuses.length === 0) {
      statuses = (Array.isArray(opts.status) ? [...opts.status] : [opts.status])
        .map((entry) => String(entry).trim())
        .filter((entry) => entry !== '');
    }
  }
  const filtered = (Array.isArray(tasks) ? tasks : []).filter((task) => {
    if (statuses !== null && !statuses.includes(task.status)) {
      return false;
    }
    if (opts.intentId !== undefined && (task.intentId ?? null) !== opts.intentId) {
      return false;
    }
    if (
      typeof opts.minPriority === 'number' &&
      Number.isFinite(opts.minPriority) &&
      priorityOf(task) < opts.minPriority
    ) {
      return false;
    }
    if (opts.openOnly === true && !isTaskOpen(task)) {
      return false;
    }
    if (ctx !== null && !isTaskSuitableForNode(task, ctx)) {
      return false;
    }
    return true;
  });
  return [...filtered].sort((a, b) => compareTasksByRank(a, b, ctx));
}
