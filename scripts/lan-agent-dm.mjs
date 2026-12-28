/**
 * Persistent agent identities and private direct messages for the IntentMeans
 * LAN coordinator.
 *
 * Attached to a running LanTeamServer via attachAgentDm(server, { dataDir }).
 * It wraps the server's existing HTTP request listener so existing routes keep
 * their exact behavior while the new /api/lan/projects/:p/agents* and
 * /api/lan/projects/:p/dm* routes are handled here.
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
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_DM_BODY = 4000;
const MAX_TO = 8;
const MAX_WAIT_MS = 20_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const AGENT_ID_RE = /^[A-Za-z0-9._:@-]{1,120}$/;

function nowIso() {
  return new Date().toISOString();
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function randomHex(bytes = 12) {
  return randomBytes(bytes).toString('hex');
}

function randomToken() {
  return `imsec_${randomBytes(32).toString('hex')}`;
}

function safeEqualHex(a, b) {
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

function sendJson(res, status, body) {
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

function sendError(res, status, error, message) {
  sendJson(res, status, { error, message });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function normalizeString(value, maxLen = 500) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function parseSince(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function parseLimit(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

function parseWaitMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(MAX_WAIT_MS, Math.floor(n));
}

function loadJsonFile(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Load the DM store. Unlike lan-state reads, a corrupt store must never be
 * silently replaced by an empty one: the next write would erase every agent
 * identity and private message. Fail loudly instead.
 */
function loadDmStoreFile(filePath) {
  if (!existsSync(filePath)) return { version: 1, projects: {} };
  let parsed;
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
  return parsed;
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${randomHex(4)}`);
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`, null, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // best effort
  }
}

class LanStateAuth {
  constructor(dataDir) {
    this.statePath = path.join(dataDir, 'lan-state.json');
    this.mtimeMs = -1;
    this.ownerHash = '';
    this.nodeHashToId = new Map(); // hash -> nodeId (non-revoked)
    this.projectIds = new Set();
  }

  refresh() {
    let st;
    try {
      st = statSync(this.statePath);
    } catch {
      this.mtimeMs = -1;
      this.ownerHash = '';
      this.nodeHashToId = new Map();
      this.projectIds = new Set();
      return;
    }
    if (st.mtimeMs === this.mtimeMs) return;
    const state = loadJsonFile(this.statePath, null);
    this.mtimeMs = st.mtimeMs;
    const ownerHash =
      typeof state?.ownerTokenHash === 'string' ? state.ownerTokenHash.toLowerCase() : '';
    this.ownerHash = ownerHash;
    const map = new Map();
    const nodes = Array.isArray(state?.nodes) ? state.nodes : [];
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.revoked === true) continue;
      const h = typeof node.tokenHash === 'string' ? node.tokenHash.toLowerCase() : '';
      const id = typeof node.nodeId === 'string' ? node.nodeId : null;
      if (h && id) map.set(h, id);
    }
    this.nodeHashToId = map;
    const projects = new Set();
    const rawProjects = Array.isArray(state?.projects) ? state.projects : [];
    for (const p of rawProjects) {
      if (p && typeof p === 'object' && typeof p.id === 'string' && p.id) {
        projects.add(p.id);
      }
    }
    if (projects.size === 0 && state?.projects && isPlainObject(state.projects)) {
      for (const key of Object.keys(state.projects)) projects.add(key);
    }
    this.projectIds = projects;
  }

  authenticate(req) {
    this.refresh();
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match?.[1]?.trim()) return null;
    const presentedHash = sha256Hex(match[1].trim());
    if (this.ownerHash && safeEqualHex(presentedHash, this.ownerHash)) {
      return { role: 'owner', nodeId: 'owner' };
    }
    for (const [h, nodeId] of this.nodeHashToId.entries()) {
      if (safeEqualHex(presentedHash, h)) {
        return { role: 'node', nodeId };
      }
    }
    return null;
  }

  hasProject(projectId) {
    this.refresh();
    return this.projectIds.has(projectId);
  }
}

function emptyProjectState() {
  return { nextDmSeq: 0, nextThreadSeq: 0, agents: {}, messages: [] };
}

function normalizeAgentId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!AGENT_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeTaskId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 200) return null;
  return trimmed;
}

function normalizeTaskIds(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const id = normalizeTaskId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function publicAgent(agent) {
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

function publicMessage(message) {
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

class AgentDmStore {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'agent-dm.json');
    this.state = loadDmStoreFile(this.filePath);
    this.waiters = new Map(); // projectId -> Set(waiter)
  }

  persist() {
    writeJsonAtomic(this.filePath, this.state);
  }

  project(projectId) {
    if (!isPlainObject(this.state.projects[projectId])) {
      this.state.projects[projectId] = emptyProjectState();
    }
    const p = this.state.projects[projectId];
    if (!isPlainObject(p.agents)) p.agents = {};
    if (!Array.isArray(p.messages)) p.messages = [];
    if (typeof p.nextDmSeq !== 'number') p.nextDmSeq = 0;
    if (typeof p.nextThreadSeq !== 'number') p.nextThreadSeq = 0;
    return p;
  }

  getAgent(projectId, agentId) {
    const p = this.project(projectId);
    const agent = p.agents[agentId];
    return isPlainObject(agent) ? agent : null;
  }

  requireAgentSecret(projectId, agentId, providedSecret) {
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

  upsertLinks(agent, taskIds, sessionId, note) {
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

  register(projectId, principal, body) {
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
    const p = this.project(projectId);
    const existing = isPlainObject(p.agents[agentId]) ? p.agents[agentId] : null;
    const now = nowIso();
    const sessionId = body.sessionId === null ? null : normalizeString(body.sessionId, 200);
    const harness = body.harness === null ? null : normalizeString(body.harness, 120);
    const machine = body.machine === null ? null : normalizeString(body.machine, 120);
    const resumeHint = body.resumeHint === null ? null : normalizeString(body.resumeHint, 4000);
    const displayName = body.displayName === null ? null : normalizeString(body.displayName, 200);
    const taskIds = normalizeTaskIds(body.taskIds);

    if (!existing) {
      const secret = randomToken();
      const agent = {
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
      this.persist();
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
    this.persist();
    return {
      status: 200,
      body: {
        created: false,
        agent: publicAgent(agent),
      },
    };
  }

  linkTask(projectId, agentId, secret, body) {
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
    this.persist();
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

  listAgents(projectId, taskIdFilter) {
    const p = this.project(projectId);
    const agents = Object.values(p.agents).filter(isPlainObject);
    const filtered = taskIdFilter
      ? agents.filter(
          (a) => Array.isArray(a.links) && a.links.some((l) => l && l.taskId === taskIdFilter),
        )
      : agents;
    filtered.sort((a, b) => String(a.agentId).localeCompare(String(b.agentId)));
    return { status: 200, body: { projectId, agents: filtered.map(publicAgent) } };
  }

  getAgentPublic(projectId, agentId) {
    const agent = this.getAgent(projectId, agentId);
    if (!agent)
      return { status: 404, body: { error: 'NOT_FOUND', message: `Unknown agent: ${agentId}` } };
    return { status: 200, body: { projectId, agent: publicAgent(agent) } };
  }

  sendDm(projectId, secret, body) {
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
    const toAgentIds = [];
    const seen = new Set();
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
    const participates = (m) =>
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
    const message = {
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
    this.persist();
    this.notify(projectId, message);
    return { status: 201, body: { message: publicMessage(message) } };
  }

  visibleMessages(projectId, agentId, since, limit) {
    const p = this.project(projectId);
    const out = [];
    for (const m of p.messages) {
      if (!m || typeof m !== 'object') continue;
      if (typeof m.seq !== 'number' || m.seq <= since) continue;
      if (
        m.fromAgentId === agentId ||
        (Array.isArray(m.toAgentIds) && m.toAgentIds.includes(agentId))
      ) {
        out.push(publicMessage(m));
        if (out.length >= limit) break;
      }
    }
    // nextSince never moves backwards; advance to the max seq we returned (or keep since).
    let nextSince = since;
    if (out.length > 0) {
      nextSince = out[out.length - 1].seq;
    }
    // hasMore: is there any visible message after nextSince?
    let hasMore = false;
    for (const m of p.messages) {
      if (!m || typeof m !== 'object') continue;
      if (typeof m.seq !== 'number' || m.seq <= nextSince) continue;
      if (
        m.fromAgentId === agentId ||
        (Array.isArray(m.toAgentIds) && m.toAgentIds.includes(agentId))
      ) {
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

  readInbox(projectId, agentId, secret, { since, limit, waitMs }, req, res) {
    const auth = this.requireAgentSecret(projectId, agentId, secret);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error, message: auth.message });
      return;
    }
    // refresh lastSeenAt
    auth.agent.lastSeenAt = nowIso();
    // don't persist on every poll read to avoid churn; not required.

    const immediate = this.visibleMessages(projectId, agentId, since, limit);
    if (immediate.messages.length > 0 || waitMs <= 0) {
      sendJson(res, 200, { projectId, agentId, since, ...immediate });
      return;
    }

    // Long poll: hold until a relevant message arrives or timeout/disconnect.
    const waiter = { agentId, since, limit, res, req, done: false, timer: null, onClose: null };
    const finish = (result) => {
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
      finish(this.visibleMessages(projectId, agentId, since, limit));
    }, waitMs);
    // Don't keep the process alive just for a waiter.
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();

    req.on('close', waiter.onClose);
    this.addWaiter(projectId, waiter);
  }

  addWaiter(projectId, waiter) {
    let set = this.waiters.get(projectId);
    if (!set) {
      set = new Set();
      this.waiters.set(projectId, set);
    }
    set.add(waiter);
  }

  removeWaiter(projectId, waiter) {
    const set = this.waiters.get(projectId);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) this.waiters.delete(projectId);
  }

  notify(projectId, message) {
    const set = this.waiters.get(projectId);
    if (!set || set.size === 0) return;
    const recipients = new Set([message.fromAgentId, ...(message.toAgentIds || [])]);
    for (const waiter of [...set]) {
      if (waiter.done) continue;
      if (!recipients.has(waiter.agentId)) continue;
      // Only wake if there is actually a visible message for this waiter.
      const result = this.visibleMessages(projectId, waiter.agentId, waiter.since, waiter.limit);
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

  readThread(projectId, threadId, agentId, secret) {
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
}

function getAgentSecret(req, body) {
  const header = req.headers['x-intentmeans-agent-secret'];
  if (typeof header === 'string' && header.trim() !== '') return header.trim();
  if (body && typeof body.agentSecret === 'string' && body.agentSecret.trim() !== '')
    return body.agentSecret.trim();
  return undefined;
}

function getAgentIdHeader(req) {
  const header = req.headers['x-intentmeans-agent'];
  if (typeof header === 'string' && header.trim() !== '') return header.trim();
  return undefined;
}

// --- Task-context / handoff augmentation helpers (no DM content, no secrets) ---

async function readBodyBuffer(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} bytes`);
      err.status = 413;
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function makeReplayReq(req, body) {
  const r = new Readable({ read() {} });
  r.push(body);
  r.push(null);
  r.method = req.method;
  r.url = req.url;
  r.headers = req.headers;
  r.httpVersion = req.httpVersion;
  r.httpVersionMajor = req.httpVersionMajor;
  r.httpVersionMinor = req.httpVersionMinor;
  r.socket = req.socket;
  r.connection = req.connection;
  r.ip = req.ip;
  return r;
}

function captureResponse() {
  const chunks = [];
  const headers = new Map();
  let statusCode = 200;
  let statusMessage = '';
  const cap = {
    headersSent: false,
    writableEnded: false,
    statusCode: 200,
    statusMessage: '',
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
    removeHeader(k) {
      headers.delete(String(k).toLowerCase());
    },
    writeHead(code, msg, hdrs) {
      statusCode = code;
      cap.statusCode = code;
      if (typeof msg === 'object' && msg !== null) {
        hdrs = msg;
        statusMessage = '';
        cap.statusMessage = '';
      } else {
        statusMessage = typeof msg === 'string' ? msg : '';
        cap.statusMessage = statusMessage;
      }
      if (hdrs && typeof hdrs === 'object') {
        for (const [k, v] of Object.entries(hdrs)) headers.set(String(k).toLowerCase(), v);
      }
    },
    write(chunk, _enc, cb) {
      if (chunk !== undefined && chunk !== null)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (typeof cb === 'function') cb();
      return true;
    },
    end(chunk, _enc, cb) {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
      }
      if (chunk !== undefined && chunk !== null)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      this.writableEnded = true;
      if (typeof cb === 'function') cb();
    },
    result() {
      const code = typeof cap.statusCode === 'number' ? cap.statusCode : statusCode;
      const msg = typeof cap.statusMessage === 'string' ? cap.statusMessage : statusMessage;
      return { statusCode: code, statusMessage: msg, headers, body: Buffer.concat(chunks) };
    },
  };
  return cap;
}

function waitForEnd(captured, timeoutMs = 10000) {
  if (captured.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (captured.writableEnded) return resolve();
      if (Date.now() - started > timeoutMs) return resolve();
      setTimeout(tick, 5);
    };
    tick();
  });
}

function forwardCaptured(realRes, captured) {
  if (realRes.headersSent || realRes.writableEnded) return;
  const { statusCode, statusMessage, headers, body } = captured.result();
  const hdrsObj = {};
  for (const [k, v] of headers.entries()) {
    if (k === 'content-length') continue;
    hdrsObj[k] = v;
  }
  hdrsObj['content-length'] = body.length;
  if (typeof realRes.writeHead === 'function') {
    try {
      realRes.writeHead(statusCode, statusMessage || undefined, hdrsObj);
    } catch {
      realRes.statusCode = statusCode;
      if (statusMessage) realRes.statusMessage = statusMessage;
      for (const [k, v] of Object.entries(hdrsObj)) realRes.setHeader(k, v);
    }
  } else {
    realRes.statusCode = statusCode;
    if (statusMessage) realRes.statusMessage = statusMessage;
    for (const [k, v] of Object.entries(hdrsObj)) realRes.setHeader(k, v);
  }
  realRes.end(body);
}

function parseTaskContextOrHandoffRoute(urlPath, method) {
  // Match /api/(lan|v1)/projects/:projectId/tasks/:taskId/(context|handoff)
  const m = /^\/api\/(lan|v1)\/projects\/([^/]+)\/tasks\/([^/]+)\/(context|handoff)$/.exec(urlPath);
  if (!m) return null;
  let projectId;
  let taskId;
  try {
    projectId = decodeURIComponent(m[2]);
    taskId = decodeURIComponent(m[3]);
  } catch {
    projectId = m[2];
    taskId = m[3];
  }
  const kind = m[4];
  if (kind === 'context' && method === 'GET') {
    return { kind: 'context', projectId, taskId };
  }
  if (kind === 'handoff' && method === 'POST') {
    return { kind: 'handoff', projectId, taskId };
  }
  return null;
}

function normalizeAgentIdValue(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Compute public linked-agent entries for a task. NEVER includes secrets,
 * resumeHint, link notes, or any DM content/metadata.
 */
function linkedAgentsForTask(agents, taskId, task, projectId) {
  const list = Array.isArray(agents) ? agents : [];
  const byId = new Map();
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const id = normalizeAgentIdValue(a.agentId);
    if (!id) continue;
    byId.set(id, a);
  }

  // Collect reasons and session hints per agentId (only for registered agents).
  const info = new Map(); // agentId -> { reasons:Set, sessionId:string|null, linkedAt:string|null }

  const ensure = (agentId) => {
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
    const agentId = normalizeAgentIdValue(agent.agentId);
    if (!agentId) continue;
    const links = Array.isArray(agent.links) ? agent.links : [];
    for (const link of links) {
      if (!link || typeof link !== 'object') continue;
      if (link.taskId !== taskId) continue;
      const e = ensure(agentId);
      if (!e) continue;
      e.reasons.add('linked');
      if (e.linkedAt == null && typeof link.linkedAt === 'string') e.linkedAt = link.linkedAt;
      // Use link sessionId if non-null, else agent sessionId.
      const linkSession =
        typeof link.sessionId === 'string' && link.sessionId.trim() !== '' ? link.sessionId : null;
      if (linkSession) e.sessionId = linkSession;
    }
  }

  // Worked agents (from task fields). Only registered identities count.
  const t = task && typeof task === 'object' ? task : {};
  const worked = (value, reason) => {
    const id = normalizeAgentIdValue(value);
    if (!id) return;
    const e = ensure(id);
    if (!e) return;
    e.reasons.add(reason);
  };
  worked(t.assignedAgent, 'worked');
  if (Array.isArray(t.progress)) {
    for (const p of t.progress) {
      if (p && typeof p === 'object') worked(p.agent, 'worked');
    }
  }
  if (Array.isArray(t.handoffs)) {
    for (const h of t.handoffs) {
      if (!h || typeof h !== 'object') continue;
      worked(h.fromAgent, 'worked');
      worked(h.toAgent, 'worked');
    }
  }
  const pending = t.pendingHandoff;
  if (pending && typeof pending === 'object') {
    worked(pending.fromAgent, 'worked');
    worked(pending.toAgent, 'worked');
  }
  const execution = t.execution;
  if (execution && typeof execution === 'object') {
    worked(execution.agent, 'worked');
  }

  const out = [];
  for (const [agentId, meta] of info.entries()) {
    const agent = byId.get(agentId);
    if (!agent) continue;
    const reasons = [...meta.reasons].sort();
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

function combinedDmCacheToken(kernelCacheToken, linkedAgents) {
  const base = typeof kernelCacheToken === 'string' ? kernelCacheToken : '';
  return createHash('sha256')
    .update(base + '|' + JSON.stringify(linkedAgents))
    .digest('hex')
    .slice(0, 32);
}

function stripCacheTokenFromReq(reqUrl) {
  const url = new URL(reqUrl, 'http://127.0.0.1');
  url.searchParams.delete('cacheToken');
  url.searchParams.delete('ifNoneMatch');
  return url.pathname + (url.search ? url.search : '');
}

function cloneHeadersWithoutIfNoneMatch(headers) {
  const out = { ...(headers || {}) };
  delete out['if-none-match'];
  delete out['if-none-match'.toLowerCase()];
  // Node lowercases incoming headers, but be safe.
  for (const k of Object.keys(out)) {
    if (k.toLowerCase() === 'if-none-match') delete out[k];
  }
  return out;
}

function parseDmRoute(urlPath) {
  // /api/lan/projects/:projectId/...
  const prefix = '/api/lan/projects/';
  if (!urlPath.startsWith(prefix)) return null;
  const rest = urlPath.slice(prefix.length);
  const parts = rest
    .split('/')
    .filter((p) => p.length > 0)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  if (parts.length < 2) return null;
  const projectId = parts[0];
  const section = parts[1];
  if (section === 'agents') {
    // /api/lan/projects/:p/agents
    if (parts.length === 2) return { kind: 'agents_list', projectId };
    if (parts.length === 3 && parts[2] === 'register')
      return { kind: 'agents_register', projectId };
    if (parts.length === 3) return { kind: 'agents_get', projectId, agentId: parts[2] };
    if (parts.length === 4 && parts[3] === 'links')
      return { kind: 'agents_link', projectId, agentId: parts[2] };
    return null;
  }
  if (section === 'dm') {
    // /api/lan/projects/:p/dm
    if (parts.length === 2) return { kind: 'dm_send', projectId };
    if (parts.length === 3 && parts[2] === 'inbox') return { kind: 'dm_inbox', projectId };
    if (parts.length === 4 && parts[2] === 'threads')
      return { kind: 'dm_thread', projectId, threadId: parts[3] };
    return null;
  }
  return null;
}

async function handleAugmentedRoute(
  route,
  req,
  res,
  rawUrl,
  url,
  originalListeners,
  httpServer,
  store,
) {
  const method = (req.method || 'GET').toUpperCase();
  const originalSearch = url.searchParams;
  const clientTokenRaw =
    originalSearch.get('cacheToken') ??
    originalSearch.get('ifNoneMatch') ??
    req.headers['if-none-match'];
  const clientToken =
    typeof clientTokenRaw === 'string' && clientTokenRaw.trim() !== ''
      ? clientTokenRaw
          .replace(/^W\/"|"$/g, '')
          .replace(/^"|"$/g, '')
          .trim()
      : null;

  let body = Buffer.alloc(0);
  if (method !== 'GET' && method !== 'HEAD') {
    body = await readBodyBuffer(req);
  }

  // For context GET, strip cache token so kernel returns full body (we own caching).
  let replayUrl = rawUrl;
  let replayHeaders = req.headers;
  if (route.kind === 'context' && clientToken) {
    replayUrl = stripCacheTokenFromReq(rawUrl);
    replayHeaders = cloneHeadersWithoutIfNoneMatch(req.headers);
  }

  const replayReq = makeReplayReq(req, body);
  replayReq.url = replayUrl;
  replayReq.headers = replayHeaders;

  const captured = captureResponse();
  for (const l of originalListeners) l.call(httpServer, replayReq, captured);
  await waitForEnd(captured);

  const cap = captured.result();
  const ct = String(cap.headers.get('content-type') || '').toLowerCase();
  const isJson = ct.includes('application/json');
  if (cap.statusCode !== 200 || !isJson) {
    forwardCaptured(res, captured);
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(cap.body.toString('utf8'));
  } catch {
    forwardCaptured(res, captured);
    return;
  }
  if (!isPlainObject(parsed)) {
    forwardCaptured(res, captured);
    return;
  }

  try {
    if (route.kind === 'context') {
      augmentContextResponse(parsed, route, store, clientToken);
    } else if (route.kind === 'handoff') {
      augmentHandoffResponse(parsed, route, store);
    } else {
      forwardCaptured(res, captured);
      return;
    }
  } catch {
    // Never break context/handoff on augmentation failure.
    forwardCaptured(res, captured);
    return;
  }

  // Send augmented response. Drop etag (token is in body); fix content-length.
  const out = Buffer.from(`${JSON.stringify(parsed)}\n`);
  if (res.headersSent || res.writableEnded) return;
  const hdrsObj = {};
  for (const [k, v] of cap.headers.entries()) {
    const lk = k.toLowerCase();
    if (lk === 'content-length' || lk === 'etag') continue;
    hdrsObj[k] = v;
  }
  hdrsObj['content-type'] = 'application/json; charset=utf-8';
  hdrsObj['cache-control'] = 'no-store';
  hdrsObj['content-length'] = out.length;
  const statusCode = cap.statusCode;
  const statusMessage = cap.statusMessage;
  if (typeof res.writeHead === 'function') {
    try {
      res.writeHead(statusCode, statusMessage || undefined, hdrsObj);
    } catch {
      res.statusCode = statusCode;
      if (statusMessage) res.statusMessage = statusMessage;
      for (const [k, v] of Object.entries(hdrsObj)) res.setHeader(k, v);
    }
  } else {
    res.statusCode = statusCode;
    if (statusMessage) res.statusMessage = statusMessage;
    for (const [k, v] of Object.entries(hdrsObj)) res.setHeader(k, v);
  }
  res.end(out);
}

function agentsForProjectReadOnly(store, projectId) {
  const p = store?.state?.projects?.[projectId];
  if (!p || typeof p !== 'object' || !p.agents || typeof p.agents !== 'object') return [];
  return Object.values(p.agents);
}

function augmentContextResponse(parsed, route, store, clientToken) {
  // Kernel should have returned full body because we stripped the token.
  // If it still returned unchanged:true without a task, we cannot compute linked agents safely.
  if (parsed.unchanged === true) {
    // Nothing to augment with; leave as-is.
    return;
  }
  const task =
    parsed.task && typeof parsed.task === 'object' && !Array.isArray(parsed.task)
      ? parsed.task
      : null;
  const agents = agentsForProjectReadOnly(store, route.projectId);
  const linkedAgents = linkedAgentsForTask(agents, route.taskId, task ?? {}, route.projectId);
  const kernelToken =
    typeof parsed.cacheToken === 'string'
      ? parsed.cacheToken
      : typeof parsed.revision === 'string'
        ? parsed.revision
        : '';
  const combinedToken = combinedDmCacheToken(kernelToken, linkedAgents);

  if (clientToken && clientToken === combinedToken) {
    // Client already has this exact context+links view.
    // Return unchanged but include linkedAgents (and keep mission wrapper able to add missionBrief).
    const projectId = typeof parsed.projectId === 'string' ? parsed.projectId : route.projectId;
    const taskId = typeof parsed.taskId === 'string' ? parsed.taskId : route.taskId;
    // Replace body with minimal unchanged shape plus linkedAgents.
    for (const k of Object.keys(parsed)) {
      if (k !== 'projectId' && k !== 'taskId') delete parsed[k];
    }
    parsed.projectId = projectId;
    parsed.taskId = taskId;
    parsed.unchanged = true;
    parsed.cacheToken = combinedToken;
    parsed.revision = combinedToken;
    parsed.linkedAgents = linkedAgents;
    return;
  }

  parsed.linkedAgents = linkedAgents;
  parsed.cacheToken = combinedToken;
  parsed.revision = combinedToken;
  parsed.unchanged = false;
}

function augmentHandoffResponse(parsed, route, store) {
  const task =
    parsed.task && typeof parsed.task === 'object' && !Array.isArray(parsed.task)
      ? parsed.task
      : null;
  const agents = agentsForProjectReadOnly(store, route.projectId);
  const linkedAgents = linkedAgentsForTask(agents, route.taskId, task ?? {}, route.projectId);
  parsed.linkedAgents = linkedAgents;
  if (parsed.handoff && typeof parsed.handoff === 'object' && !Array.isArray(parsed.handoff)) {
    // Response copy only; do not persist.
    parsed.handoff = { ...parsed.handoff, linkedAgents };
  }
}

export function attachAgentDm(server, options = {}) {
  const dataDir = options.dataDir;
  if (typeof dataDir !== 'string' || dataDir === '') {
    throw new Error('attachAgentDm: options.dataDir is required');
  }
  const auth = new LanStateAuth(dataDir);
  const store = new AgentDmStore(dataDir);
  const httpServer = server?.server;
  if (!httpServer || typeof httpServer.listeners !== 'function') {
    throw new Error('attachAgentDm: server.server (HTTP server) is required');
  }

  const originalListeners = httpServer.listeners('request').slice();
  httpServer.removeAllListeners('request');

  httpServer.on('request', (req, res) => {
    (async () => {
      const method = (req.method || 'GET').toUpperCase();
      const rawUrl = req.url || '/';
      let url;
      try {
        url = new URL(rawUrl, 'http://127.0.0.1');
      } catch {
        // fall through to original
        for (const l of originalListeners) l.call(httpServer, req, res);
        return;
      }
      const route = parseDmRoute(url.pathname);
      if (!route) {
        const augmentRoute = parseTaskContextOrHandoffRoute(url.pathname, method);
        if (augmentRoute) {
          await handleAugmentedRoute(
            augmentRoute,
            req,
            res,
            rawUrl,
            url,
            originalListeners,
            httpServer,
            store,
          );
          return;
        }
        for (const l of originalListeners) l.call(httpServer, req, res);
        return;
      }

      // Node token auth required (like coordinator).
      const principal = auth.authenticate(req);
      if (!principal) {
        sendError(res, 401, 'UNAUTHORIZED', 'A valid bearer token is required');
        return;
      }

      // Project must exist.
      if (!auth.hasProject(route.projectId)) {
        sendError(res, 404, 'NOT_FOUND', `Unknown project: ${route.projectId}`);
        return;
      }

      try {
        if (route.kind === 'agents_register') {
          if (method !== 'POST')
            return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
          const body = await readBody(req);
          if (!isPlainObject(body))
            return sendError(res, 400, 'BAD_REQUEST', 'JSON object body required');
          // Allow secret via header too.
          if (typeof body.agentSecret !== 'string') {
            const hs = getAgentSecret(req, null);
            if (hs) body._agentSecret = hs;
          } else {
            body._agentSecret = body.agentSecret;
          }
          const result = store.register(route.projectId, principal, body);
          return sendJson(res, result.status, result.body);
        }

        if (route.kind === 'agents_link') {
          if (method !== 'POST')
            return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
          const body = await readBody(req);
          if (!isPlainObject(body))
            return sendError(res, 400, 'BAD_REQUEST', 'JSON object body required');
          const secret = getAgentSecret(req, body);
          const result = store.linkTask(route.projectId, route.agentId, secret, body);
          return sendJson(res, result.status, result.body);
        }

        if (route.kind === 'agents_list') {
          if (method !== 'GET')
            return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
          const taskId = url.searchParams.get('taskId') || undefined;
          const result = store.listAgents(route.projectId, taskId || undefined);
          return sendJson(res, result.status, result.body);
        }

        if (route.kind === 'agents_get') {
          if (method !== 'GET')
            return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
          const result = store.getAgentPublic(route.projectId, route.agentId);
          return sendJson(res, result.status, result.body);
        }

        if (route.kind === 'dm_send') {
          if (method !== 'POST')
            return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
          const body = await readBody(req);
          if (!isPlainObject(body))
            return sendError(res, 400, 'BAD_REQUEST', 'JSON object body required');
          const secret = getAgentSecret(req, body);
          const result = store.sendDm(route.projectId, secret, body);
          return sendJson(res, result.status, result.body);
        }

        if (route.kind === 'dm_inbox') {
          if (method !== 'GET')
            return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
          const agentId = getAgentIdHeader(req);
          if (!agentId) {
            return sendError(res, 403, 'FORBIDDEN', 'X-IntentMeans-Agent header is required');
          }
          const secret = getAgentSecret(req, null);
          // secret required - checked in store.readInbox but also be explicit
          if (!secret) {
            return sendError(
              res,
              403,
              'FORBIDDEN',
              'X-IntentMeans-Agent-Secret header is required',
            );
          }
          const since = parseSince(url.searchParams.get('since'));
          if (since === null)
            return sendError(res, 400, 'INVALID_INPUT', 'since must be a non-negative integer');
          const limit = parseLimit(url.searchParams.get('limit'));
          if (limit === null)
            return sendError(res, 400, 'INVALID_INPUT', 'limit must be a positive integer');
          const waitMs = parseWaitMs(url.searchParams.get('waitMs'));
          if (waitMs === null)
            return sendError(res, 400, 'INVALID_INPUT', 'waitMs must be a non-negative integer');
          return store.readInbox(
            route.projectId,
            agentId,
            secret,
            { since, limit, waitMs },
            req,
            res,
          );
        }

        if (route.kind === 'dm_thread') {
          if (method !== 'GET')
            return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
          const agentId = getAgentIdHeader(req);
          if (!agentId) {
            return sendError(res, 403, 'FORBIDDEN', 'X-IntentMeans-Agent header is required');
          }
          const secret = getAgentSecret(req, null);
          if (!secret) {
            return sendError(
              res,
              403,
              'FORBIDDEN',
              'X-IntentMeans-Agent-Secret header is required',
            );
          }
          const result = store.readThread(route.projectId, route.threadId, agentId, secret);
          return sendJson(res, result.status, result.body);
        }

        // Should not happen
        for (const l of originalListeners) l.call(httpServer, req, res);
      } catch (err) {
        if (err && typeof err === 'object' && err.status === 413) {
          return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds limit');
        }
        if (err && typeof err === 'object' && err.status === 400) {
          return sendError(res, 400, 'BAD_REQUEST', err.message || 'Bad request');
        }
        return sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
      }
    })().catch(() => {
      if (!res.headersSent) {
        sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  return { store, auth };
}
