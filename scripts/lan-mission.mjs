/**
 * Mission briefs: links LAN tasks to a hierarchy of intents (mission command /
 * commander's intent). Attached to the LAN HTTP server as a request-listener
 * wrapper (same pattern as other server-side wrappers): it handles its own
 * routes, augments task context responses, and default-links newly created
 * tasks. It never modifies approved intent versions or model DB state.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';

const HIERARCHY_VERSION = 1;
const MAX_BRIEF_TEXT = 2500;
const MAX_CONSTRAINTS = 12;
const INTERNAL_HEADER = 'x-im-mission-internal';
// Random per-process value so outside clients cannot set the bypass header.
const INTERNAL_SECRET = randomBytes(24).toString('hex');

function nowIso() {
  return new Date().toISOString();
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value) {
  return typeof value === 'string' ? value : null;
}

function asStringArray(value) {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(value.filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())),
  ];
}

function cleanText(value, max = 4000) {
  if (typeof value !== 'string') return '';
  const t = value.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function readJsonFile(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
    const fd = openSync(tmp, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
    try {
      fsyncSync(openSync(path.dirname(filePath), 'r'));
    } catch {
      /* best effort */
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
}

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(payload));
  res.end(payload);
}

// The details go to the server's own log: an unexpected error can name files or
// queries the caller should not see.
function sendInternalError(res, code, err) {
  console.error(err);
  sendJson(res, 500, { error: code, message: 'Internal server error' });
}

function sendText(res, status, text) {
  if (res.headersSent || res.writableEnded) return;
  const payload = String(text);
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(payload));
  res.end(payload);
}

async function readBodyBuffer(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} bytes`);
      err.statusCode = 413;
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
  return {
    headersSent: false,
    writableEnded: false,
    statusCode: 200,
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
      if (typeof msg === 'object' && msg !== null) {
        hdrs = msg;
        statusMessage = '';
      } else {
        statusMessage = typeof msg === 'string' ? msg : '';
      }
      if (hdrs && typeof hdrs === 'object') {
        for (const [k, v] of Object.entries(hdrs)) headers.set(String(k).toLowerCase(), v);
      }
      this.statusCode = code;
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
      return { statusCode, statusMessage, headers, body: Buffer.concat(chunks) };
    },
  };
}

function forwardCaptured(realRes, captured) {
  if (realRes.headersSent || realRes.writableEnded) return;
  const { statusCode, statusMessage, headers, body } = captured.result();
  realRes.statusCode = statusCode;
  if (statusMessage) realRes.statusMessage = statusMessage;
  for (const [k, v] of headers.entries()) {
    if (k === 'content-length') continue; // will be set correctly below if body present
    realRes.setHeader(k, v);
  }
  realRes.setHeader('content-length', body.length);
  realRes.end(body);
}

function hierarchyPath(dataDir) {
  return path.join(dataDir, 'intent-hierarchy.json');
}

function loadHierarchy(dataDir) {
  const raw = readJsonFile(hierarchyPath(dataDir), null);
  const base = {
    version: HIERARCHY_VERSION,
    approvals: [],
    nodes: {},
    taskLinks: {},
    snapshots: {},
  };
  if (!isRecord(raw)) return base;
  const nodes = isRecord(raw.nodes) ? raw.nodes : {};
  const taskLinks = isRecord(raw.taskLinks) ? raw.taskLinks : {};
  const snapshots = isRecord(raw.snapshots) ? raw.snapshots : {};
  return {
    version: HIERARCHY_VERSION,
    nodes,
    taskLinks,
    snapshots,
    approvals: Array.isArray(raw.approvals) ? raw.approvals : [],
  };
}

function saveHierarchy(dataDir, hierarchy) {
  writeJsonAtomic(hierarchyPath(dataDir), {
    version: HIERARCHY_VERSION,
    approvals: hierarchy.approvals,
    nodes: hierarchy.nodes ?? {},
    taskLinks: hierarchy.taskLinks ?? {},
    snapshots: hierarchy.snapshots ?? {},
  });
}

function normalizeStoredNode(raw, idHint) {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id) ?? asString(idHint);
  if (!id?.trim()) return null;
  const level =
    raw.level === 'company' || raw.level === 'project' || raw.level === 'nested' ? raw.level : null;
  if (!level) return null;
  const title = cleanText(asString(raw.title) ?? id, 200);
  const parentIdRaw = raw.parentId;
  const parentId =
    typeof parentIdRaw === 'string' && parentIdRaw.trim() !== '' ? parentIdRaw.trim() : null;
  const status =
    raw.status === 'approved' ||
    raw.status === 'proposed' ||
    raw.status === 'retired' ||
    raw.status === 'recorded'
      ? raw.status
      : 'proposed';
  const sources = Array.isArray(raw.sources)
    ? raw.sources
        .filter(isRecord)
        .map((s) => ({
          kind: cleanText(asString(s.kind) ?? 'note', 40),
          ref: cleanText(asString(s.ref) ?? '', 500),
          note: cleanText(asString(s.note) ?? '', 500),
        }))
        .filter((s) => s.ref || s.note)
        .slice(0, 50)
    : [];
  return {
    id: id.trim(),
    level,
    title,
    purpose: cleanText(asString(raw.purpose) ?? '', 4000),
    endState: cleanText(asString(raw.endState) ?? '', 4000),
    constraints: asStringArray(raw.constraints).slice(0, 100),
    successCriteria: asStringArray(raw.successCriteria).slice(0, 100),
    parentId,
    projects: asStringArray(raw.projects).slice(0, 100),
    sources,
    status,
    ...(status === 'approved'
      ? { approvedAt: asString(raw.approvedAt), approvedBy: asString(raw.approvedBy) }
      : {}),
    createdAt: asString(raw.createdAt) ?? nowIso(),
    updatedAt: asString(raw.updatedAt) ?? nowIso(),
  };
}

function loadState(dataDir) {
  return readJsonFile(path.join(dataDir, 'lan-state.json'), null);
}

function getAuthInfo(dataDir) {
  const state = loadState(dataDir);
  if (!isRecord(state)) return { ownerTokenHash: null, nodes: [] };
  const ownerTokenHash = typeof state.ownerTokenHash === 'string' ? state.ownerTokenHash : null;
  const nodes = Array.isArray(state.nodes) ? state.nodes : [];
  return { ownerTokenHash, nodes };
}

function authenticate(dataDir, req) {
  const header = req.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S.*)$/i.exec(header.trim());
  if (!match?.[1]?.trim()) return null;
  const presentedHash = sha256Hex(match[1].trim());
  const { ownerTokenHash, nodes } = getAuthInfo(dataDir);
  if (ownerTokenHash && safeEqual(presentedHash, ownerTokenHash)) {
    return { role: 'owner', nodeId: 'owner', isOwner: true };
  }
  for (const node of nodes) {
    if (!isRecord(node)) continue;
    if (node.revoked === true) continue;
    const tokenHash = asString(node.tokenHash);
    if (tokenHash && safeEqual(presentedHash, tokenHash)) {
      return {
        role: asString(node.role) ?? 'agent-worker',
        nodeId: asString(node.nodeId) ?? 'unknown',
      };
    }
  }
  return null;
}

function requireAuth(dataDir, req, res) {
  const principal = authenticate(dataDir, req);
  if (!principal) {
    sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'A valid bearer token is required' });
    return null;
  }
  return principal;
}

function parseUrl(req) {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    return null;
  }
}

function getPathSegments(url) {
  return url.pathname.split('/').filter((s) => s !== '');
}

function isInternal(req) {
  const v = req.headers?.[INTERNAL_HEADER];
  return typeof v === 'string' && safeEqual(v, INTERNAL_SECRET);
}

const DEFAULT_MODEL_MAP = {
  openclinxr: 'prj_openclinxr',
  opencloudxr: 'prj_openclinxr',
  'intent-means': 'prj_intentmeans',
};

function loadModelMap(dataDir) {
  const file = path.join(dataDir, 'model-map.json');
  if (!existsSync(file)) return { ...DEFAULT_MODEL_MAP };
  const raw = readJsonFile(file, null);
  if (!isRecord(raw)) return { ...DEFAULT_MODEL_MAP };
  const entries = isRecord(raw.projects)
    ? raw.projects
    : isRecord(raw.projectModelMap)
      ? raw.projectModelMap
      : raw;
  const out = {};
  for (const [k, v] of Object.entries(entries)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    else if (isRecord(v) && typeof v.modelProjectId === 'string' && v.modelProjectId.trim())
      out[k] = v.modelProjectId.trim();
  }
  return out;
}

function linkKey(projectId, taskId) {
  return `${projectId}::${taskId}`;
}

function loadModelLinks(dataDir) {
  const raw = readJsonFile(path.join(dataDir, 'model-links.json'), null);
  if (!isRecord(raw)) return {};
  const links = isRecord(raw.links) ? raw.links : raw;
  if (!isRecord(links)) return {};
  return links;
}

function getTaskLinks(dataDir, projectId, taskId) {
  const links = loadModelLinks(dataDir);
  const rec = links[linkKey(projectId, taskId)];
  if (!isRecord(rec)) {
    return {
      projectId,
      taskId,
      outcomeIds: [],
      decisionIds: [],
      meansKeys: [],
      evidenceIds: [],
      pullRequests: [],
      codePaths: [],
      intentLabel: null,
    };
  }
  const cleanList = (v) =>
    Array.isArray(v) ? [...new Set(v.filter((e) => typeof e === 'string' && e))] : [];
  return {
    projectId,
    taskId,
    outcomeIds: cleanList(rec.outcomeIds),
    decisionIds: cleanList(rec.decisionIds),
    meansKeys: cleanList(rec.meansKeys),
    evidenceIds: cleanList(rec.evidenceIds),
    pullRequests: cleanList(rec.pullRequests),
    codePaths: cleanList(rec.codePaths),
    intentLabel: typeof rec.intentLabel === 'string' ? rec.intentLabel : null,
  };
}

function _saveModelLinks(dataDir, linksObj) {
  writeJsonAtomic(path.join(dataDir, 'model-links.json'), { version: 1, links: linksObj });
}

function serverBaseUrl(server) {
  if (server?.url) return server.url;
  const addr = server?.server?.address?.();
  if (addr && typeof addr === 'object')
    return `http://${addr.address === '::' ? '127.0.0.1' : addr.address}:${addr.port}`;
  return null;
}

function localRequest(server, dataDir, pathname, options = {}) {
  const { method = 'GET', headers = {}, body = null } = options;
  const base = serverBaseUrl(server);
  if (!base) return Promise.resolve(null);
  const url = new URL(pathname, base);
  return new Promise((resolve) => {
    const done = (status, text) => {
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      resolve({ status, body: parsed });
    };
    if (url.protocol === 'https:') {
      const certPath = path.join(dataDir, 'lan-tls.crt');
      const opts = {
        method,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port,
        path: url.pathname + url.search,
        headers,
      };
      if (existsSync(certPath)) opts.ca = readFileSync(certPath);
      else opts.rejectUnauthorized = false;
      const r = https.request(opts, (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => done(resp.statusCode, Buffer.concat(chunks).toString('utf8')));
      });
      r.on('error', () => resolve(null));
      if (body) r.write(body);
      r.end();
      return;
    }
    fetch(url, { method, headers, ...(body ? { body } : {}) })
      .then(async (resp) => done(resp.status, await resp.text()))
      .catch(() => resolve(null));
  });
}

async function fetchLocalJson(server, req, pathname, dataDir) {
  const headers = { [INTERNAL_HEADER]: INTERNAL_SECRET };
  const auth = req?.headers?.authorization;
  if (typeof auth === 'string') headers.authorization = auth;
  return localRequest(server, dataDir, pathname, { headers });
}

async function getModelSummary(server, req, projectId, dataDir) {
  const res = await fetchLocalJson(
    server,
    req,
    `/api/lan/projects/${encodeURIComponent(projectId)}/model`,
    dataDir,
  );
  if (res?.status !== 200 || !isRecord(res.body)) return null;
  return res.body;
}

function getProjectFromState(dataDir, projectId) {
  const state = loadState(dataDir);
  if (!isRecord(state) || !Array.isArray(state.projects)) return null;
  const p = state.projects.find((x) => isRecord(x) && x.id === projectId);
  return isRecord(p) ? p : null;
}

function getTaskFromState(dataDir, projectId, taskId) {
  const project = getProjectFromState(dataDir, projectId);
  if (!project || !Array.isArray(project.tasks)) return null;
  const t = project.tasks.find((x) => isRecord(x) && x.id === taskId);
  return isRecord(t) ? t : null;
}

function listTasksFromState(dataDir, projectId) {
  const project = getProjectFromState(dataDir, projectId);
  if (!project || !Array.isArray(project.tasks)) return [];
  return project.tasks.filter(isRecord);
}

function projectIntentNodeId(modelProjectId) {
  return `intent:${modelProjectId}`;
}

function buildDerivedNodes(modelSummary) {
  // modelSummary is the response from /model endpoint
  if (!isRecord(modelSummary)) return { nodes: {}, outcomeParent: {} };
  const modelProjectId =
    asString(modelSummary.modelProjectId) ?? asString(modelSummary?.modelProject?.id);
  const intent = isRecord(modelSummary.intent) ? modelSummary.intent : null;
  if (!modelProjectId || !intent) return { nodes: {}, outcomeParent: {} };

  const constraints = [];
  const forbidden = Array.isArray(intent.forbidden) ? intent.forbidden : [];
  for (const f of forbidden) {
    if (typeof f === 'string' && f.trim()) constraints.push(`forbidden: ${f.trim()}`);
  }
  const intentConstraints = Array.isArray(intent.constraints) ? intent.constraints : [];
  for (const c of intentConstraints) {
    if (!isRecord(c)) continue;
    const id = asString(c.id);
    const invariant = asString(c.invariant);
    if (invariant?.trim()) {
      constraints.push(id ? `${id}: ${invariant.trim()}` : invariant.trim());
    }
  }
  const outcomes = Array.isArray(intent.outcomes) ? intent.outcomes : [];
  const successCriteria = [];
  for (const o of outcomes) {
    if (!isRecord(o)) continue;
    const proof = asString(o.proof);
    const oid = asString(o.id);
    if (proof?.trim()) successCriteria.push(oid ? `${oid}: ${proof.trim()}` : proof.trim());
  }

  const pNodeId = projectIntentNodeId(modelProjectId);
  const nodes = {};
  nodes[pNodeId] = {
    id: pNodeId,
    level: 'project',
    title: cleanText(asString(intent.title) ?? modelProjectId, 200),
    purpose: cleanText(asString(intent.purpose) ?? '', 4000),
    endState: cleanText(asString(intent.endState) ?? '', 4000),
    constraints,
    successCriteria,
    parentId: null,
    projects: [],
    sources: [{ kind: 'model', ref: modelProjectId, note: 'derived from approved intent version' }],
    status: 'recorded',
    derived: true,
    modelProjectId,
    intentVersion: isRecord(intent) && typeof intent.version === 'number' ? intent.version : null,
  };

  const outcomeParent = {};
  // build outcome nodes
  for (const o of outcomes) {
    if (!isRecord(o)) continue;
    const id = asString(o.id);
    if (!id) continue;
    const parentOutcomeId =
      typeof o.parentOutcomeId === 'string' && o.parentOutcomeId.trim()
        ? o.parentOutcomeId.trim()
        : null;
    outcomeParent[id] = parentOutcomeId;
  }

  // detect cycles in outcome parent chain defensively
  const outcomeIds = new Set(Object.keys(outcomeParent));
  const safeParent = (id) => {
    const seen = new Set([id]);
    let cur = outcomeParent[id] ?? null;
    while (cur) {
      if (seen.has(cur)) return null; // cycle
      if (!outcomeIds.has(cur)) return null; // dangling parent outcome -> fall to project
      seen.add(cur);
      cur = outcomeParent[cur] ?? null;
    }
    return outcomeParent[id] ?? null;
  };

  for (const o of outcomes) {
    if (!isRecord(o)) continue;
    const id = asString(o.id);
    if (!id) continue;
    const parent = safeParent(id);
    const node = {
      id,
      level: 'nested',
      title: cleanText(asString(o.title) ?? id, 200),
      purpose: cleanText(asString(o.observable) ?? asString(o.title) ?? '', 4000),
      endState: '',
      constraints: [],
      successCriteria: asString(o.proof)?.trim() ? [cleanText(asString(o.proof), 500)] : [],
      parentId: parent || pNodeId,
      projects: [],
      sources: [
        {
          kind: 'model-outcome',
          ref: `${modelProjectId}:${id}`,
          note: 'derived from approved intent outcome',
        },
      ],
      status: 'recorded',
      derived: true,
      modelProjectId,
      domain: asString(o.domain),
      outcome: {
        observable: asString(o.observable) ?? '',
        proof: asString(o.proof) ?? '',
        parentOutcomeId: typeof o.parentOutcomeId === 'string' ? o.parentOutcomeId : null,
      },
    };
    nodes[id] = node;
  }

  return { nodes, outcomeParent, projectIntentNodeId: pNodeId, modelProjectId };
}

function mergeHierarchy(dataDir, modelSummariesByProject) {
  // modelSummariesByProject: { [projectId]: summaryOrNull }
  const hierarchy = loadHierarchy(dataDir);
  const storedNodes = {};
  for (const [id, raw] of Object.entries(hierarchy.nodes ?? {})) {
    const n = normalizeStoredNode(raw, id);
    if (n) storedNodes[n.id] = n;
  }

  const derived = {};
  const derivedMeta = {}; // projectId -> { projectIntentNodeId, modelProjectId }
  for (const [projectId, summary] of Object.entries(modelSummariesByProject)) {
    const d = buildDerivedNodes(summary);
    for (const [id, node] of Object.entries(d.nodes)) {
      // derived nodes win over stored nodes with same id (they're recorded from model)
      derived[id] = node;
    }
    if (d.projectIntentNodeId) {
      derivedMeta[projectId] = {
        projectIntentNodeId: d.projectIntentNodeId,
        modelProjectId: d.modelProjectId,
      };
    }
  }

  // Apply stored overlay: a stored node may set parentId for a derived project intent node.
  // Also stored nodes (company/nested) exist as nodes themselves.
  const merged = { ...derived };
  for (const [id, node] of Object.entries(storedNodes)) {
    if (merged[id]) {
      // allow overlay of parentId only for derived project intent nodes, and allow status/extra fields from stored?
      // "Stored overlay nodes may add a parent for a project intent node..."
      if (merged[id].derived) {
        if (
          node.parentId &&
          typeof node.parentId === 'string' &&
          node.parentId !== merged[id].parentId
        ) {
          merged[id] = {
            ...merged[id],
            recordedParentId: merged[id].parentId ?? null,
            parentId: node.parentId,
            parentOverlay: true,
            parentOverlayStatus: node.status ?? 'proposed',
          };
        }
      }
      // do not override derived recorded content otherwise
      continue;
    }
    merged[id] = { ...node, derived: false };
  }

  // Ensure company nodes only exist if explicitly stored (we never created any).
  // Defensive: remove any non-stored company nodes (shouldn't happen).
  for (const [id, node] of Object.entries(merged)) {
    if (node.level === 'company' && node.derived) {
      delete merged[id];
    }
  }

  return { hierarchy, storedNodes, derived, merged, derivedMeta };
}

function wouldCreateCycle(nodes, nodeId, newParentId) {
  if (!newParentId) return false;
  if (newParentId === nodeId) return true;
  const seen = new Set([nodeId]);
  let cur = newParentId;
  while (cur) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    const node = nodes[cur];
    if (!node) return false; // unknown parent; not a cycle (existence checked elsewhere)
    cur = node.parentId ?? null;
  }
  return false;
}

function walkChain(nodes, startId) {
  const chain = [];
  const seen = new Set();
  let cur = startId;
  while (cur) {
    if (seen.has(cur)) break; // defensive cycle stop
    seen.add(cur);
    const node = nodes[cur];
    if (!node) break;
    chain.push(node);
    cur = node.parentId ?? null;
  }
  return chain;
}

function getNodeLabel(node) {
  return cleanText(node.title || node.purpose || node.id, 200);
}

function nodeOneLine(node) {
  const t = cleanText(node.title || '', 160);
  const p = cleanText(node.purpose || '', 160);
  if (t && p && t.toLowerCase() !== p.toLowerCase()) return `${t}: ${p}`;
  return t || p || node.id;
}

function outcomeDepth(nodes, outcomeId) {
  // depth = number of outcome ancestors (not counting project intent root)
  let depth = 0;
  const seen = new Set();
  let cur = outcomeId;
  while (cur) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const node = nodes[cur];
    if (!node) break;
    const parent = node.parentId ?? null;
    if (!parent) break;
    const parentNode = nodes[parent];
    if (!parentNode) break;
    // Count only when parent is also an outcome/nested in same model chain; stop at project root
    if (parentNode.level === 'project' || parentNode.level === 'company') break;
    depth += 1;
    cur = parent;
  }
  return depth;
}

function pickDeepestOutcome(nodes, outcomeIds) {
  const candidates = (outcomeIds ?? []).filter((id) => typeof id === 'string' && nodes[id]);
  if (candidates.length === 0) return null;
  let best = candidates[0];
  let bestDepth = outcomeDepth(nodes, best);
  for (let i = 1; i < candidates.length; i++) {
    const id = candidates[i];
    const d = outcomeDepth(nodes, id);
    if (d > bestDepth) {
      best = id;
      bestDepth = d;
    }
  }
  return best;
}

function isKnownNode(nodes, id) {
  return typeof id === 'string' && id.trim() !== '' && !!nodes[id];
}

function resolveTaskIntent({ projectId, task, links, hierarchy, mergedNodes, derivedMeta }) {
  const explicit = hierarchy.taskLinks?.[linkKey(projectId, task.id)];
  const legacyCandidates = [];
  const taskIntentId = asString(task.intentId);
  const linkIntentLabel = asString(links?.intentLabel);

  if (explicit && isRecord(explicit)) {
    const intentId = asString(explicit.intentId);
    if (intentId && isKnownNode(mergedNodes, intentId)) {
      const isAutoDefault =
        asString(explicit.linkedBy) === 'mission-briefs-default' ||
        asString(explicit.reason) === 'backfill default mission intent link';
      if (isAutoDefault) {
        const specific =
          (taskIntentId && isKnownNode(mergedNodes, taskIntentId) && taskIntentId) ||
          (linkIntentLabel && isKnownNode(mergedNodes, linkIntentLabel) && linkIntentLabel) ||
          pickDeepestOutcome(mergedNodes, Array.isArray(links?.outcomeIds) ? links.outcomeIds : []);
        if (!specific) {
          return {
            intentId,
            resolved: true,
            via: 'project-default',
            // legacyCandidates is only populated below, so derive the legacy
            // label from the raw task/link labels here; with no specific
            // intent found, any present label is by definition unknown.
            legacyLabel:
              [taskIntentId, linkIntentLabel].find((c) => c && !isKnownNode(mergedNodes, c)) ??
              null,
            explicit,
            autoDefault: true,
          };
        }
        // A specific intent recorded later wins over the automatic default.
      } else
        return {
          intentId,
          resolved: true,
          via: isAutoDefault ? 'project-default' : 'explicit',
          legacyLabel: null,
          explicit,
          autoDefault: isAutoDefault,
        };
    }
    // explicit link points to unknown node - fall through but remember
  }

  if (taskIntentId && isKnownNode(mergedNodes, taskIntentId)) {
    return { intentId: taskIntentId, resolved: true, via: 'task.intentId', legacyLabel: null };
  }
  if (taskIntentId) legacyCandidates.push(taskIntentId);

  if (linkIntentLabel && isKnownNode(mergedNodes, linkIntentLabel)) {
    return {
      intentId: linkIntentLabel,
      resolved: true,
      via: 'links.intentLabel',
      legacyLabel: null,
    };
  }
  if (linkIntentLabel) legacyCandidates.push(linkIntentLabel);

  const outcomeIds = Array.isArray(links?.outcomeIds) ? links.outcomeIds : [];
  const deepest = pickDeepestOutcome(mergedNodes, outcomeIds);
  if (deepest) {
    const legacy = legacyCandidates.find((c) => !isKnownNode(mergedNodes, c)) ?? null;
    return { intentId: deepest, resolved: true, via: 'outcome-link', legacyLabel: legacy };
  }

  const meta = derivedMeta[projectId];
  const projectDefault = meta?.projectIntentNodeId;
  if (projectDefault && isKnownNode(mergedNodes, projectDefault)) {
    const legacy = legacyCandidates.find((c) => !isKnownNode(mergedNodes, c)) ?? null;
    return {
      intentId: projectDefault,
      resolved: true,
      via: 'project-default',
      legacyLabel: legacy,
    };
  }

  // Fallback for projects with no model DB: an explicitly stored project-level
  // node associated with this project can serve as the default. (Never invented.)
  const storedProjectNodes = Object.values(mergedNodes).filter(
    (n) =>
      n &&
      n.level === 'project' &&
      !n.derived &&
      Array.isArray(n.projects) &&
      n.projects.includes(projectId),
  );
  const storedDefault =
    storedProjectNodes.length === 1
      ? storedProjectNodes[0]
      : mergedNodes[`project:${projectId}`] &&
          mergedNodes[`project:${projectId}`].level === 'project'
        ? mergedNodes[`project:${projectId}`]
        : null;
  if (storedDefault && isKnownNode(mergedNodes, storedDefault.id)) {
    const legacy = legacyCandidates.find((c) => !isKnownNode(mergedNodes, c)) ?? null;
    return {
      intentId: storedDefault.id,
      resolved: true,
      via: 'project-default',
      legacyLabel: legacy,
    };
  }

  const legacy = legacyCandidates.find((c) => c && !isKnownNode(mergedNodes, c)) ?? null;
  return { intentId: null, resolved: false, via: null, legacyLabel: legacy };
}

const DECISION_RIGHTS =
  'You may choose and adapt the means within these constraints. Record adaptations and results in IntentMeans. Changes to approved intent are proposals for the owner.';

function dedupeStrings(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function collectConstraints(chain) {
  // chain is most-specific first; collect from node then ancestors (same order) deduped
  const all = [];
  for (const node of chain) {
    if (Array.isArray(node.constraints)) all.push(...node.constraints);
  }
  return rankConstraints(dedupeStrings(all), chain);
}

const DOMAIN_PREFIXES = {
  streaming: ['STREAM', 'PERF'],
  xr: ['XR', 'PERF'],
  platform: ['PLAT', 'GOV', 'POLICY', 'SEC', 'LIC'],
  clin: ['CLIN', 'PRIV'],
};

// Put constraints matching the served outcome's domain first, then recorded
// constraint invariants, then the intent's forbidden list, so the capped list
// keeps the most relevant hard constraints.
function rankConstraints(items, chain) {
  const domain = (
    chain.find((n) => typeof n.domain === 'string' && n.domain)?.domain ?? ''
  ).toLowerCase();
  const prefixes = [];
  for (const [key, vals] of Object.entries(DOMAIN_PREFIXES))
    if (domain.includes(key)) prefixes.push(...vals);
  const score = (c) => {
    const m = /^CON-([A-Z]+)-/.exec(c) ?? /^C-([A-Z]+)-/.exec(c);
    if (m && prefixes.includes(m[1])) return 0;
    if (c.startsWith('forbidden:')) return 2;
    if (m) return 1;
    return 1;
  };
  return items
    .map((c, i) => [c, i])
    .sort((a, b) => score(a[0]) - score(b[0]) || a[1] - b[1])
    .map((x) => x[0]);
}

function collectSuccessCriteria(node) {
  if (!node) return [];
  const own = Array.isArray(node.successCriteria) ? node.successCriteria : [];
  return dedupeStrings(own);
}

function formatChainItem(node) {
  const showStatus = !node.derived && (node.status ?? 'proposed') !== 'recorded';
  return {
    id: node.id,
    level: node.level,
    title: nodeOneLine(node),
    ...(showStatus ? { status: node.status ?? 'proposed' } : {}),
    ...(node.parentOverlay ? { parentOverlayStatus: node.parentOverlayStatus ?? 'proposed' } : {}),
  };
}

function chainItemSuffix(item) {
  const parts = [];
  if (item.status) parts.push(item.status);
  if (item.parentOverlayStatus) parts.push(`parent link ${item.parentOverlayStatus}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

function buildBrief({ projectId, task, resolution, mergedNodes }) {
  const title = cleanText(asString(task.title) ?? task.id ?? 'task', 200);
  const intentId = resolution.intentId;
  const node = intentId ? mergedNodes[intentId] : null;
  const chain = node ? walkChain(mergedNodes, node.id) : [];
  const serves =
    chain.length > 1
      ? chain.slice(1).map((n) => ({ id: n.id, level: n.level, title: getNodeLabel(n) }))
      : [];

  const purpose = node ? cleanText(node.purpose || node.title || '', 1200) : '';
  const endStateNode = chain.find(
    (n) => typeof n.endState === 'string' && n.endState.trim() !== '',
  );
  const endState = endStateNode ? cleanText(endStateNode.endState, 800) : '';
  const endStateFrom = endStateNode && node && endStateNode.id !== node.id ? endStateNode.id : null;
  const successCriteria = collectSuccessCriteria(node).slice(0, 12);
  const allConstraints = collectConstraints(chain);
  const constraints = allConstraints.slice(0, MAX_CONSTRAINTS);
  const constraintsMore = Math.max(0, allConstraints.length - constraints.length);

  const brief = {
    projectId,
    taskId: task.id,
    title,
    serves,
    chain: chain.map(formatChainItem),
    purpose,
    endState,
    ...(endStateFrom ? { endStateFrom } : {}),
    successCriteria,
    constraints,
    ...(constraintsMore > 0 ? { constraintsMore } : {}),
    decisionRights: DECISION_RIGHTS,
    resolution: {
      intentId: resolution.intentId ?? null,
      resolved: resolution.resolved === true,
      via: resolution.via ?? null,
      legacyLabel: resolution.legacyLabel ?? null,
    },
    legacyLabel: resolution.legacyLabel ?? null,
  };

  brief.briefText = renderBriefText(brief);
  return brief;
}

function renderBriefText(brief) {
  const lines = [];
  lines.push(`Mission brief: ${brief.title}`);
  lines.push(`Task: ${brief.projectId}/${brief.taskId}`);
  if (brief.resolution?.resolved) {
    lines.push(
      `Resolves via: ${brief.resolution.via}${brief.resolution.intentId ? ` (${brief.resolution.intentId})` : ''}`,
    );
  } else {
    lines.push('Resolves via: (unresolved)');
  }
  if (brief.legacyLabel) lines.push(`Legacy label (unresolved): ${brief.legacyLabel}`);
  if (brief.chain.length > 0) {
    lines.push('');
    lines.push('Serves (most specific -> top):');
    for (const item of brief.chain) {
      lines.push(`- [${item.level}] ${item.id}: ${item.title}${chainItemSuffix(item)}`);
    }
  }
  if (brief.purpose) {
    lines.push('');
    lines.push('Purpose:');
    lines.push(brief.purpose);
  }
  if (brief.endState) {
    lines.push('');
    lines.push(brief.endStateFrom ? `End state (from ${brief.endStateFrom}):` : 'End state:');
    lines.push(brief.endState);
  }
  if (brief.successCriteria.length > 0) {
    lines.push('');
    lines.push('Success criteria:');
    for (const s of brief.successCriteria) lines.push(`- ${s}`);
  }
  if (brief.constraints.length > 0) {
    lines.push('');
    lines.push('Constraints (inherited):');
    for (const c of brief.constraints) lines.push(`- ${c}`);
    if (brief.constraintsMore) lines.push(`- +${brief.constraintsMore} more`);
  }
  lines.push('');
  lines.push('Decision rights:');
  lines.push(brief.decisionRights);

  let text = lines.join('\n').trim();
  if (text.length > MAX_BRIEF_TEXT) {
    // truncate purpose/endState sensibly by rebuilding with tighter limits
    const tighter = {
      ...brief,
      purpose: truncate(brief.purpose, 500),
      endState: truncate(brief.endState, 300),
    };
    const lines2 = [];
    lines2.push(`Mission brief: ${tighter.title}`);
    lines2.push(`Task: ${tighter.projectId}/${tighter.taskId}`);
    if (tighter.resolution?.resolved)
      lines2.push(
        `Resolves via: ${tighter.resolution.via}${tighter.resolution.intentId ? ` (${tighter.resolution.intentId})` : ''}`,
      );
    else lines2.push('Resolves via: (unresolved)');
    if (tighter.legacyLabel) lines2.push(`Legacy label (unresolved): ${tighter.legacyLabel}`);
    if (tighter.chain.length > 0) {
      lines2.push('', 'Serves (most specific -> top):');
      for (const item of tighter.chain.slice(0, 8))
        lines2.push(
          `- [${item.level}] ${item.id}: ${truncate(item.title, 120)}${chainItemSuffix(item)}`,
        );
      if (tighter.chain.length > 8) lines2.push(`- +${tighter.chain.length - 8} more`);
    }
    if (tighter.purpose) {
      lines2.push('', 'Purpose:', tighter.purpose);
    }
    if (tighter.endState) {
      lines2.push(
        '',
        tighter.endStateFrom ? `End state (from ${tighter.endStateFrom}):` : 'End state:',
        tighter.endState,
      );
    }
    if (tighter.successCriteria.length > 0) {
      lines2.push('', 'Success criteria:');
      for (const s of tighter.successCriteria.slice(0, 6)) lines2.push(`- ${truncate(s, 180)}`);
      if (tighter.successCriteria.length > 6)
        lines2.push(`- +${tighter.successCriteria.length - 6} more`);
    }
    if (tighter.constraints.length > 0) {
      lines2.push('', 'Constraints (inherited):');
      for (const c of tighter.constraints.slice(0, 8)) lines2.push(`- ${truncate(c, 180)}`);
      const more = (tighter.constraintsMore ?? 0) + Math.max(0, tighter.constraints.length - 8);
      if (more > 0) lines2.push(`- +${more} more`);
    }
    lines2.push('', 'Decision rights:', tighter.decisionRights);
    text = truncate(lines2.join('\n').trim(), MAX_BRIEF_TEXT);
  }
  return text;
}

async function loadModelSummariesForProjects(server, req, projectIds, dataDir) {
  const map = loadModelMap(dataDir);
  const out = {};
  const unique = [...new Set(projectIds)];
  for (const projectId of unique) {
    if (!map[projectId]) {
      out[projectId] = null;
      continue;
    }
    try {
      out[projectId] = await getModelSummary(server, req, projectId, dataDir);
    } catch {
      out[projectId] = null;
    }
  }
  return out;
}

async function computeBriefForTask(server, req, dataDir, projectId, task) {
  const links = getTaskLinks(dataDir, projectId, task.id);
  const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
  const { hierarchy, merged, derivedMeta } = mergeHierarchy(dataDir, summaries);
  const resolution = resolveTaskIntent({
    projectId,
    task,
    links,
    hierarchy,
    mergedNodes: merged,
    derivedMeta,
  });
  const brief = buildBrief({ projectId, task, resolution, mergedNodes: merged });
  // also include convenient top-level fields
  return { brief, hierarchy, merged, derivedMeta, links, resolution };
}

function nodeToApi(node) {
  return {
    id: node.id,
    level: node.level,
    title: node.title,
    purpose: node.purpose ?? '',
    endState: node.endState ?? '',
    constraints: Array.isArray(node.constraints) ? node.constraints : [],
    successCriteria: Array.isArray(node.successCriteria) ? node.successCriteria : [],
    parentId: node.parentId ?? null,
    projects: Array.isArray(node.projects) ? node.projects : [],
    sources: Array.isArray(node.sources) ? node.sources : [],
    status: node.status ?? (node.derived ? 'recorded' : 'proposed'),
    ...(node.status === 'approved'
      ? { approvedBy: node.approvedBy, approvedAt: node.approvedAt }
      : {}),
    derived: node.derived === true,
    ...(node.modelProjectId ? { modelProjectId: node.modelProjectId } : {}),
    ...(node.intentVersion !== undefined ? { intentVersion: node.intentVersion } : {}),
    ...(node.outcome ? { outcome: node.outcome } : {}),
    ...(node.parentOverlay
      ? {
          parentOverlay: true,
          recordedParentId: node.recordedParentId ?? null,
          parentOverlayStatus: node.parentOverlayStatus ?? 'proposed',
        }
      : {}),
    ...(node.createdAt ? { createdAt: node.createdAt } : {}),
    ...(node.updatedAt ? { updatedAt: node.updatedAt } : {}),
  };
}

function matchRoute(method, segments) {
  // returns { kind, ...params }
  // supports /api/lan/... and /api/v1/...
  if (segments.length < 2) return null;
  const prefix = segments[0] === 'api' && (segments[1] === 'lan' || segments[1] === 'v1');
  if (!prefix) return null;
  const rest = segments.slice(2); // after /api/lan
  // GET /api/lan/projects/:p/tasks/:id/brief
  if (
    method === 'GET' &&
    rest.length === 5 &&
    rest[0] === 'projects' &&
    rest[2] === 'tasks' &&
    rest[4] === 'brief'
  ) {
    return {
      kind: 'task-brief',
      projectId: decodeURIComponent(rest[1]),
      taskId: decodeURIComponent(rest[3]),
    };
  }
  // GET /api/lan/projects/:p/intents/hierarchy
  if (
    method === 'GET' &&
    rest.length === 4 &&
    rest[0] === 'projects' &&
    rest[2] === 'intents' &&
    rest[3] === 'hierarchy'
  ) {
    return { kind: 'hierarchy', projectId: decodeURIComponent(rest[1]) };
  }
  if (
    method === 'POST' &&
    rest.length === 4 &&
    rest[0] === 'intents' &&
    rest[1] === 'nodes' &&
    rest[3] === 'approve'
  ) {
    return { kind: 'approve-node', nodeId: decodeURIComponent(rest[2]) };
  }
  // PUT /api/lan/intents/nodes/:id
  if (
    (method === 'PUT' || method === 'POST') &&
    rest.length === 3 &&
    rest[0] === 'intents' &&
    rest[1] === 'nodes'
  ) {
    return { kind: 'put-node', nodeId: decodeURIComponent(rest[2]) };
  }
  // PUT /api/lan/projects/:p/tasks/:id/intent
  if (
    (method === 'PUT' || method === 'POST') &&
    rest.length === 5 &&
    rest[0] === 'projects' &&
    rest[2] === 'tasks' &&
    rest[4] === 'intent'
  ) {
    return {
      kind: 'link-task-intent',
      projectId: decodeURIComponent(rest[1]),
      taskId: decodeURIComponent(rest[3]),
    };
  }
  // GET /api/lan/projects/:p/intents/audit
  if (
    method === 'GET' &&
    rest.length === 4 &&
    rest[0] === 'projects' &&
    rest[2] === 'intents' &&
    rest[3] === 'audit'
  ) {
    return { kind: 'audit', projectId: decodeURIComponent(rest[1]) };
  }
  // POST /api/lan/projects/:p/intents/notify-changes
  if (
    method === 'POST' &&
    rest.length === 4 &&
    rest[0] === 'projects' &&
    rest[2] === 'intents' &&
    rest[3] === 'notify-changes'
  ) {
    return { kind: 'notify-changes', projectId: decodeURIComponent(rest[1]) };
  }
  return null;
}

function matchTaskContext(method, segments) {
  if (method !== 'GET' || segments.length < 2) return null;
  if (segments[0] !== 'api' || (segments[1] !== 'lan' && segments[1] !== 'v1')) return null;
  const rest = segments.slice(2);
  if (rest.length === 5 && rest[0] === 'projects' && rest[2] === 'tasks' && rest[4] === 'context') {
    return { projectId: decodeURIComponent(rest[1]), taskId: decodeURIComponent(rest[3]) };
  }
  return null;
}

function matchTaskCreate(method, segments) {
  if (method !== 'POST' || segments.length < 2) return null;
  if (segments[0] !== 'api' || (segments[1] !== 'lan' && segments[1] !== 'v1')) return null;
  const rest = segments.slice(2);
  if (rest.length === 3 && rest[0] === 'projects' && rest[2] === 'tasks') {
    return { projectId: decodeURIComponent(rest[1]) };
  }
  return null;
}

async function handleHierarchy(server, req, res, dataDir, projectId, principal) {
  const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
  const { hierarchy, merged } = mergeHierarchy(dataDir, summaries);
  // Ensure no cycle is exposed: if any node's parent chain cycles, break it in the response (defensive)
  const nodes = {};
  for (const [id, node] of Object.entries(merged)) {
    nodes[id] = nodeToApi(node);
  }
  // Defensive cycle break for response
  for (const id of Object.keys(nodes)) {
    if (wouldCreateCycle(nodes, id, nodes[id].parentId)) {
      nodes[id] = { ...nodes[id], parentId: null, cycleBroken: true };
    }
  }
  sendJson(res, 200, {
    projectId,
    nodes,
    canApprove: principal.isOwner === true,
    taskLinks: hierarchy.taskLinks ?? {},
  });
}

async function handleTaskBrief(server, req, res, dataDir, projectId, taskId, url) {
  const task = getTaskFromState(dataDir, projectId, taskId);
  if (!task) {
    sendJson(res, 404, {
      error: 'TASK_NOT_FOUND',
      message: `Task "${taskId}" was not found in project "${projectId}"`,
    });
    return;
  }
  const { brief } = await computeBriefForTask(server, req, dataDir, projectId, task);
  const format = url.searchParams.get('format');
  if (format === 'text') {
    sendText(res, 200, brief.briefText);
    return;
  }
  sendJson(res, 200, brief);
}

function validateNodePayload(body, nodeId) {
  if (!isRecord(body)) return { error: 'Body must be a JSON object' };
  const level = body.level;
  if (level !== 'company' && level !== 'project' && level !== 'nested') {
    return { error: 'level must be one of "company", "project", "nested"' };
  }
  const title = asString(body.title);
  if (!title?.trim()) return { error: 'title is required' };
  const parentId =
    body.parentId === null || body.parentId === undefined ? null : asString(body.parentId);
  if (body.parentId !== null && body.parentId !== undefined && parentId === null) {
    return { error: 'parentId must be a string or null' };
  }
  const id = asString(body.id) ?? nodeId;
  if (!id?.trim()) return { error: 'node id is required' };
  if (id !== nodeId || id !== id.trim()) return { error: 'node id in body must match path' };
  const sources = Array.isArray(body.sources) ? body.sources : undefined;
  if (sources !== undefined) {
    for (const s of sources) {
      if (!isRecord(s)) return { error: 'each source must be an object' };
    }
  }
  return {
    value: {
      id: id.trim(),
      level,
      title: title.trim(),
      purpose: asString(body.purpose) ?? '',
      endState: asString(body.endState) ?? '',
      constraints: asStringArray(body.constraints),
      successCriteria: asStringArray(body.successCriteria),
      parentId: parentId?.trim() ? parentId.trim() : null,
      projects: asStringArray(body.projects),
      sources: (sources ?? [])
        .filter(isRecord)
        .map((s) => ({
          kind: cleanText(asString(s.kind) ?? 'note', 40),
          ref: cleanText(asString(s.ref) ?? '', 500),
          note: cleanText(asString(s.note) ?? '', 500),
        }))
        .slice(0, 50),
    },
  };
}

function handleApproveNode(req, res, dataDir, nodeId, principal) {
  req.resume();
  if (!principal.isOwner) return sendJson(res, 403, { error: 'OWNER_REQUIRED' });
  // Commit the transition and its audit record in one atomic hierarchy write.
  const hierarchy = loadHierarchy(dataDir);
  const raw = hierarchy.nodes[nodeId];
  const node = normalizeStoredNode(raw, nodeId);
  if (!node) return sendJson(res, 404, { error: 'UNKNOWN_NODE' });
  if (node.level !== 'nested' || raw.status !== 'proposed' || raw.parentOverlayOnly) {
    return sendJson(res, 409, { error: 'NOT_PROPOSED_NESTED_NODE' });
  }
  const expected = req.headers['if-match'];
  if (expected && expected !== JSON.stringify(node.updatedAt)) {
    return sendJson(res, 412, { error: 'PROPOSAL_CHANGED' });
  }
  const approval = { approvedBy: principal.nodeId, approvedAt: nowIso() };
  const approved = { ...raw, ...approval, status: 'approved', updatedAt: approval.approvedAt };
  hierarchy.nodes[nodeId] = approved;
  hierarchy.approvals.push({
    nodeId,
    previousStatus: node.status,
    newStatus: approved.status,
    ...approval,
  });
  saveHierarchy(dataDir, hierarchy);
  sendJson(res, 200, { ok: true, node: nodeToApi(normalizeStoredNode(approved, nodeId)) });
}

async function handlePutNode(server, req, res, dataDir, nodeId, principal) {
  let body;
  try {
    const buf = await readBodyBuffer(req);
    body = buf.length === 0 ? {} : JSON.parse(buf.toString('utf8'));
  } catch (err) {
    sendJson(res, err?.statusCode === 413 ? 413 : 400, {
      error: err?.code ?? 'INVALID_JSON',
      message: err?.message ?? 'Invalid JSON body',
    });
    return { bodyConsumed: true };
  }

  const validated = validateNodePayload(body, nodeId);
  if (validated.error) {
    sendJson(res, 400, { error: 'VALIDATION_ERROR', message: validated.error });
    return { bodyConsumed: true };
  }
  const incoming = validated.value;

  // Load merged graph for cycle detection (include all projects? we need at least stored + any derived nodes that might be parents)
  // Load all project mappings so derived nodes are known.
  const map = loadModelMap(dataDir);
  const projectIds = Object.keys(map);
  const summaries = await loadModelSummariesForProjects(server, req, projectIds, dataDir);
  const { hierarchy, merged } = mergeHierarchy(dataDir, summaries);

  // Check for cycle against merged graph, but we are adding/updating this node.
  const prospective = {
    ...merged,
    [nodeId]: { ...(merged[nodeId] ?? {}), ...incoming, derived: false },
  };
  // if node is derived project intent, this route must not overwrite derived content; but we only allow stored nodes.
  const overlayOnly = merged[nodeId]?.derived === true;
  if (merged[nodeId]?.derived && !overlayOnly) {
    sendJson(res, 409, {
      error: 'DERIVED_NODE',
      message: `Node "${nodeId}" is derived from an approved intent and cannot be modified via this route.`,
    });
    return { bodyConsumed: true };
  }
  if (incoming.parentId && !prospective[incoming.parentId] && !merged[incoming.parentId]) {
    // parent may be a stored node not yet in merged? we loaded all. It's unknown.
    // Allow only if it exists in merged/stored.
    sendJson(res, 400, {
      error: 'UNKNOWN_PARENT',
      message: `Parent node "${incoming.parentId}" was not found`,
    });
    return { bodyConsumed: true };
  }
  if (wouldCreateCycle(prospective, nodeId, incoming.parentId)) {
    sendJson(res, 409, {
      error: 'CYCLE',
      message: `Setting parent "${incoming.parentId}" for node "${nodeId}" would create a cycle`,
    });
    return { bodyConsumed: true };
  }

  // Workers can only propose. Simpler rule per instructions: all writes through this route create status "proposed" and never change approved intent content.
  const status = 'proposed';
  const existing = normalizeStoredNode(hierarchy.nodes?.[nodeId], nodeId);
  const now = nowIso();
  const node = overlayOnly
    ? {
        id: nodeId,
        level: merged[nodeId].level,
        title: merged[nodeId].title,
        purpose: '',
        endState: '',
        constraints: [],
        successCriteria: [],
        parentId: incoming.parentId,
        projects: [],
        sources: incoming.sources,
        status,
        parentOverlayOnly: true,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        proposedBy: principal?.nodeId ?? null,
        proposedRole: principal?.role ?? null,
      }
    : {
        ...incoming,
        status,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        proposedBy: principal?.nodeId ?? null,
        proposedRole: principal?.role ?? null,
      };

  // re-check cycle on fresh graph
  const freshSummaries = await loadModelSummariesForProjects(server, req, projectIds, dataDir);
  const { hierarchy: next, merged: freshMerged } = mergeHierarchy(dataDir, freshSummaries);
  if (next.nodes[nodeId]?.status === 'approved') {
    sendJson(res, 409, { error: 'APPROVED_NODE' });
    return { bodyConsumed: true };
  }
  const prospective2 = { ...freshMerged, [nodeId]: { ...(freshMerged[nodeId] ?? {}), ...node } };
  if (freshMerged[nodeId]?.derived && !overlayOnly) {
    sendJson(res, 409, {
      error: 'DERIVED_NODE',
      message: `Node "${nodeId}" is derived from an approved intent and cannot be modified via this route.`,
    });
    return { bodyConsumed: true };
  }
  if (node.parentId && !prospective2[node.parentId]) {
    sendJson(res, 400, {
      error: 'UNKNOWN_PARENT',
      message: `Parent node "${node.parentId}" was not found`,
    });
    return { bodyConsumed: true };
  }
  if (wouldCreateCycle(prospective2, nodeId, node.parentId)) {
    sendJson(res, 409, {
      error: 'CYCLE',
      message: `Setting parent "${node.parentId}" for node "${nodeId}" would create a cycle`,
    });
    return { bodyConsumed: true };
  }

  next.nodes = { ...(next.nodes ?? {}), [nodeId]: node };
  saveHierarchy(dataDir, next);
  sendJson(res, 200, { ok: true, node: nodeToApi(node) });
  return { bodyConsumed: true };
}

async function handleLinkTaskIntent(server, req, res, dataDir, projectId, taskId, principal) {
  let body;
  try {
    const buf = await readBodyBuffer(req);
    body = buf.length === 0 ? {} : JSON.parse(buf.toString('utf8'));
  } catch (err) {
    sendJson(res, err?.statusCode === 413 ? 413 : 400, {
      error: err?.code ?? 'INVALID_JSON',
      message: err?.message ?? 'Invalid JSON body',
    });
    return { bodyConsumed: true };
  }
  if (!isRecord(body)) {
    sendJson(res, 400, { error: 'VALIDATION_ERROR', message: 'Body must be a JSON object' });
    return { bodyConsumed: true };
  }
  const intentId = asString(body.intentId);
  const reason = cleanText(asString(body.reason) ?? '', 500);
  if (!intentId?.trim()) {
    sendJson(res, 400, { error: 'VALIDATION_ERROR', message: 'intentId is required' });
    return { bodyConsumed: true };
  }

  const task = getTaskFromState(dataDir, projectId, taskId);
  if (!task) {
    sendJson(res, 404, {
      error: 'TASK_NOT_FOUND',
      message: `Task "${taskId}" was not found in project "${projectId}"`,
    });
    return { bodyConsumed: true };
  }

  const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
  const { merged } = mergeHierarchy(dataDir, summaries);
  if (!isKnownNode(merged, intentId)) {
    sendJson(res, 400, {
      error: 'UNKNOWN_INTENT',
      message: `Intent node "${intentId}" was not found`,
    });
    return { bodyConsumed: true };
  }

  const next = loadHierarchy(dataDir);
  next.taskLinks = { ...(next.taskLinks ?? {}) };
  next.taskLinks[linkKey(projectId, taskId)] = {
    intentId: intentId.trim(),
    linkedBy: principal?.nodeId ?? null,
    linkedAt: nowIso(),
    reason,
  };
  saveHierarchy(dataDir, next);
  sendJson(res, 200, { ok: true, projectId, taskId, intentId: intentId.trim(), reason });
  return { bodyConsumed: true };
}

function taskMentionsDeferred(task) {
  const texts = [];
  if (typeof task.resultSummary === 'string') texts.push(task.resultSummary);
  if (typeof task.description === 'string') texts.push(task.description);
  if (isRecord(task.result)) {
    for (const k of ['summary', 'note', 'notes', 'reason', 'status']) {
      if (typeof task.result[k] === 'string') texts.push(task.result[k]);
    }
  }
  const hay = texts.join('\n').toLowerCase();
  return /\bdefer(?:red|ral)?\b/.test(hay);
}

function taskIsDeferredStatus(task) {
  const status = asString(task?.status)?.toLowerCase();
  return status === 'deferred' || status === 'hold';
}

async function handleAudit(server, req, res, dataDir, projectId) {
  const tasks = listTasksFromState(dataDir, projectId);
  if (!getProjectFromState(dataDir, projectId)) {
    // still allow empty audit? better 404
    sendJson(res, 404, {
      error: 'PROJECT_NOT_FOUND',
      message: `Project "${projectId}" was not found`,
    });
    return;
  }
  const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
  const { hierarchy, merged, derivedMeta } = mergeHierarchy(dataDir, summaries);
  const items = [];
  for (const task of tasks) {
    const links = getTaskLinks(dataDir, projectId, task.id);
    const resolution = resolveTaskIntent({
      projectId,
      task,
      links,
      hierarchy,
      mergedNodes: merged,
      derivedMeta,
    });
    items.push({
      taskId: task.id,
      title: asString(task.title) ?? null,
      status: asString(task.status) ?? null,
      taskIntentId: asString(task.intentId),
      resolvedIntentId: resolution.intentId ?? null,
      resolved: resolution.resolved === true,
      via: resolution.via ?? null,
      legacyLabel: resolution.legacyLabel ?? null,
      deferred: taskIsDeferredStatus(task) || taskMentionsDeferred(task),
    });
  }
  sendJson(res, 200, { projectId, tasks: items, count: items.length });
}

function chainSignature(chain, _mergedNodes, resolution) {
  const parts = chain.map((n) => ({
    id: n.id,
    level: n.level,
    parentId: n.parentId ?? null,
    status: n.status ?? null,
    intentVersion: n.intentVersion ?? null,
    purpose: n.purpose ?? '',
    endState: n.endState ?? '',
    constraints: Array.isArray(n.constraints) ? n.constraints : [],
    successCriteria: Array.isArray(n.successCriteria) ? n.successCriteria : [],
    title: n.title ?? '',
  }));
  return {
    intentId: resolution.intentId ?? null,
    via: resolution.via ?? null,
    resolved: resolution.resolved === true,
    chain: parts,
  };
}

function hashSignature(sig) {
  return sha256Hex(JSON.stringify(sig));
}

async function issueDirective(server, dataDir, req, projectId, taskId, message) {
  const headers = { 'content-type': 'application/json' };
  const auth = req?.headers?.authorization;
  if (typeof auth === 'string') headers.authorization = auth;
  const resp = await localRequest(
    server,
    dataDir,
    '/api/lan/projects/' +
      encodeURIComponent(projectId) +
      '/tasks/' +
      encodeURIComponent(taskId) +
      '/directives',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'direction_change',
        summary: message.slice(0, 500),
        details: message,
      }),
    },
  );
  if (!resp) return { ok: false, error: 'NO_SERVER_URL' };
  return { ok: resp.status >= 200 && resp.status < 300, status: resp.status, body: resp.body };
}

function isActiveTask(task) {
  const status = asString(task.status);
  return status === 'open' || status === 'claimed';
}

async function handleNotifyChanges(server, req, res, dataDir, projectId) {
  if (!getProjectFromState(dataDir, projectId)) {
    sendJson(res, 404, {
      error: 'PROJECT_NOT_FOUND',
      message: `Project "${projectId}" was not found`,
    });
    return { bodyConsumed: false };
  }
  // consume body if any (not required)
  try {
    await readBodyBuffer(req);
  } catch {
    /* ignore */
  }

  const tasks = listTasksFromState(dataDir, projectId);
  const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
  const { merged, derivedMeta } = mergeHierarchy(dataDir, summaries);
  const next = loadHierarchy(dataDir);
  next.snapshots = { ...(next.snapshots ?? {}) };

  const notified = [];
  const recorded = [];
  const firstRun = !next.snapshots.__initialized;
  const details = [];

  for (const task of tasks) {
    const links = getTaskLinks(dataDir, projectId, task.id);
    const resolution = resolveTaskIntent({
      projectId,
      task,
      links,
      hierarchy: next,
      mergedNodes: merged,
      derivedMeta,
    });
    const chain = resolution.intentId ? walkChain(merged, resolution.intentId) : [];
    const sig = chainSignature(chain, merged, resolution);
    const hash = hashSignature(sig);
    const snapKey = `${projectId}::${task.id}`;
    const prev = next.snapshots[snapKey];

    const linkedNode = resolution.intentId ? merged[resolution.intentId] : null;
    const linkedRetired = linkedNode?.status === 'retired';

    const changed = !!prev && prev.hash !== hash;
    const shouldNotify =
      !firstRun &&
      isActiveTask(task) &&
      (changed || (linkedRetired && prev?.linkedRetired !== true));

    if (shouldNotify) {
      const reason = linkedRetired ? 'linked intent was retired' : 'intent chain changed';
      const msg = `Mission brief update for ${projectId}/${task.id}: ${reason}. Re-read task context/brief. Resolved intent: ${resolution.intentId ?? '(none)'} via ${resolution.via ?? 'n/a'}.`;
      const result = await issueDirective(server, dataDir, req, projectId, task.id, msg);
      if (result.ok) {
        notified.push(task.id);
        details.push({ taskId: task.id, notified: true, reason, hash });
      } else {
        details.push({
          taskId: task.id,
          notified: false,
          reason,
          error: result.error ?? result.status ?? 'directive failed',
        });
      }
    } else {
      recorded.push(task.id);
      details.push({
        taskId: task.id,
        notified: false,
        reason: firstRun ? 'first-run-snapshot' : changed ? 'inactive-task' : 'unchanged',
      });
    }

    next.snapshots[snapKey] = {
      projectId,
      taskId: task.id,
      hash,
      intentId: resolution.intentId ?? null,
      via: resolution.via ?? null,
      linkedRetired,
      updatedAt: nowIso(),
    };
  }

  next.snapshots.__initialized = true;
  next.snapshots.__lastProject = projectId;
  next.snapshots.__lastRunAt = nowIso();
  // Directive delivery yielded to concurrent approvals and links.
  saveHierarchy(dataDir, { ...loadHierarchy(dataDir), snapshots: next.snapshots });

  sendJson(res, 200, {
    ok: true,
    projectId,
    firstRun,
    notifiedTaskIds: notified,
    recordedTaskIds: recorded,
    details,
  });
  return { bodyConsumed: true };
}

function callOriginal(originalListeners, req, res) {
  for (const listener of originalListeners) {
    try {
      listener.call(res.socket?.server, req, res);
    } catch (err) {
      // If a listener throws synchronously, try to send 500
      if (!res.headersSent && !res.writableEnded) {
        try {
          sendInternalError(res, 'INTERNAL_ERROR', err);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

async function augmentTaskContext(
  server,
  req,
  realRes,
  dataDir,
  projectId,
  taskId,
  originalListeners,
) {
  // Capture original response
  const captured = captureResponse();
  const replayReq = makeReplayReq(req, Buffer.alloc(0));
  // copy method/url/headers (GET has no body)
  callOriginal(originalListeners, replayReq, captured);
  await waitForEnd(captured);

  const result = captured.result();
  if (result.statusCode !== 200) {
    forwardCaptured(realRes, captured);
    return;
  }
  const contentType = String(result.headers.get('content-type') ?? '');
  if (!contentType.includes('application/json')) {
    forwardCaptured(realRes, captured);
    return;
  }
  let body;
  try {
    body = JSON.parse(result.body.toString('utf8'));
  } catch {
    forwardCaptured(realRes, captured);
    return;
  }
  if (!isRecord(body)) {
    forwardCaptured(realRes, captured);
    return;
  }

  try {
    const task =
      getTaskFromState(dataDir, projectId, taskId) ??
      (isRecord(body.task) ? body.task : null) ??
      body;
    const taskObj = isRecord(task) ? { id: taskId, ...task } : { id: taskId };
    const { brief } = await computeBriefForTask(server, req, dataDir, projectId, taskObj);
    body.missionBrief = brief;
  } catch {
    // If brief computation fails, return original body unchanged.
  }

  const payload = Buffer.from(JSON.stringify(body));
  if (realRes.headersSent || realRes.writableEnded) return;
  realRes.statusCode = result.statusCode;
  for (const [k, v] of result.headers.entries()) {
    if (k === 'content-length') continue;
    realRes.setHeader(k, v);
  }
  realRes.setHeader('content-type', 'application/json; charset=utf-8');
  realRes.setHeader('content-length', payload.length);
  realRes.end(payload);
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

async function handleTaskCreateIntercept(
  server,
  req,
  realRes,
  dataDir,
  projectId,
  originalListeners,
) {
  let bodyBuf;
  try {
    bodyBuf = await readBodyBuffer(req);
  } catch (err) {
    sendJson(realRes, err?.statusCode === 413 ? 413 : 400, {
      error: err?.code ?? 'INVALID_JSON',
      message: err?.message ?? 'Invalid body',
    });
    return;
  }

  // Reject a non-empty intentId that does not name an intent in this project,
  // matching the PATCH/PUT task-update validation. Omitting intentId (or
  // sending null/blank) stays allowed for backward compatibility.
  let parsedCreate = null;
  if (bodyBuf.length > 0) {
    try {
      parsedCreate = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      parsedCreate = null;
    }
  }
  if (
    isRecord(parsedCreate) &&
    Object.hasOwn(parsedCreate, 'intentId') &&
    typeof parsedCreate.intentId === 'string'
  ) {
    const intentId = parsedCreate.intentId.trim();
    if (intentId !== '') {
      const principal = requireAuth(dataDir, req, realRes);
      if (!principal) return;
      const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
      const { merged, derivedMeta } = mergeHierarchy(dataDir, summaries);
      if (
        projectHasIntentGraph(merged, derivedMeta, projectId) &&
        !intentBelongsToProject(merged, derivedMeta, projectId, intentId)
      ) {
        sendJson(realRes, 400, {
          error: 'UNKNOWN_INTENT',
          message: `Intent node "${intentId}" was not found in project "${projectId}"`,
        });
        return;
      }
    }
  }

  const captured = captureResponse();
  const replayReq = makeReplayReq(req, bodyBuf);
  callOriginal(originalListeners, replayReq, captured);
  await waitForEnd(captured);
  const result = captured.result();

  // Forward original response first, then do default-link as best effort.
  forwardCaptured(realRes, captured);

  if (result.statusCode < 200 || result.statusCode >= 300) return;
  let body;
  try {
    body = JSON.parse(result.body.toString('utf8'));
  } catch {
    return;
  }
  if (!isRecord(body)) return;
  const task = isRecord(body.task) ? body.task : body;
  const taskId = asString(task?.id);
  if (!taskId) return;

  // Small delay to avoid racing with an explicit link set immediately after creation.
  await new Promise((r) => setTimeout(r, 50));

  try {
    // Reload task from state (authoritative)
    const stateTask = getTaskFromState(dataDir, projectId, taskId);
    if (!stateTask) return;
    const links = getTaskLinks(dataDir, projectId, taskId);
    const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
    const { hierarchy, merged, derivedMeta } = mergeHierarchy(dataDir, summaries);
    const resolution = resolveTaskIntent({
      projectId,
      task: stateTask,
      links,
      hierarchy,
      mergedNodes: merged,
      derivedMeta,
    });
    // Never overwrite a resolvable specific intent.
    if (resolution.resolved && resolution.via === 'project-default') {
      const fresh = loadHierarchy(dataDir);
      fresh.taskLinks = { ...(fresh.taskLinks ?? {}) };
      if (fresh.taskLinks[linkKey(projectId, taskId)]) return; // do not overwrite
      // Also skip if the task now resolves specifically (e.g. links were added).
      const links2 = getTaskLinks(dataDir, projectId, taskId);
      const resolution2 = resolveTaskIntent({
        projectId,
        task: stateTask,
        links: links2,
        hierarchy: fresh,
        mergedNodes: merged,
        derivedMeta,
      });
      if (resolution2.resolved && resolution2.via !== 'project-default') return;
      fresh.taskLinks[linkKey(projectId, taskId)] = {
        intentId: resolution2.intentId ?? resolution.intentId,
        linkedBy: 'mission-briefs-default',
        linkedAt: nowIso(),
        reason: 'default: no resolvable specific intent at task creation',
      };
      saveHierarchy(dataDir, fresh);
    }
  } catch {
    // best-effort
  }
}

// UNKNOWN_INTENT validation is only authoritative when this project actually
// has an intent graph: nodes derived from its model intent, or stored nodes
// that list the project. A freshly spawned server with neither a model-db
// nor a seeded hierarchy has no graph to validate against, so intentId stays
// a free-form label there (the kernel's task filters key off the raw string);
// rejecting every value would make --intent unusable on a clean server.
function projectHasIntentGraph(merged, derivedMeta, projectId) {
  if (derivedMeta?.[projectId]?.projectIntentNodeId) return true;
  const projectFallback = merged[`project:${projectId}`];
  if (projectFallback?.level === 'project') return true;
  return Object.values(merged).some(
    (node) => Array.isArray(node?.projects) && node.projects.includes(projectId),
  );
}

function intentBelongsToProject(merged, derivedMeta, projectId, intentId) {
  const node = merged[intentId];
  if (!node) return false;
  const projectNodeId = derivedMeta?.[projectId]?.projectIntentNodeId ?? null;
  const listsProject = (candidate) =>
    Array.isArray(candidate?.projects) && candidate.projects.includes(projectId);
  if (listsProject(node)) return true;
  if (projectNodeId && intentId === projectNodeId) return true;

  // Descendant of this project's intent node.
  const seen = new Set();
  let cur = node;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (projectNodeId && cur.id === projectNodeId) return true;
    if (listsProject(cur)) return true;
    cur = cur.parentId ? merged[cur.parentId] : null;
  }

  // Ancestor of this project's intent node (for example a company intent).
  if (projectNodeId && merged[projectNodeId]) {
    const ancestors = new Set();
    let parent = merged[projectNodeId].parentId ?? null;
    while (parent && !ancestors.has(parent)) {
      if (parent === intentId) return true;
      ancestors.add(parent);
      parent = merged[parent]?.parentId ?? null;
    }
  }
  return false;
}

function matchTaskPatch(method, segments) {
  if (method !== 'PATCH' && method !== 'PUT') return null;
  if (segments.length < 2) return null;
  if (segments[0] !== 'api' || (segments[1] !== 'lan' && segments[1] !== 'v1')) return null;
  const rest = segments.slice(2);
  if (rest.length === 4 && rest[0] === 'projects' && rest[2] === 'tasks') {
    return {
      projectId: decodeURIComponent(rest[1]),
      taskId: decodeURIComponent(rest[3]),
    };
  }
  return null;
}

async function handleTaskPatchIntentValidation(
  server,
  req,
  realRes,
  dataDir,
  projectId,
  originalListeners,
) {
  let bodyBuf;
  try {
    bodyBuf = await readBodyBuffer(req);
  } catch (err) {
    sendJson(realRes, err?.statusCode === 413 ? 413 : 400, {
      error: err?.code ?? 'INVALID_JSON',
      message: err?.message ?? 'Invalid body',
    });
    return;
  }

  let parsed = null;
  if (bodyBuf.length > 0) {
    try {
      parsed = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      parsed = null;
    }
  }

  if (isRecord(parsed) && Object.hasOwn(parsed, 'intentId') && parsed.intentId !== null) {
    const principal = requireAuth(dataDir, req, realRes);
    if (!principal) return;
    if (typeof parsed.intentId !== 'string') {
      // Let the kernel return its existing type error.
    } else {
      const intentId = parsed.intentId.trim();
      if (intentId !== '') {
        const summaries = await loadModelSummariesForProjects(server, req, [projectId], dataDir);
        const { merged, derivedMeta } = mergeHierarchy(dataDir, summaries);
        if (
          projectHasIntentGraph(merged, derivedMeta, projectId) &&
          !intentBelongsToProject(merged, derivedMeta, projectId, intentId)
        ) {
          sendJson(realRes, 400, {
            error: 'UNKNOWN_INTENT',
            message: `Intent node "${intentId}" was not found in project "${projectId}"`,
          });
          return;
        }
      }
    }
  }

  const replayReq = makeReplayReq(req, bodyBuf);
  callOriginal(originalListeners, replayReq, realRes);
}

export function attachMissionBriefs(server, { dataDir }) {
  if (!server?.server || typeof server.server.on !== 'function') return;
  const httpServer = server.server;
  const originalListeners = httpServer.listeners('request').slice();
  httpServer.removeAllListeners('request');

  httpServer.on('request', (req, res) => {
    (async () => {
      const url = parseUrl(req);
      if (!url) {
        callOriginal(originalListeners, req, res);
        return;
      }
      // Internal fetches from our own code bypass this wrapper.
      if (isInternal(req)) {
        callOriginal(originalListeners, req, res);
        return;
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const segments = getPathSegments(url);

      if (method === 'GET' && url.pathname === '/admin/intents') {
        const page = readFileSync(new URL('./lan-mission-admin.html', import.meta.url));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'",
        });
        res.end(page);
        return;
      }

      // Our explicit routes
      const route = matchRoute(method, segments);
      if (route) {
        const principal = requireAuth(dataDir, req, res);
        if (!principal) return; // response already sent
        try {
          switch (route.kind) {
            case 'task-brief':
              await handleTaskBrief(server, req, res, dataDir, route.projectId, route.taskId, url);
              return;
            case 'hierarchy':
              await handleHierarchy(server, req, res, dataDir, route.projectId, principal);
              return;
            case 'approve-node':
              handleApproveNode(req, res, dataDir, route.nodeId, principal);
              return;
            case 'put-node':
              await handlePutNode(server, req, res, dataDir, route.nodeId, principal);
              return;
            case 'link-task-intent':
              await handleLinkTaskIntent(
                server,
                req,
                res,
                dataDir,
                route.projectId,
                route.taskId,
                principal,
              );
              return;
            case 'audit':
              await handleAudit(server, req, res, dataDir, route.projectId);
              return;
            case 'notify-changes':
              await handleNotifyChanges(server, req, res, dataDir, route.projectId);
              return;
            default:
              break;
          }
        } catch (err) {
          if (!res.headersSent && !res.writableEnded) {
            sendInternalError(res, 'MISSION_BRIEF_ERROR', err);
          }
          return;
        }
        // fallthrough
      }

      // Intercept task context GET to inject missionBrief
      const ctxMatch = matchTaskContext(method, segments);
      if (ctxMatch) {
        await augmentTaskContext(
          server,
          req,
          res,
          dataDir,
          ctxMatch.projectId,
          ctxMatch.taskId,
          originalListeners,
        );
        return;
      }

      // Validate intentId on task PATCH/PUT against intents that belong to the project.
      const patchMatch = matchTaskPatch(method, segments);
      if (patchMatch) {
        await handleTaskPatchIntentValidation(
          server,
          req,
          res,
          dataDir,
          patchMatch.projectId,
          originalListeners,
        );
        return;
      }

      // Intercept task creation POST to default-link
      const createMatch = matchTaskCreate(method, segments);
      if (createMatch) {
        await handleTaskCreateIntercept(
          server,
          req,
          res,
          dataDir,
          createMatch.projectId,
          originalListeners,
        );
        return;
      }

      callOriginal(originalListeners, req, res);
    })().catch((err) => {
      if (!res.headersSent && !res.writableEnded) {
        try {
          sendInternalError(res, 'MISSION_BRIEF_ERROR', err);
        } catch {
          /* ignore */
        }
      }
    });
  });
}
