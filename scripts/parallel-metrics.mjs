#!/usr/bin/env node
/**
 * IntentMeans LAN parallelism throughput & conflict analyzer.
 *
 * Standalone, read-only metrics tool for one or all projects on a LAN
 * coordinator. Every request is a GET against the read-only LAN endpoints
 * documented in docs/lan-full-model.md and scripts/lan-client.mjs:
 *
 *   GET /api/lan/projects
 *   GET /api/lan/nodes
 *   GET /api/lan/projects/:p/tasks
 *   GET /api/lan/projects/:p/claims
 *
 * It computes per-project and overall task throughput, task duration
 * percentiles for completed tasks, active/stale node counts, active
 * file-claim overlap/conflict summaries, and a per-agent/model breakdown.
 *
 * The analysis core (computeParallelMetrics) is a pure function over plain
 * JSON shapes so unit tests run deterministically without a network.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_NODE_STALE_HOURS = 0.5;

const HOUR_MS = 3_600_000;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

const USAGE = `Usage:
  node scripts/parallel-metrics.mjs [options]

Analyze parallelism throughput, task durations, node health, file-claim
overlaps, and per-agent/model breakdowns on a LAN coordinator using only
read-only GET endpoints. Never mutates server state.

Options:
  --config <path>       Node config file written by scripts/lan-join.mjs
                        (default ~/.intentmeans/lan-node.json).
  --server <url>        Coordinator URL override (default from config).
  --tls-cert <value>    Pinned TLS certificate: PEM text, a PEM file path,
                        or compact base64url DER (default: tlsCertPem saved
                        in the node config by lan-join).
  --tls-pin <fp>        TLS certificate SHA-256 fingerprint cross-check
                        (sha256:<64 hex>).
  --project <id-or-name>
                        Project id or name to analyze. Repeat the flag or
                        pass a comma-separated list to analyze a subset;
                        "all" (the default) analyzes every project.
  --format <fmt>        Output format: text (default), markdown, or json.
                        Takes precedence over --json.
  --json                Shorthand for --format json.
  -h, --help            Show this help.

Exit codes:
  0  analysis completed
  1  request/config error
  2  usage error`;

// ---------------------------------------------------------------------------
// Small shared helpers (pure)
// ---------------------------------------------------------------------------

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asStringOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
}

function toEpochMs(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

// ---------------------------------------------------------------------------
// TLS certificate helpers (pure; exported for tests)
// ---------------------------------------------------------------------------

/** Decode compact base64url (no padding) into a Buffer. */
export function base64UrlToBuffer(input) {
  let normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  while (normalized.length % 4 !== 0) {
    normalized += '=';
  }
  return Buffer.from(normalized, 'base64');
}

/** Extract the DER bytes from a PEM certificate (whitespace tolerant). */
export function certPemToDer(pem) {
  const match = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/);
  const body = match !== null ? match[1] : pem.replace(/-----[^-]*-----/g, '');
  return Buffer.from(body.replace(/\s+/g, ''), 'base64');
}

/** Wrap DER bytes as a canonical PEM certificate. */
export function derToCertPem(der) {
  const base64 = der.toString('base64');
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

/** SHA-256 fingerprint of a PEM certificate, as `sha256:<64 hex>`. */
export function computeCertFingerprintSha256(pem) {
  return `sha256:${createHash('sha256').update(certPemToDer(pem)).digest('hex')}`;
}

/** Normalize `sha256:<64 hex>` (case/prefix tolerant); null when invalid. */
function normalizeFingerprintSha256(raw) {
  const trimmed = raw.trim().toLowerCase();
  const hex = trimmed.startsWith('sha256:') ? trimmed.slice(7) : trimmed;
  return /^[0-9a-f]{64}$/.test(hex) ? `sha256:${hex}` : null;
}

// ---------------------------------------------------------------------------
// Pure metrics core
// ---------------------------------------------------------------------------

function leaseExpired(task, nowMs) {
  const leaseExpiresAtMs = toEpochMs(task.leaseExpiresAt);
  return leaseExpiresAtMs !== null && leaseExpiresAtMs <= nowMs;
}

function throughputForTasks(tasks, nowMs) {
  let open = 0;
  let claimed = 0;
  let expiredLeases = 0;
  let completed = 0;
  let failed = 0;
  for (const task of tasks) {
    const status = typeof task.status === 'string' ? task.status : '';
    if (status === 'open') {
      open += 1;
    } else if (status === 'claimed') {
      claimed += 1;
      if (leaseExpired(task, nowMs)) {
        expiredLeases += 1;
      }
    } else if (status === 'completed') {
      completed += 1;
    } else if (status === 'failed') {
      failed += 1;
    }
  }
  const total = tasks.length;
  return {
    total,
    open,
    claimed,
    expiredLeases,
    completed,
    failed,
    completionRatePct: total === 0 ? 0 : round2((completed / total) * 100),
  };
}

function durationSecondsForTasks(tasks) {
  const durations = [];
  for (const task of tasks) {
    if (task.status !== 'completed') {
      continue;
    }
    const claimedAtMs = toEpochMs(task.claimedAt);
    const completedAtMs = toEpochMs(task.completedAt);
    if (claimedAtMs === null || completedAtMs === null || completedAtMs < claimedAtMs) {
      continue;
    }
    durations.push((completedAtMs - claimedAtMs) / 1000);
  }
  return durations;
}

function summarizeDurations(durations) {
  if (durations.length === 0) {
    return {
      count: 0,
      minSeconds: null,
      medianSeconds: null,
      p95Seconds: null,
      maxSeconds: null,
    };
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const count = sorted.length;
  const middle = Math.floor(count / 2);
  const median = count % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  // Nearest-rank percentile: index = ceil(p/100 * n) - 1, clamped.
  const p95Index = Math.min(count - 1, Math.max(0, Math.ceil(0.95 * count) - 1));
  return {
    count,
    minSeconds: round2(sorted[0]),
    medianSeconds: round2(median),
    p95Seconds: round2(sorted[p95Index]),
    maxSeconds: round2(sorted[count - 1]),
  };
}

function taskAgentModel(task) {
  for (const key of ['claimedByAgent', 'agent', 'assignedAgent']) {
    const value = task[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return 'unassigned';
}

function buildAgentModels(tasks, nowMs) {
  const byAgent = new Map();
  for (const task of tasks) {
    const agent = taskAgentModel(task);
    const bucket = byAgent.get(agent);
    if (bucket === undefined) {
      byAgent.set(agent, [task]);
    } else {
      bucket.push(task);
    }
  }
  return [...byAgent.entries()]
    .map(([agent, agentTasks]) => ({
      agent,
      ...throughputForTasks(agentTasks, nowMs),
    }))
    .sort((a, b) => {
      if (b.total !== a.total) {
        return b.total - a.total;
      }
      if (a.agent < b.agent) {
        return -1;
      }
      return a.agent > b.agent ? 1 : 0;
    });
}

function analyzeClaims(rawClaims, nowMs) {
  if (!Array.isArray(rawClaims)) {
    return {
      checked: false,
      total: 0,
      active: 0,
      expired: 0,
      conflictFiles: 0,
      conflictPairs: 0,
      conflictingClaims: 0,
      conflicts: [],
    };
  }
  const claims = rawClaims.filter(isRecord);
  let active = 0;
  let expired = 0;
  // file -> Map(claimKey -> claim descriptor)
  const ownersByFile = new Map();
  claims.forEach((claim, index) => {
    const status = typeof claim.status === 'string' ? claim.status : '';
    if (status === 'released') {
      return;
    }
    const expiresAtMs = toEpochMs(claim.expiresAt);
    if (expiresAtMs === null || expiresAtMs <= nowMs) {
      expired += 1;
      return;
    }
    active += 1;
    const claimId = asStringOrNull(claim.claimId) ?? asStringOrNull(claim.id);
    const claimKey = claimId ?? `claim-${index + 1}`;
    const descriptor = {
      claimId,
      nodeId: asStringOrNull(claim.nodeId),
      agentId: asStringOrNull(claim.agentId),
      branch: asStringOrNull(claim.branch),
    };
    const files = new Set(
      stringArray(claim.files)
        .map((file) => file.trim())
        .filter((file) => file !== ''),
    );
    for (const file of files) {
      let owners = ownersByFile.get(file);
      if (owners === undefined) {
        owners = new Map();
        ownersByFile.set(file, owners);
      }
      owners.set(claimKey, descriptor);
    }
  });

  const conflicts = [];
  let conflictPairs = 0;
  const conflictingClaimKeys = new Set();
  for (const file of [...ownersByFile.keys()].sort()) {
    const owners = ownersByFile.get(file);
    if (owners.size < 2) {
      continue;
    }
    for (const claimKey of owners.keys()) {
      conflictingClaimKeys.add(claimKey);
    }
    conflictPairs += (owners.size * (owners.size - 1)) / 2;
    conflicts.push({
      file,
      claimCount: owners.size,
      claims: [...owners.values()],
    });
  }

  return {
    checked: true,
    total: claims.length,
    active,
    expired,
    conflictFiles: conflicts.length,
    conflictPairs,
    conflictingClaims: conflictingClaimKeys.size,
    conflicts,
  };
}

function summarizeNodes(nodeLists, nowMs, nodeThresholdMs) {
  if (nodeLists.length === 0) {
    return { checked: false, total: 0, active: 0, stale: 0, revoked: 0 };
  }
  const nodesByKey = new Map();
  let fallbackIndex = 0;
  for (const list of nodeLists) {
    for (const node of list) {
      const key =
        asStringOrNull(node.nodeId) ??
        asStringOrNull(node.id) ??
        asStringOrNull(node.nodeName) ??
        asStringOrNull(node.name) ??
        `node-${fallbackIndex + 1}`;
      fallbackIndex += 1;
      if (!nodesByKey.has(key)) {
        nodesByKey.set(key, node);
      }
    }
  }
  let active = 0;
  let stale = 0;
  let revoked = 0;
  for (const node of nodesByKey.values()) {
    if (node.revoked === true) {
      revoked += 1;
      continue;
    }
    const lastSeenAtMs = toEpochMs(node.lastSeenAt);
    if (lastSeenAtMs === null || nowMs - lastSeenAtMs > nodeThresholdMs) {
      stale += 1;
    } else {
      active += 1;
    }
  }
  return {
    checked: true,
    total: nodesByKey.size,
    active,
    stale,
    revoked,
  };
}

function aggregateClaims(projects) {
  const checked = projects.some((project) => project.claims.checked);
  const conflicts = [];
  let total = 0;
  let active = 0;
  let expired = 0;
  let conflictFiles = 0;
  let conflictPairs = 0;
  let conflictingClaims = 0;
  for (const project of projects) {
    total += project.claims.total;
    active += project.claims.active;
    expired += project.claims.expired;
    conflictFiles += project.claims.conflictFiles;
    conflictPairs += project.claims.conflictPairs;
    conflictingClaims += project.claims.conflictingClaims;
    for (const conflict of project.claims.conflicts) {
      conflicts.push({ projectId: project.projectId, ...conflict });
    }
  }
  return {
    checked,
    total,
    active,
    expired,
    conflictFiles,
    conflictPairs,
    conflictingClaims,
    conflicts,
  };
}

function aggregateAgentModels(projects) {
  const merged = new Map();
  for (const project of projects) {
    for (const group of project.agentModels) {
      const current = merged.get(group.agent) ?? {
        agent: group.agent,
        total: 0,
        open: 0,
        claimed: 0,
        expiredLeases: 0,
        completed: 0,
        failed: 0,
      };
      current.total += group.total;
      current.open += group.open;
      current.claimed += group.claimed;
      current.expiredLeases += group.expiredLeases;
      current.completed += group.completed;
      current.failed += group.failed;
      merged.set(group.agent, current);
    }
  }
  return [...merged.values()]
    .map((group) => ({
      ...group,
      completionRatePct: group.total === 0 ? 0 : round2((group.completed / group.total) * 100),
    }))
    .sort((a, b) => {
      if (b.total !== a.total) {
        return b.total - a.total;
      }
      if (a.agent < b.agent) {
        return -1;
      }
      return a.agent > b.agent ? 1 : 0;
    });
}

/**
 * Compute parallelism throughput and conflict metrics from plain JSON
 * shapes. Pure and deterministic: no network, no clock reads when nowMs is
 * provided, no mutation of inputs.
 *
 * projectsData is either an array of project entries or
 * `{ projects: [...], nodes?: [...] }`. Each project entry supports:
 *   projectId / id        LAN project id.
 *   projectName / name    Optional display name.
 *   tasks                 LanTaskRecord[] from GET /projects/:p/tasks.
 *   claims                LanClaimRecord[] from GET /projects/:p/claims
 *                         (omit/undefined when the claims API is
 *                         unavailable).
 *   nodes                 TeamNode[] (optional; top-level nodes also
 *                         accepted and deduped across projects).
 *
 * options may carry `nodeStaleHours` (default 0.5).
 */
export function computeParallelMetrics(projectsData, nowMs, options = {}) {
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const optionsRecord = isRecord(options) ? options : {};
  const nodeHours =
    typeof optionsRecord.nodeStaleHours === 'number' &&
    Number.isFinite(optionsRecord.nodeStaleHours) &&
    optionsRecord.nodeStaleHours >= 0
      ? optionsRecord.nodeStaleHours
      : DEFAULT_NODE_STALE_HOURS;
  const nodeThresholdMs = nodeHours * HOUR_MS;

  let entries = [];
  let sharedNodes;
  if (Array.isArray(projectsData)) {
    entries = projectsData.filter(isRecord);
  } else if (isRecord(projectsData)) {
    if (Array.isArray(projectsData.projects)) {
      entries = projectsData.projects.filter(isRecord);
    }
    if (Array.isArray(projectsData.nodes)) {
      sharedNodes = projectsData.nodes.filter(isRecord);
    }
  }

  const allTasks = [];
  const nodeLists = [];
  if (sharedNodes !== undefined) {
    nodeLists.push(sharedNodes);
  }

  const projects = entries.map((entry, index) => {
    const projectId =
      asStringOrNull(entry.projectId) ?? asStringOrNull(entry.id) ?? `project-${index + 1}`;
    const projectName = asStringOrNull(entry.projectName) ?? asStringOrNull(entry.name);
    const tasks = Array.isArray(entry.tasks) ? entry.tasks.filter(isRecord) : [];
    allTasks.push(...tasks);
    let claimsRaw;
    if (Array.isArray(entry.claims)) {
      claimsRaw = entry.claims;
    }
    if (Array.isArray(entry.nodes)) {
      nodeLists.push(entry.nodes.filter(isRecord));
    }
    return {
      projectId,
      projectName,
      throughput: throughputForTasks(tasks, now),
      durations: summarizeDurations(durationSecondsForTasks(tasks)),
      claims: analyzeClaims(claimsRaw, now),
      agentModels: buildAgentModels(tasks, now),
    };
  });

  return {
    generatedAt: new Date(now).toISOString(),
    nodeStaleHours: nodeHours,
    projectCount: projects.length,
    projects,
    overall: {
      throughput: throughputForTasks(allTasks, now),
      durations: summarizeDurations(durationSecondsForTasks(allTasks)),
      claims: aggregateClaims(projects),
      agentModels: aggregateAgentModels(projects),
    },
    nodes: summarizeNodes(nodeLists, now, nodeThresholdMs),
  };
}

// ---------------------------------------------------------------------------
// CLI: argument parsing
// ---------------------------------------------------------------------------

class UsageError extends Error {}

const CLI_VALUE_FLAGS = new Map([
  ['config', 'config'],
  ['server', 'server'],
  ['tls-cert', 'tlsCert'],
  ['tls-pin', 'tlsPin'],
  ['format', 'format'],
]);

const OUTPUT_FORMATS = new Map([
  ['text', 'text'],
  ['markdown', 'markdown'],
  ['md', 'markdown'],
  ['json', 'json'],
]);

/**
 * Parse the CLI argv (pure; throws UsageError). Returns
 * { config, server, tlsCert, tlsPin, projects, format, json, help } where
 * projects is an array of project ids/names ([] means all projects), format
 * is "text" | "markdown" | "json", and json is shorthand for format === "json".
 */
export function parseParallelMetricsArgs(argv) {
  const values = {
    config: undefined,
    server: undefined,
    tlsCert: undefined,
    tlsPin: undefined,
    format: undefined,
  };
  const projectRefs = [];
  let sawAllProjects = false;
  let jsonRequested = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';
    if (token === '-h' || token === '--help') {
      help = true;
      continue;
    }
    if (!token.startsWith('--') || token === '--') {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (rawName === 'json') {
      if (inline === undefined || inline === 'true') {
        jsonRequested = true;
      } else if (inline === 'false') {
        jsonRequested = false;
      } else {
        throw new UsageError(`Option --json does not take a value: ${inline}`);
      }
      continue;
    }
    if (rawName === 'project') {
      let value = inline;
      if (value === undefined) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new UsageError('Missing value for --project');
        }
        value = next;
        index += 1;
      }
      if (value.trim() === '') {
        throw new UsageError('Missing value for --project');
      }
      const entries = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
      if (entries.length === 0) {
        throw new UsageError('Missing value for --project');
      }
      for (const entry of entries) {
        if (entry.toLowerCase() === 'all') {
          sawAllProjects = true;
        } else {
          projectRefs.push(entry);
        }
      }
      continue;
    }
    if (!CLI_VALUE_FLAGS.has(rawName)) {
      throw new UsageError(`Unknown option: --${rawName}`);
    }
    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new UsageError(`Missing value for --${rawName}`);
      }
      value = next;
      index += 1;
    }
    if (value.trim() === '') {
      throw new UsageError(`Missing value for --${rawName}`);
    }
    values[CLI_VALUE_FLAGS.get(rawName)] = value;
  }
  if (sawAllProjects && projectRefs.length > 0) {
    throw new UsageError('Option --project "all" cannot be combined with other projects');
  }
  const projects = sawAllProjects ? [] : projectRefs;
  let format = jsonRequested ? 'json' : 'text';
  if (values.format !== undefined) {
    const normalized = OUTPUT_FORMATS.get(values.format.trim().toLowerCase());
    if (normalized === undefined) {
      throw new UsageError(
        `Invalid --format: expected text, markdown, or json, got ${values.format}`,
      );
    }
    format = normalized;
  }
  return {
    ...values,
    projects,
    format,
    json: format === 'json',
    help,
  };
}

// ---------------------------------------------------------------------------
// CLI: config, TLS, transport
// ---------------------------------------------------------------------------

function expandHome(target) {
  if (target === '~') {
    return homedir();
  }
  if (target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(homedir(), target.slice(2));
  }
  return target;
}

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

function loadNodeConfig(configPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(
      `Node config not found or invalid at ${configPath}. ` +
        'Join the team first: node scripts/lan-join.mjs --server <url> --code <CODE>',
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(`Node config at ${configPath} must be a JSON object`);
  }
  const serverUrlRaw = parsed.serverUrl ?? parsed.server ?? parsed.baseUrl ?? parsed.url;
  if (typeof serverUrlRaw !== 'string' || serverUrlRaw.trim() === '') {
    throw new Error(`Node config at ${configPath} does not contain a server URL`);
  }
  const token = parsed.token;
  if (typeof token !== 'string' || token === '') {
    throw new Error(`Node config at ${configPath} does not contain a node credential`);
  }
  const savedPin =
    typeof parsed.tlsFingerprint === 'string' && parsed.tlsFingerprint.trim() !== ''
      ? parsed.tlsFingerprint.trim()
      : typeof parsed.tlsPin === 'string' && parsed.tlsPin.trim() !== ''
        ? parsed.tlsPin.trim()
        : undefined;
  const savedCert =
    typeof parsed.tlsCertPem === 'string' && parsed.tlsCertPem.trim() !== ''
      ? parsed.tlsCertPem.trim()
      : typeof parsed.tlsCert === 'string' && parsed.tlsCert.trim() !== ''
        ? parsed.tlsCert.trim()
        : undefined;
  return {
    configPath,
    serverUrl: serverUrlRaw.trim().replace(/\/+$/g, ''),
    token,
    savedPin,
    savedCert,
  };
}

/** Resolve a --tls-cert value or saved cert: PEM inline, PEM/base64url file, or base64url DER. */
function resolveCertInput(raw) {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return trimmed;
  }
  const candidate = path.resolve(expandHome(trimmed));
  if (existsSync(candidate)) {
    const fromFile = readFileSync(candidate, 'utf8').trim();
    if (fromFile.includes('-----BEGIN')) {
      return fromFile;
    }
    return derToCertPem(base64UrlToBuffer(fromFile));
  }
  if (!BASE64URL_PATTERN.test(trimmed)) {
    throw new UsageError(
      'Invalid --tls-cert: expected PEM text, a PEM file path, or compact base64url DER',
    );
  }
  const der = base64UrlToBuffer(trimmed);
  if (der.length === 0) {
    throw new UsageError('Invalid --tls-cert: decoded certificate is empty');
  }
  return derToCertPem(der);
}

/**
 * Fail-closed TLS resolution (mirrors lan-client/audit-records): an https://
 * coordinator needs the pinned certificate when self-signed; a fingerprint
 * alone is never sufficient; pin material is ignored for loopback http://
 * tunnels.
 */
function resolveTlsMaterial({ serverUrl, flagCert, flagPin, savedCert, savedPin }) {
  let protocol = null;
  let hostname = '';
  try {
    const parsed = new URL(serverUrl);
    protocol = parsed.protocol;
    hostname = parsed.hostname.toLowerCase();
  } catch {
    throw new UsageError(`Invalid --server URL: ${serverUrl}`);
  }
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  const explicitCert = flagCert !== undefined ? resolveCertInput(flagCert) : null;
  let explicitPin = null;
  if (flagPin !== undefined) {
    explicitPin = normalizeFingerprintSha256(flagPin);
    if (explicitPin === null) {
      throw new UsageError('Invalid --tls-pin: expected sha256:<64 hex>');
    }
  }
  const savedPinNormalized = savedPin !== undefined ? normalizeFingerprintSha256(savedPin) : null;
  const savedCertPem = savedCert !== undefined ? resolveCertInput(savedCert) : null;
  const certPem = explicitCert ?? savedCertPem;
  const hasExplicit = explicitCert !== null || explicitPin !== null;
  const hasAnyMaterial = hasExplicit || certPem !== null || savedPinNormalized !== null;

  if (protocol === 'https:') {
    if (certPem === null && (explicitPin !== null || savedPinNormalized !== null)) {
      throw new UsageError(
        'https:// coordinator with only a TLS fingerprint is not sufficient; ' +
          'pass --tls-cert (PEM, PEM file path, or compact base64url DER) or join over pinned HTTPS.',
      );
    }
    if (certPem !== null) {
      const computed = computeCertFingerprintSha256(certPem);
      const pin = explicitPin ?? savedPinNormalized;
      if (pin !== null && pin !== computed) {
        throw new UsageError(
          `TLS certificate fingerprint mismatch: expected ${pin}, certificate fingerprint is ${computed}`,
        );
      }
      return { caPem: certPem, warnings: [] };
    }
    return { caPem: null, warnings: [] };
  }

  if (protocol === 'http:') {
    if (hasAnyMaterial) {
      if (!loopback || hasExplicit) {
        throw new UsageError(
          `--tls-cert/--tls-pin requires an https:// server URL (got "${serverUrl}"). ` +
            'Use the saved pinned https:// server from lan-join, or drop --tls-cert/--tls-pin for loopback http:// over an SSH tunnel.',
        );
      }
      return {
        caPem: null,
        warnings: [
          'Saved TLS certificate/fingerprint ignored for loopback http:// (SSH tunnel mode)',
        ],
      };
    }
    const warnings = [];
    if (!loopback) {
      warnings.push(
        `Non-loopback http:// coordinator ${serverUrl}: the node credential travels in cleartext over the LAN`,
      );
    }
    return { caPem: null, warnings };
  }

  throw new UsageError(`Unsupported coordinator URL protocol: ${serverUrl}`);
}

class LanHttpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'LanHttpError';
    this.status = status;
    this.body = body;
  }
}

/** Minimal read-only HTTPS/HTTP GET client (no retries: metrics tool). */
class LanTransport {
  constructor({ serverUrl, token, caPem, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.serverUrl = serverUrl;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.agent = caPem !== null ? new https.Agent({ ca: caPem, rejectUnauthorized: true }) : null;
  }

  close() {
    if (this.agent !== null) {
      this.agent.destroy();
      this.agent = null;
    }
  }

  async get(route) {
    const { status, body } = await this.requestOnce(route);
    if (status < 200 || status >= 300) {
      const message =
        isRecord(body) && typeof body.message === 'string' ? body.message : `HTTP ${status}`;
      throw new LanHttpError(`GET ${route} failed: ${message} (status ${status})`, status, body);
    }
    return body;
  }

  requestOnce(route) {
    return new Promise((resolve, reject) => {
      const suffix = route.startsWith('/') ? route : `/${route}`;
      let target;
      try {
        target = new URL(`${this.serverUrl}${suffix}`);
      } catch {
        reject(new Error(`Invalid coordinator URL: ${this.serverUrl}`));
        return;
      }
      const isHttps = target.protocol === 'https:';
      if (!isHttps && target.protocol !== 'http:') {
        reject(new Error(`Unsupported coordinator URL protocol: ${target.protocol}`));
        return;
      }
      const headers = { accept: 'application/json' };
      if (this.token !== '') {
        headers.authorization = `Bearer ${this.token}`;
      }
      const options = { method: 'GET', headers };
      if (isHttps && this.agent !== null) {
        options.agent = this.agent;
      }
      const req = (isHttps ? https : http).request(target, options, (res) => {
        const chunks = [];
        let received = 0;
        res.on('data', (chunk) => {
          received += chunk.length;
          if (received > MAX_RESPONSE_BYTES) {
            res.destroy();
            req.destroy(new Error(`Response exceeds ${MAX_RESPONSE_BYTES} bytes: ${route}`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const trimmed = text.trim();
          let body = null;
          if (trimmed !== '') {
            try {
              body = JSON.parse(trimmed);
            } catch {
              body = trimmed;
            }
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      });
      req.setTimeout(this.timeoutMs, () => {
        req.destroy(new Error(`Request timed out after ${this.timeoutMs}ms: ${route}`));
      });
      req.on('error', reject);
      req.end();
    });
  }
}

// ---------------------------------------------------------------------------
// CLI: gathering
// ---------------------------------------------------------------------------

function projectApiPath(projectId, suffix = '') {
  return `/api/lan/projects/${encodeURIComponent(projectId)}${suffix}`;
}

function extractList(body, key) {
  if (isRecord(body) && Array.isArray(body[key])) {
    return body[key];
  }
  if (Array.isArray(body)) {
    return body;
  }
  return [];
}

/** GET a claims route, treating 404 as "claims not supported here". */
async function fetchClaimsOptional(transport, projectId) {
  try {
    return { available: true, body: await transport.get(projectApiPath(projectId, '/claims')) };
  } catch (error) {
    if (error instanceof LanHttpError && error.status === 404) {
      return { available: false, body: null };
    }
    throw error;
  }
}

/** GET /api/lan/nodes, treating 404 as "node list not supported here". */
async function fetchNodesOptional(transport) {
  try {
    return { available: true, body: await transport.get('/api/lan/nodes') };
  } catch (error) {
    if (error instanceof LanHttpError && error.status === 404) {
      return { available: false, body: null };
    }
    throw error;
  }
}

async function collectProjectMetrics(transport, projectId) {
  const tasksBody = await transport.get(projectApiPath(projectId, '/tasks'));
  const tasks = extractList(tasksBody, 'tasks').filter(isRecord);
  const claimsResult = await fetchClaimsOptional(transport, projectId);
  const claims = claimsResult.available
    ? extractList(claimsResult.body, 'claims').filter(isRecord)
    : undefined;
  return {
    projectId,
    tasks,
    ...(claims !== undefined ? { claims } : {}),
  };
}

function selectProjects(knownProjects, requested, serverUrl) {
  const selected = [];
  const seen = new Set();
  const missing = [];
  for (const ref of requested) {
    const found = knownProjects.find(
      (project) =>
        project.id === ref ||
        (typeof project.name === 'string' && project.name !== '' && project.name === ref),
    );
    if (found === undefined) {
      missing.push(ref);
    } else if (!seen.has(found.id)) {
      seen.add(found.id);
      selected.push(found);
    }
  }
  if (missing.length > 0) {
    const known = knownProjects.map((project) => {
      const name = typeof project.name === 'string' && project.name !== '' ? project.name : null;
      return name !== null && name !== project.id ? `${project.id} (${name})` : project.id;
    });
    const preview = known.slice(0, 20).join(', ');
    throw new Error(
      `Project(s) not found on coordinator ${serverUrl}: ${missing.join(', ')}. ` +
        `Known projects: ${known.length === 0 ? '(none)' : preview}${known.length > 20 ? ', …' : ''}`,
    );
  }
  return selected;
}

async function runMetrics(parsed) {
  const nowMs = Date.now();
  const configPath =
    parsed.config !== undefined
      ? path.resolve(expandHome(parsed.config.trim()))
      : defaultConfigPath();
  const loaded = loadNodeConfig(configPath);
  const serverUrl =
    parsed.server !== undefined ? parsed.server.trim().replace(/\/+$/g, '') : loaded.serverUrl;
  if (serverUrl === '') {
    throw new Error('Coordinator URL is empty; pass --server <url> or fix the node config');
  }
  const tls = resolveTlsMaterial({
    serverUrl,
    flagCert: parsed.tlsCert,
    flagPin: parsed.tlsPin,
    savedCert: loaded.savedCert,
    savedPin: loaded.savedPin,
  });
  for (const warning of tls.warnings) {
    console.error(`Warning: ${sanitizeTerminal(warning)}`);
  }
  const transport = new LanTransport({ serverUrl, token: loaded.token, caPem: tls.caPem });
  try {
    const projectsBody = await transport.get('/api/lan/projects');
    const projects = extractList(projectsBody, 'projects');
    const knownProjects = projects.filter(
      (project) => isRecord(project) && typeof project.id === 'string' && project.id !== '',
    );
    const nameById = new Map(
      knownProjects.map((project) => [
        project.id,
        typeof project.name === 'string' && project.name !== '' ? project.name : null,
      ]),
    );
    const selected =
      parsed.projects.length > 0
        ? selectProjects(knownProjects, parsed.projects, serverUrl)
        : knownProjects;

    const nodesResult = await fetchNodesOptional(transport);
    let nodes = [];
    if (nodesResult.available) {
      nodes = extractList(nodesResult.body, 'nodes').filter(isRecord);
    } else {
      console.error('Warning: /api/lan/nodes unavailable on this coordinator; node health skipped');
    }

    const projectEntries = [];
    for (const project of selected) {
      const entry = await collectProjectMetrics(transport, project.id);
      projectEntries.push({
        ...entry,
        projectName: nameById.get(project.id) ?? null,
      });
    }
    return computeParallelMetrics(
      {
        projects: projectEntries,
        ...(nodesResult.available ? { nodes } : {}),
      },
      nowMs,
    );
  } finally {
    transport.close();
  }
}

// ---------------------------------------------------------------------------
// CLI: human output
// ---------------------------------------------------------------------------

// Strip ANSI escape sequences and terminal control characters so
// untrusted server-supplied strings cannot forge extra terminal lines.
// Mirrors the sanitizer in scripts/lan-client.mjs and audit-records.mjs.
function sanitizeTerminal(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value);
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      const next = text[index + 1];
      if (next === '[') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner >= 0x40 && inner <= 0x7e) {
            break;
          }
        }
        index -= 1;
      } else if (next === ']') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner === 0x07 || (inner === 0x1b && text[index] === '\\')) {
            if (inner === 0x1b) {
              index += 1;
            }
            break;
          }
        }
        index -= 1;
      } else if (next !== undefined) {
        let cursor = index + 1;
        while (cursor < text.length) {
          const inner = text.charCodeAt(cursor);
          if (inner >= 0x20 && inner <= 0x2f) {
            cursor += 1;
            continue;
          }
          if (inner >= 0x30 && inner <= 0x7e) {
            cursor += 1;
          }
          break;
        }
        index = cursor - 1;
      }
      continue;
    }
    result += code < 0x20 || code === 0x7f ? ' ' : text[index];
  }
  return result;
}

function formatError(error) {
  if (error !== null && typeof error === 'object') {
    const status = typeof error.status === 'number' ? error.status : undefined;
    const body = isRecord(error.body) ? error.body : undefined;
    const bodyMessage =
      body !== undefined && typeof body.message === 'string' ? body.message : undefined;
    const message = bodyMessage ?? (error instanceof Error ? error.message : String(error));
    return sanitizeTerminal(status !== undefined ? `${message} (status ${status})` : message);
  }
  return sanitizeTerminal(error);
}

function throughputText(metrics) {
  return (
    `${metrics.total} task(s): open ${metrics.open}, claimed ${metrics.claimed} ` +
    `(expired leases ${metrics.expiredLeases}), completed ${metrics.completed}, ` +
    `failed ${metrics.failed}; completion ${metrics.completionRatePct}%`
  );
}

function durationText(durations) {
  if (durations.count === 0) {
    return 'no completed task duration samples';
  }
  return (
    `${durations.count} sample(s): min ${durations.minSeconds}s, median ${durations.medianSeconds}s, ` +
    `p95 ${durations.p95Seconds}s, max ${durations.maxSeconds}s`
  );
}

function claimsText(claims) {
  if (!claims.checked) {
    return 'file claims: not available on this coordinator';
  }
  return (
    `${claims.active} active claim(s) (${claims.expired} expired), conflicts: ` +
    `${claims.conflictFiles} file(s), ${claims.conflictPairs} pair(s), ` +
    `${claims.conflictingClaims} claim(s)`
  );
}

function agentModelLines(agentModels, indent) {
  if (agentModels.length === 0) {
    return [`${indent}none`];
  }
  return agentModels.map(
    (group) => `${indent}${sanitizeTerminal(group.agent)}: ${throughputText(group)}`,
  );
}

function conflictDetailLines(conflicts, indent) {
  return conflicts.map((conflict) => {
    const claimLabels = conflict.claims
      .map((claim) => sanitizeTerminal(claim.claimId ?? '(unnamed)'))
      .join(', ');
    return `${indent}${sanitizeTerminal(conflict.file)} (${conflict.claimCount} claims): ${claimLabels}`;
  });
}

/** Render the metrics report as plain text. Pure; returns a string. */
export function formatTextReport(report) {
  const lines = [];
  lines.push(
    `LAN parallelism metrics — ${report.projectCount} project(s), node-stale threshold ${report.nodeStaleHours}h`,
  );
  if (report.nodes.checked) {
    lines.push(
      `Nodes: ${report.nodes.active} active, ${report.nodes.stale} stale, ` +
        `${report.nodes.revoked} revoked (total ${report.nodes.total})`,
    );
  } else {
    lines.push('Nodes: unavailable (node health skipped)');
  }
  if (report.projects.length === 0) {
    lines.push('  No projects on this coordinator.');
  }
  for (const project of report.projects) {
    lines.push('');
    const nameSuffix =
      project.projectName !== null && project.projectName !== project.projectId
        ? ` (${sanitizeTerminal(project.projectName)})`
        : '';
    lines.push(`Project ${sanitizeTerminal(project.projectId)}${nameSuffix}`);
    lines.push(`  throughput: ${throughputText(project.throughput)}`);
    lines.push(`  task durations: ${durationText(project.durations)}`);
    lines.push(`  ${claimsText(project.claims)}`);
    if (project.claims.conflicts.length > 0) {
      lines.push(...conflictDetailLines(project.claims.conflicts, '    '));
    }
    lines.push('  agent/models:');
    lines.push(...agentModelLines(project.agentModels, '    '));
  }
  lines.push('');
  lines.push('Overall:');
  lines.push(`  throughput: ${throughputText(report.overall.throughput)}`);
  lines.push(`  task durations: ${durationText(report.overall.durations)}`);
  lines.push(`  ${claimsText(report.overall.claims)}`);
  lines.push('  agent/models:');
  lines.push(...agentModelLines(report.overall.agentModels, '    '));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI: markdown output
// ---------------------------------------------------------------------------

/** Inline-safe Markdown text: control-free, pipe/backtick hardened. */
function mdText(value) {
  return sanitizeTerminal(value).replace(/`/g, "'").replace(/\|/g, '\\|').trim();
}

/** Markdown inline-code span, "—" when empty. */
function mdCode(value) {
  const clean = mdText(value);
  return clean === '' ? '—' : `\`${clean}\``;
}

function mdNumber(value) {
  return value === null || value === undefined ? '—' : String(value);
}

function mdProjectLabel(projectId, projectName) {
  const name = projectName !== null && projectName !== projectId ? ` (${mdText(projectName)})` : '';
  return `${mdCode(projectId)}${name}`;
}

function mdThroughputCells(metrics) {
  return [
    metrics.total,
    metrics.open,
    metrics.claimed,
    metrics.expiredLeases,
    metrics.completed,
    metrics.failed,
    `${metrics.completionRatePct}%`,
  ];
}

/**
 * Render the metrics report as concise Markdown tables suitable for PRs or
 * journals. Pure: takes the JSON report object and returns a string.
 */
export function formatMarkdownReport(report) {
  const lines = [];
  lines.push('# LAN parallelism metrics');
  lines.push('');
  lines.push(
    `Generated ${mdText(report.generatedAt)} · ${report.projectCount} project(s) · ` +
      `node-stale threshold ${report.nodeStaleHours}h`,
  );

  lines.push('');
  lines.push('## Nodes');
  lines.push('');
  if (report.nodes.checked) {
    lines.push('| Total | Active | Stale | Revoked |');
    lines.push('| --- | --- | --- | --- |');
    lines.push(
      `| ${report.nodes.total} | ${report.nodes.active} | ${report.nodes.stale} | ${report.nodes.revoked} |`,
    );
  } else {
    lines.push('_Node list unavailable on this coordinator._');
  }

  lines.push('');
  lines.push('## Throughput');
  lines.push('');
  lines.push(
    '| Scope | Total | Open | Claimed | Expired leases | Completed | Failed | Completion rate |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const project of report.projects) {
    lines.push(
      `| ${mdProjectLabel(project.projectId, project.projectName)} | ${mdThroughputCells(project.throughput).join(' | ')} |`,
    );
  }
  lines.push(`| **Overall** | ${mdThroughputCells(report.overall.throughput).join(' | ')} |`);

  lines.push('');
  lines.push('## Task durations');
  lines.push('');
  lines.push('| Scope | Samples | Min (s) | Median (s) | P95 (s) | Max (s) |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  const durationCells = (durations) =>
    [
      durations.count,
      mdNumber(durations.minSeconds),
      mdNumber(durations.medianSeconds),
      mdNumber(durations.p95Seconds),
      mdNumber(durations.maxSeconds),
    ].join(' | ');
  for (const project of report.projects) {
    lines.push(
      `| ${mdProjectLabel(project.projectId, project.projectName)} | ${durationCells(project.durations)} |`,
    );
  }
  lines.push(`| **Overall** | ${durationCells(report.overall.durations)} |`);

  lines.push('');
  lines.push('## File claim conflicts');
  lines.push('');
  lines.push(
    '| Scope | Claims API | Active claims | Expired claims | Conflict files | Conflict pairs | Conflicting claims |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  const claimCells = (claims) =>
    [
      claims.checked ? 'available' : 'unavailable',
      claims.active,
      claims.expired,
      claims.conflictFiles,
      claims.conflictPairs,
      claims.conflictingClaims,
    ].join(' | ');
  for (const project of report.projects) {
    lines.push(
      `| ${mdProjectLabel(project.projectId, project.projectName)} | ${claimCells(project.claims)} |`,
    );
  }
  lines.push(`| **Overall** | ${claimCells(report.overall.claims)} |`);

  const conflictLines = [];
  for (const project of report.projects) {
    for (const conflict of project.claims.conflicts) {
      const claimLabels = conflict.claims
        .map((claim) => mdCode(claim.claimId ?? '(unnamed)'))
        .join(', ');
      conflictLines.push(
        `- ${mdProjectLabel(project.projectId, project.projectName)}: ${mdCode(conflict.file)} ` +
          `(${conflict.claimCount} claims: ${claimLabels})`,
      );
    }
  }
  if (conflictLines.length > 0) {
    lines.push('');
    lines.push('### Claim conflicts');
    lines.push('');
    lines.push(...conflictLines);
  }

  lines.push('');
  lines.push('## Agent/model breakdown');
  lines.push('');
  lines.push(
    '| Scope | Agent/model | Total | Open | Claimed | Expired leases | Completed | Failed | Completion rate |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  let agentRows = 0;
  for (const project of report.projects) {
    for (const group of project.agentModels) {
      lines.push(
        `| ${mdProjectLabel(project.projectId, project.projectName)} | ${mdCode(group.agent)} | ${mdThroughputCells(group).join(' | ')} |`,
      );
      agentRows += 1;
    }
  }
  for (const group of report.overall.agentModels) {
    lines.push(
      `| **Overall** | ${mdCode(group.agent)} | ${mdThroughputCells(group).join(' | ')} |`,
    );
    agentRows += 1;
  }
  if (agentRows === 0) {
    lines.push('| — | — | 0 | 0 | 0 | 0 | 0 | 0 | 0% |');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

async function main() {
  const parsed = parseParallelMetricsArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  const report = await runMetrics(parsed);
  if (parsed.format === 'json') {
    console.log(JSON.stringify(report, null, 2));
  } else if (parsed.format === 'markdown') {
    console.log(formatMarkdownReport(report));
  } else {
    console.log(formatTextReport(report));
  }
}

function invokedAsMainScript() {
  if (process.argv[1] === undefined) {
    return false;
  }
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (invokedAsMainScript()) {
  try {
    await main();
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`Error: ${sanitizeTerminal(error.message)}`);
      console.error(USAGE);
      process.exitCode = 2;
    } else {
      console.error(`Error: ${formatError(error)}`);
      process.exitCode = 1;
    }
  }
}
