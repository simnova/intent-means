/**
 * Persistent agent identities and private direct messages for the IntentMeans
 * LAN coordinator.
 *
 * Kernel-native implementation used directly by LanTeamServer. The legacy
 * scripts/lan-agent-dm.mjs wrapper is a compatibility shim only.
 *
 * Privacy: DMs are stored in <dataDir>/agent-dm.json only (never in the project
 * event log), so poll/updates/task context/task lists/overview/watchers never
 * see DM bodies or metadata.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

const MAX_DM_BODY = 4000;
const MAX_TO = 8;
const MAX_WAIT_MS = 20_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const AGENT_ID_RE = /^[A-Za-z0-9._:@-]{1,120}$/;

type JsonRecord = Record<string, unknown>;

interface AgentDmLink {
  taskId: string;
  sessionId?: string | null;
  note?: string | null;
  linkedAt: string;
}

export interface AgentDmAgent {
  agentId: string;
  secretHash: string;
  displayName?: string | null;
  nodeId?: string | null;
  sessionId?: string | null;
  harness?: string | null;
  machine?: string | null;
  resumeHint?: string | null;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
  links: AgentDmLink[];
}

export interface AgentDmMessage {
  seq: number;
  id: string;
  threadId: string;
  projectId: string;
  fromAgentId: string;
  toAgentIds: string[];
  body: string;
  replyTo?: string | null;
  createdAt: string;
}

interface AgentDmProjectState {
  nextDmSeq: number;
  nextThreadSeq: number;
  agents: Record<string, AgentDmAgent>;
  messages: AgentDmMessage[];
}

interface AgentDmState {
  version: 1;
  projects: Record<string, AgentDmProjectState>;
}

interface Waiter {
  agentId: string;
  since: number;
  limit: number;
  excludeSelf: boolean;
  res: ServerResponse;
  req: IncomingMessage;
  done: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  onClose: (() => void) | null;
}

export interface LinkedAgentView {
  agentId: string;
  dmHandle: string;
  displayName: string | null;
  harness: string | null;
  machine: string | null;
  nodeId: string | null;
  sessionId: string | null;
  lastSeenAt: string | null;
  updatedAt: string | null;
  linkedAt: string | null;
  reasons: string[];
  dmHint: string;
}

export interface DmAuthPrincipal {
  role: string;
  nodeId: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function randomHex(bytes = 12): string {
  return randomBytes(bytes).toString('hex');
}

function randomToken(): string {
  return `imsec_${randomBytes(32).toString('hex')}`;
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length !== right.length || left.length === 0) {
    // Compare dummy buffers to keep timing flat when lengths differ.
    const dummy = Buffer.from(sha256Hex('dummy'), 'hex');
    const same = timingSafeEqual(dummy, Buffer.from(sha256Hex('dummy2'), 'hex'));
    void same;
    return false;
  }
  return timingSafeEqual(left, right);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const text = `${JSON.stringify(body)}\n`;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-length', Buffer.byteLength(text));
  res.end(text);
}

function isPlainObject(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeString(value: unknown, maxLen = 500): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function parseSince(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

export function parseLimit(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

export function parseWaitMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(MAX_WAIT_MS, Math.floor(n));
}

function loadDmStoreFile(filePath: string): AgentDmState {
  if (!existsSync(filePath)) return { version: 1, projects: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(
      'agent-dm store ' +
        filePath +
        ' is unreadable or corrupt; refusing to start so it is not overwritten (' +
        (err instanceof Error ? err.message : String(err)) +
        ')',
    );
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.projects)) {
    throw new Error(
      'agent-dm store ' +
        filePath +
        ' has an unexpected shape; refusing to start so it is not overwritten',
    );
  }
  return parsed as unknown as AgentDmState;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${randomHex(4)}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'w', 0o600);
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`, null, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // best effort; preserve the original error
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // best effort; preserve the original error
    }
    throw err;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // best effort
  }
}

function emptyProjectState(): AgentDmProjectState {
  return { nextDmSeq: 0, nextThreadSeq: 0, agents: {}, messages: [] };
}

function normalizeAgentId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!AGENT_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeTaskId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 200) return null;
  return trimmed;
}

function normalizeTaskIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = normalizeTaskId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function publicAgent(agent: AgentDmAgent): JsonRecord {
  return {
    agentId: agent.agentId,
    displayName: agent.displayName ?? null,
    nodeId: agent.nodeId ?? null,
    sessionId: agent.sessionId ?? null,
    harness: agent.harness ?? null,
    machine: agent.machine ?? null,
    resumeHint: agent.resumeHint ?? null,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastSeenAt: agent.lastSeenAt,
    links: Array.isArray(agent.links)
      ? agent.links.map((l) => ({
          taskId: l.taskId,
          sessionId: l.sessionId ?? null,
          note: l.note ?? null,
          linkedAt: l.linkedAt,
        }))
      : [],
  };
}

function publicMessage(message: AgentDmMessage): JsonRecord {
  return {
    seq: message.seq,
    id: message.id,
    threadId: message.threadId,
    projectId: message.projectId,
    fromAgentId: message.fromAgentId,
    toAgentIds: [...message.toAgentIds],
    body: message.body,
    replyTo: message.replyTo ?? null,
    createdAt: message.createdAt,
  };
}

export class LanAgentDmStore {
  readonly filePath: string;
  private state: AgentDmState;
  private readonly waiters = new Map<string, Set<Waiter>>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'agent-dm.json');
    this.state = loadDmStoreFile(this.filePath);
  }

  persist(): void {
    writeJsonAtomic(this.filePath, this.state);
  }

  private snapshotState(): AgentDmState {
    // State is plain JSON data (loaded from JSON and mutated only with JSON
    // values), so a JSON round-trip is a faithful deep clone.
    return JSON.parse(JSON.stringify(this.state)) as AgentDmState;
  }

  private persistOrRollback(snapshot: AgentDmState): void {
    try {
      this.persist();
    } catch (err) {
      this.state = snapshot;
      throw err;
    }
  }

  project(projectId: string): AgentDmProjectState {
    if (!isPlainObject(this.state.projects[projectId])) {
      this.state.projects[projectId] = emptyProjectState();
    }
    const p = this.state.projects[projectId] as AgentDmProjectState;
    if (!isPlainObject(p.agents)) p.agents = {};
    if (!Array.isArray(p.messages)) p.messages = [];
    if (typeof p.nextDmSeq !== 'number') p.nextDmSeq = 0;
    if (typeof p.nextThreadSeq !== 'number') p.nextThreadSeq = 0;
    return p;
  }

  getAgent(projectId: string, agentId: string): AgentDmAgent | null {
    const p = this.project(projectId);
    const agent = p.agents[agentId];
    return isPlainObject(agent) ? (agent as unknown as AgentDmAgent) : null;
  }

  requireAgentSecret(
    projectId: string,
    agentId: string,
    providedSecret: unknown,
  ):
    | { ok: true; agent: AgentDmAgent }
    | { ok: false; status: number; error: string; message: string } {
    const agent = this.getAgent(projectId, agentId);
    if (!agent)
      return { ok: false, status: 404, error: 'NOT_FOUND', message: `Unknown agent: ${agentId}` };
    if (typeof providedSecret !== 'string' || providedSecret.trim() === '') {
      return { ok: false, status: 403, error: 'FORBIDDEN', message: 'Agent secret is required' };
    }
    const hash = sha256Hex(providedSecret.trim());
    const stored = typeof agent.secretHash === 'string' ? agent.secretHash : '';
    if (!stored || !safeEqualHex(hash, stored)) {
      return { ok: false, status: 403, error: 'FORBIDDEN', message: 'Invalid agent secret' };
    }
    return { ok: true, agent };
  }

  private upsertLinks(
    agent: AgentDmAgent,
    taskIds: string[],
    sessionId: string | null | undefined,
    note: string | null | undefined,
  ): void {
    if (!Array.isArray(agent.links)) agent.links = [];
    const now = nowIso();
    for (const taskId of taskIds) {
      const existing = agent.links.find((l) => l && l.taskId === taskId);
      if (existing) {
        if (sessionId !== undefined) existing.sessionId = sessionId;
        if (note !== undefined) existing.note = note;
        existing.linkedAt = now;
      } else {
        agent.links.push({
          taskId,
          sessionId: sessionId ?? agent.sessionId ?? null,
          note: note ?? null,
          linkedAt: now,
        });
      }
    }
  }

  register(
    projectId: string,
    principal: DmAuthPrincipal | null | undefined,
    body: JsonRecord & { _agentSecret?: string },
  ): { status: number; body: JsonRecord } {
    const agentId = normalizeAgentId(body.agentId);
    if (!agentId) {
      return {
        status: 400,
        body: {
          error: 'INVALID_INPUT',
          message: 'agentId is required and must match [A-Za-z0-9._:@-]{1,120}',
        },
      };
    }
    const snapshot = this.snapshotState();
    const p = this.project(projectId);
    const existing = isPlainObject(p.agents[agentId])
      ? (p.agents[agentId] as unknown as AgentDmAgent)
      : null;
    const now = nowIso();
    const sessionId = body.sessionId === null ? null : normalizeString(body.sessionId, 200);
    const harness = body.harness === null ? null : normalizeString(body.harness, 120);
    const machine = body.machine === null ? null : normalizeString(body.machine, 120);
    const resumeHint = body.resumeHint === null ? null : normalizeString(body.resumeHint, 4000);
    const displayName = body.displayName === null ? null : normalizeString(body.displayName, 200);
    const taskIds = normalizeTaskIds(body.taskIds);

    if (!existing) {
      const secret = randomToken();
      const agent: AgentDmAgent = {
        agentId,
        secretHash: sha256Hex(secret),
        displayName: displayName ?? null,
        nodeId: principal?.nodeId ?? null,
        sessionId: sessionId ?? null,
        harness: harness ?? null,
        machine: machine ?? null,
        resumeHint: resumeHint ?? null,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
        links: [],
      };
      this.upsertLinks(agent, taskIds, sessionId ?? agent.sessionId ?? null, undefined);
      p.agents[agentId] = agent;
      this.persistOrRollback(snapshot);
      return {
        status: 201,
        body: {
          created: true,
          agent: publicAgent(agent),
          agentSecret: secret,
        },
      };
    }

    const provided = typeof body.agentSecret === 'string' ? body.agentSecret : undefined;
    // Header secret is merged by caller via body._agentSecret; prefer it.
    const secret = typeof body._agentSecret === 'string' ? body._agentSecret : provided;
    const auth = this.requireAgentSecret(projectId, agentId, secret);
    if (!auth.ok)
      return { status: auth.status, body: { error: auth.error, message: auth.message } };

    const agent = auth.agent;
    if (displayName !== undefined) agent.displayName = displayName;
    if (sessionId !== undefined) agent.sessionId = sessionId;
    if (harness !== undefined) agent.harness = harness;
    if (machine !== undefined) agent.machine = machine;
    if (resumeHint !== undefined) agent.resumeHint = resumeHint;
    // Bind/resume to the calling node.
    if (principal?.nodeId) agent.nodeId = principal.nodeId;
    agent.updatedAt = now;
    agent.lastSeenAt = now;
    this.upsertLinks(
      agent,
      taskIds,
      sessionId !== undefined ? sessionId : (agent.sessionId ?? null),
      undefined,
    );
    this.persistOrRollback(snapshot);
    return {
      status: 200,
      body: {
        created: false,
        agent: publicAgent(agent),
      },
    };
  }

  linkTask(
    projectId: string,
    agentId: string,
    secret: unknown,
    body: JsonRecord,
  ): { status: number; body: JsonRecord } {
    const snapshot = this.snapshotState();
    const auth = this.requireAgentSecret(projectId, agentId, secret);
    if (!auth.ok)
      return { status: auth.status, body: { error: auth.error, message: auth.message } };
    const taskId = normalizeTaskId(body.taskId);
    if (!taskId) {
      return { status: 400, body: { error: 'INVALID_INPUT', message: 'taskId is required' } };
    }
    const sessionIdRaw = body.sessionId;
    const sessionId = sessionIdRaw === null ? null : normalizeString(sessionIdRaw, 200);
    const note = body.note === null ? null : normalizeString(body.note, 2000);
    const agent = auth.agent;
    const now = nowIso();
    agent.updatedAt = now;
    agent.lastSeenAt = now;
    this.upsertLinks(
      agent,
      [taskId],
      sessionId !== undefined ? sessionId : (agent.sessionId ?? null),
      note !== undefined ? note : undefined,
    );
    // If note was explicitly provided (including null) we need to set it; upsertLinks handled undefined.
    if (note !== undefined || sessionId !== undefined) {
      const link = agent.links.find((l) => l && l.taskId === taskId);
      if (link) {
        if (sessionId !== undefined) link.sessionId = sessionId;
        if (note !== undefined) link.note = note;
        link.linkedAt = now;
      }
    }
    this.persistOrRollback(snapshot);
    const link = agent.links.find((l) => l && l.taskId === taskId);
    return {
      status: 200,
      body: {
        agentId,
        link: link
          ? {
              taskId: link.taskId,
              sessionId: link.sessionId ?? null,
              note: link.note ?? null,
              linkedAt: link.linkedAt,
            }
          : null,
        agent: publicAgent(agent),
      },
    };
  }

  listAgents(
    projectId: string,
    taskIdFilter: string | undefined,
  ): { status: number; body: JsonRecord } {
    const p = this.project(projectId);
    const agents = Object.values(p.agents).filter(isPlainObject) as unknown as AgentDmAgent[];
    const filtered = taskIdFilter
      ? agents.filter(
          (a) => Array.isArray(a.links) && a.links.some((l) => l && l.taskId === taskIdFilter),
        )
      : agents;
    filtered.sort((a, b) => String(a.agentId).localeCompare(String(b.agentId)));
    return { status: 200, body: { projectId, agents: filtered.map(publicAgent) } };
  }

  getAgentPublic(projectId: string, agentId: string): { status: number; body: JsonRecord } {
    const agent = this.getAgent(projectId, agentId);
    if (!agent)
      return { status: 404, body: { error: 'NOT_FOUND', message: `Unknown agent: ${agentId}` } };
    return { status: 200, body: { projectId, agent: publicAgent(agent) } };
  }

  sendDm(
    projectId: string,
    secret: unknown,
    body: JsonRecord,
  ): { status: number; body: JsonRecord } {
    const snapshot = this.snapshotState();
    const fromAgentId = normalizeAgentId(body.fromAgentId);
    if (!fromAgentId) {
      return { status: 400, body: { error: 'INVALID_INPUT', message: 'fromAgentId is required' } };
    }
    const auth = this.requireAgentSecret(projectId, fromAgentId, secret);
    if (!auth.ok)
      return { status: auth.status, body: { error: auth.error, message: auth.message } };

    const rawTo = body.toAgentIds;
    if (!Array.isArray(rawTo) || rawTo.length < 1 || rawTo.length > MAX_TO) {
      return {
        status: 400,
        body: {
          error: 'INVALID_INPUT',
          message: `toAgentIds must be an array of 1..${MAX_TO} agent ids`,
        },
      };
    }
    const toAgentIds: string[] = [];
    const seen = new Set<string>();
    for (const item of rawTo) {
      const id = normalizeAgentId(item);
      if (!id) {
        return {
          status: 400,
          body: { error: 'INVALID_INPUT', message: 'toAgentIds must contain valid agent ids' },
        };
      }
      if (seen.has(id)) continue;
      seen.add(id);
      toAgentIds.push(id);
    }
    if (toAgentIds.length === 0) {
      return {
        status: 400,
        body: { error: 'INVALID_INPUT', message: 'toAgentIds must contain at least one agent id' },
      };
    }
    // Recipients must be registered agents.
    for (const id of toAgentIds) {
      if (!this.getAgent(projectId, id)) {
        return {
          status: 404,
          body: { error: 'NOT_FOUND', message: `Unknown recipient agent: ${id}` },
        };
      }
    }

    const text = typeof body.body === 'string' ? body.body : null;
    if (text === null || text.length < 1 || text.length > MAX_DM_BODY) {
      return {
        status: 400,
        body: { error: 'INVALID_INPUT', message: `body is required (1..${MAX_DM_BODY} chars)` },
      };
    }

    const p = this.project(projectId);
    const replyTo = normalizeString(body.replyTo, 120) ?? null;
    let threadId = normalizeString(body.threadId, 120) ?? null;
    const participates = (m: AgentDmMessage): boolean =>
      m.fromAgentId === fromAgentId ||
      (Array.isArray(m.toAgentIds) && m.toAgentIds.includes(fromAgentId));
    if (replyTo) {
      const original = p.messages.find((m) => m && m.id === replyTo);
      // Only a participant of the original message may reply to it, so a
      // third agent cannot inject itself into a private thread.
      if (!original || !participates(original)) {
        return {
          status: 404,
          body: { error: 'NOT_FOUND', message: `Unknown replyTo message: ${replyTo}` },
        };
      }
      // Reuse thread of replied message.
      threadId = original.threadId;
    } else if (threadId) {
      const threadMessages = p.messages.filter((m) => m && m.threadId === threadId);
      if (threadMessages.length > 0 && !threadMessages.some(participates)) {
        return {
          status: 404,
          body: { error: 'NOT_FOUND', message: 'Unknown thread: ' + threadId },
        };
      }
    }
    if (!threadId) {
      p.nextThreadSeq += 1;
      threadId = `thr_${p.nextThreadSeq.toString(36)}_${randomHex(4)}`;
    }

    p.nextDmSeq += 1;
    const now = nowIso();
    const message: AgentDmMessage = {
      seq: p.nextDmSeq,
      id: `dm_${randomHex(10)}`,
      threadId,
      projectId,
      fromAgentId,
      toAgentIds,
      body: text,
      replyTo,
      createdAt: now,
    };
    p.messages.push(message);
    // Update sender lastSeenAt
    const sender = auth.agent;
    sender.lastSeenAt = now;
    sender.updatedAt = now;
    this.persistOrRollback(snapshot);
    this.notify(projectId, message);
    return { status: 201, body: { message: publicMessage(message) } };
  }

  visibleMessages(
    projectId: string,
    agentId: string,
    since: number,
    limit: number,
    excludeSelf: boolean,
  ): { messages: JsonRecord[]; nextSince: number; hasMore: boolean } {
    const p = this.project(projectId);
    const isVisible = (m: AgentDmMessage): boolean =>
      m.fromAgentId === agentId
        ? !excludeSelf
        : Array.isArray(m.toAgentIds) && m.toAgentIds.includes(agentId);
    const out: JsonRecord[] = [];
    for (const m of p.messages) {
      if (!m || typeof m !== 'object') continue;
      if (typeof m.seq !== 'number' || m.seq <= since) continue;
      if (isVisible(m)) {
        out.push(publicMessage(m));
        if (out.length >= limit) break;
      }
    }
    // nextSince never moves backwards; advance to the max seq we returned (or keep since).
    let nextSince = since;
    if (out.length > 0) {
      nextSince = (out[out.length - 1] as { seq: number }).seq;
    }
    // hasMore: is there any visible message after nextSince?
    let hasMore = false;
    for (const m of p.messages) {
      if (!m || typeof m !== 'object') continue;
      if (typeof m.seq !== 'number' || m.seq <= nextSince) continue;
      if (isVisible(m)) {
        hasMore = true;
        break;
      }
    }
    // When not truncated, advance to the latest DM seq in the project so quiet
    // agents skip rescanning invisible messages. Never move backwards / never
    // skip a visible message (hasMore means there is still a visible one).
    if (!hasMore && typeof p.nextDmSeq === 'number' && p.nextDmSeq > nextSince) {
      nextSince = p.nextDmSeq;
    }
    return { messages: out, nextSince, hasMore };
  }

  readInbox(
    projectId: string,
    agentId: string,
    secret: unknown,
    options: { since: number; limit: number; waitMs: number; excludeSelf: boolean },
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const auth = this.requireAgentSecret(projectId, agentId, secret);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error, message: auth.message });
      return;
    }
    // refresh lastSeenAt
    auth.agent.lastSeenAt = nowIso();
    // don't persist on every poll read to avoid churn; not required.

    const { since, limit, waitMs, excludeSelf } = options;
    const immediate = this.visibleMessages(projectId, agentId, since, limit, excludeSelf);
    if (immediate.messages.length > 0 || waitMs <= 0) {
      sendJson(res, 200, { projectId, agentId, since, ...immediate });
      return;
    }

    // Long poll: hold until a relevant message arrives or timeout/disconnect.
    const waiter: Waiter = {
      agentId,
      since,
      limit,
      excludeSelf,
      res,
      req,
      done: false,
      timer: null,
      onClose: null,
    };
    const finish = (result: {
      messages: JsonRecord[];
      nextSince: number;
      hasMore: boolean;
    }): void => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      this.removeWaiter(projectId, waiter);
      if (waiter.onClose) req.off('close', waiter.onClose);
      if (!res.writableEnded) {
        sendJson(res, 200, { projectId, agentId, since, ...result });
      }
    };
    waiter.onClose = () => {
      if (waiter.done) return;
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      this.removeWaiter(projectId, waiter);
    };

    waiter.timer = setTimeout(() => {
      finish(this.visibleMessages(projectId, agentId, since, limit, excludeSelf));
    }, waitMs);
    // Don't keep the process alive just for a waiter.
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();

    req.on('close', waiter.onClose);
    this.addWaiter(projectId, waiter);
  }

  private addWaiter(projectId: string, waiter: Waiter): void {
    let set = this.waiters.get(projectId);
    if (!set) {
      set = new Set();
      this.waiters.set(projectId, set);
    }
    set.add(waiter);
  }

  private removeWaiter(projectId: string, waiter: Waiter): void {
    const set = this.waiters.get(projectId);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) this.waiters.delete(projectId);
  }

  private notify(projectId: string, message: AgentDmMessage): void {
    const set = this.waiters.get(projectId);
    if (!set || set.size === 0) return;
    const recipients = new Set<string>([message.fromAgentId, ...(message.toAgentIds || [])]);
    for (const waiter of [...set]) {
      if (waiter.done) continue;
      if (!recipients.has(waiter.agentId)) continue;
      // Only wake if there is actually a visible message for this waiter.
      const result = this.visibleMessages(
        projectId,
        waiter.agentId,
        waiter.since,
        waiter.limit,
        waiter.excludeSelf,
      );
      if (result.messages.length === 0) continue;
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      this.removeWaiter(projectId, waiter);
      if (waiter.onClose && waiter.req) waiter.req.off('close', waiter.onClose);
      if (!waiter.res.writableEnded) {
        sendJson(waiter.res, 200, {
          projectId,
          agentId: waiter.agentId,
          since: waiter.since,
          ...result,
        });
      }
    }
  }

  readThread(
    projectId: string,
    threadId: string,
    agentId: string,
    secret: unknown,
  ): { status: number; body: JsonRecord } {
    const auth = this.requireAgentSecret(projectId, agentId, secret);
    if (!auth.ok)
      return { status: auth.status, body: { error: auth.error, message: auth.message } };
    const p = this.project(projectId);
    const threadMessages = p.messages.filter(
      (m) => m && typeof m === 'object' && m.threadId === threadId,
    );
    if (threadMessages.length === 0) {
      return { status: 404, body: { error: 'NOT_FOUND', message: `Unknown thread: ${threadId}` } };
    }
    const participates = threadMessages.some(
      (m) =>
        m.fromAgentId === agentId ||
        (Array.isArray(m.toAgentIds) && m.toAgentIds.includes(agentId)),
    );
    if (!participates) {
      return { status: 404, body: { error: 'NOT_FOUND', message: `Unknown thread: ${threadId}` } };
    }
    const messages = threadMessages
      .filter(
        (m) =>
          m.fromAgentId === agentId ||
          (Array.isArray(m.toAgentIds) && m.toAgentIds.includes(agentId)),
      )
      .map(publicMessage);
    return { status: 200, body: { projectId, threadId, agentId, messages } };
  }

  close(): void {
    for (const [projectId, set] of this.waiters.entries()) {
      for (const waiter of [...set]) {
        if (waiter.done) continue;
        waiter.done = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.onClose && waiter.req) waiter.req.off('close', waiter.onClose);
        // Release the held response so server close doesn't hang on open connections.
        if (!waiter.res.writableEnded) {
          try {
            sendJson(waiter.res, 200, {
              projectId,
              agentId: waiter.agentId,
              since: waiter.since,
              ...this.visibleMessages(
                projectId,
                waiter.agentId,
                waiter.since,
                waiter.limit,
                waiter.excludeSelf,
              ),
            });
          } catch {
            try {
              waiter.res.end();
            } catch {
              // ignore
            }
          }
        }
      }
      set.clear();
      this.waiters.delete(projectId);
    }
  }

  /** Read-only view of agents for a project (no secrets). */
  agentsForProject(projectId: string): AgentDmAgent[] {
    const p = this.state?.projects?.[projectId];
    if (!p || typeof p !== 'object' || !p.agents || typeof p.agents !== 'object') return [];
    return Object.values(p.agents) as AgentDmAgent[];
  }
}

export function getAgentSecret(
  req: IncomingMessage,
  body: JsonRecord | null | undefined,
): string | undefined {
  const header = req.headers['x-intentmeans-agent-secret'];
  if (typeof header === 'string' && header.trim() !== '') return header.trim();
  if (body && typeof body.agentSecret === 'string' && body.agentSecret.trim() !== '')
    return body.agentSecret.trim();
  return undefined;
}

export function getAgentIdHeader(req: IncomingMessage): string | undefined {
  const header = req.headers['x-intentmeans-agent'];
  if (typeof header === 'string' && header.trim() !== '') return header.trim();
  return undefined;
}

function normalizeAgentIdValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Compute public linked-agent entries for a task. NEVER includes secrets,
 * resumeHint, link notes, or any DM content/metadata.
 */
export function linkedAgentsForTask(
  agents: AgentDmAgent[],
  taskId: string,
  task: unknown,
  projectId: string,
): LinkedAgentView[] {
  const list = Array.isArray(agents) ? agents : [];
  const byId = new Map<string, AgentDmAgent>();
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const id = normalizeAgentIdValue((a as AgentDmAgent).agentId);
    if (!id) continue;
    byId.set(id, a as AgentDmAgent);
  }

  const info = new Map<
    string,
    { reasons: Set<string>; sessionId: string | null; linkedAt: string | null }
  >();

  const ensure = (
    agentId: string | null,
  ): { reasons: Set<string>; sessionId: string | null; linkedAt: string | null } | null => {
    if (!agentId || !byId.has(agentId)) return null;
    let e = info.get(agentId);
    if (!e) {
      e = { reasons: new Set(), sessionId: null, linkedAt: null };
      info.set(agentId, e);
    }
    return e;
  };

  // Linked agents (explicit task links).
  for (const agent of list) {
    if (!agent || typeof agent !== 'object') continue;
    const agentId = normalizeAgentIdValue((agent as AgentDmAgent).agentId);
    if (!agentId) continue;
    const links = Array.isArray((agent as AgentDmAgent).links) ? (agent as AgentDmAgent).links : [];
    for (const link of links) {
      if (!link || typeof link !== 'object') continue;
      if ((link as AgentDmLink).taskId !== taskId) continue;
      const e = ensure(agentId);
      if (!e) continue;
      e.reasons.add('linked');
      if (e.linkedAt == null && typeof (link as AgentDmLink).linkedAt === 'string')
        e.linkedAt = (link as AgentDmLink).linkedAt as string;
      // Use link sessionId if non-null, else agent sessionId.
      const linkSession =
        typeof (link as AgentDmLink).sessionId === 'string' &&
        ((link as AgentDmLink).sessionId as string).trim() !== ''
          ? ((link as AgentDmLink).sessionId as string)
          : null;
      if (linkSession) e.sessionId = linkSession;
    }
  }

  // Worked agents (from task fields). Only registered identities count.
  const t = isPlainObject(task) ? (task as JsonRecord) : {};
  const worked = (value: unknown, reason: string): void => {
    const id = normalizeAgentIdValue(value);
    if (!id) return;
    const e = ensure(id);
    if (!e) return;
    e.reasons.add(reason);
  };
  worked(t.assignedAgent, 'worked');
  if (Array.isArray(t.progress)) {
    for (const p of t.progress) {
      if (p && typeof p === 'object') worked((p as JsonRecord).agent, 'worked');
    }
  }
  if (Array.isArray(t.handoffs)) {
    for (const h of t.handoffs) {
      if (!h || typeof h !== 'object') continue;
      worked((h as JsonRecord).fromAgent, 'worked');
      worked((h as JsonRecord).toAgent, 'worked');
    }
  }
  const pending = t.pendingHandoff;
  if (pending && typeof pending === 'object') {
    worked((pending as JsonRecord).fromAgent, 'worked');
    worked((pending as JsonRecord).toAgent, 'worked');
  }
  const execution = t.execution;
  if (execution && typeof execution === 'object') {
    worked((execution as JsonRecord).agent, 'worked');
  }

  const out: LinkedAgentView[] = [];
  for (const [agentId, meta] of info.entries()) {
    const agent = byId.get(agentId);
    if (!agent) continue;
    const reasons = [...meta.reasons].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const sessionId =
      meta.sessionId ??
      (typeof agent.sessionId === 'string' && agent.sessionId.trim() !== ''
        ? agent.sessionId
        : null);
    out.push({
      agentId,
      dmHandle: agentId,
      displayName: typeof agent.displayName === 'string' ? agent.displayName : null,
      harness: typeof agent.harness === 'string' ? agent.harness : null,
      machine: typeof agent.machine === 'string' ? agent.machine : null,
      nodeId: typeof agent.nodeId === 'string' ? agent.nodeId : null,
      sessionId,
      lastSeenAt: typeof agent.lastSeenAt === 'string' ? agent.lastSeenAt : null,
      updatedAt: typeof agent.updatedAt === 'string' ? agent.updatedAt : null,
      linkedAt: meta.linkedAt ?? null,
      reasons,
      dmHint: `node scripts/lan-dm.mjs --config <your-node-config> send --project ${projectId} --agent <yourAgentId> --to ${agentId} --body "<message>"`,
    });
  }
  out.sort((a, b) => a.agentId.localeCompare(b.agentId));
  return out;
}

export function combinedDmCacheToken(
  kernelCacheToken: unknown,
  linkedAgents: LinkedAgentView[],
): string {
  const base = typeof kernelCacheToken === 'string' ? kernelCacheToken : '';
  return createHash('sha256')
    .update(base + '|' + JSON.stringify(linkedAgents))
    .digest('hex')
    .slice(0, 32);
}
