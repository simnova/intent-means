#!/usr/bin/env node

/**
 * Offline full-model import/link helper for the LAN coordinator.
 *
 * `import` copies a PGLite full-model directory (a byte copy — the source is
 * never opened) into `<data-dir>/model-db`, verifies the copy opens and
 * counts its tables, computes intent provenance (approved only when the
 * latest intent actor is an owner principal in that model project), and
 * writes `<data-dir>/model-map.json`. It refuses to overwrite an existing
 * model-db unless --replace is passed (the old copy is kept as a timestamped
 * backup). Run it while the LAN server is stopped.
 *
 * `link` merges task relationships into `<data-dir>/model-links.json`
 * without a running server. Prefer `lan-client.mjs task-link` while the
 * server is running; the offline form is for pre-seeding before boot (or
 * pass --check-model with the server stopped to validate ids against the
 * model copy).
 *
 * `backfill` idempotently creates structured decisions/evidence in the
 * LAN-owned model-db from `<data-dir>/lan-events.ndjson`,
 * `<data-dir>/lan-state.json`, and `<data-dir>/model-links.json`. Offline
 * it opens `<data-dir>/model-db` in this process, so the LAN server MUST
 * be stopped (never open one PGLite directory from two processes). With
 * `--server <url> --config <node-config>` it applies the same plan safely
 * through the live authenticated HTTPS API instead, and never opens PGLite.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { trimChars, trimEndChars } from './lan-shared.mjs';

const USAGE = `Usage:
  node scripts/lan-model.mjs import --source <copy-of-full-model-db>
      --data-dir <lan-data-dir> [--map <lan>=<model>[@<repo>],...]
      [--map-file <file>] [--replace] [--json]
  node scripts/lan-model.mjs link --data-dir <lan-data-dir>
      --project <p> --task <id> [--outcomes <a,b>] [--decisions <a,b>]
      [--means <a,b>] [--evidence <a,b>] [--prs <url,...>]
      [--code <p1,p2>] [--intent <label>] [--check-model] [--json]
  node scripts/lan-model.mjs backfill --data-dir <lan-data-dir>
      [--dry-run] [--json]
      [--server <url> --config <node-config.json> [--tls-cert <cert>] [--tls-pin <fp>]]
      Create structured decisions/evidence from lan-events.ndjson +
      lan-state.json + model-links.json (deterministic ids, idempotent).
      Offline mode requires the LAN server stopped; --server mode applies
      through the live API and never opens model-db locally.

Commands:
  import   Copy --source (never opened) to <data-dir>/model-db, verify the
           copy (opens + per-table row counts), write model-map.json with
           per-project intent provenance. Refuses to overwrite an existing
           model-db unless --replace (old copy kept as model-db.backup-<ts>).
           Default --map: openclinxr=prj_openclinxr,
           opencloudxr=prj_openclinxr@simnova/open-cloudxr,
           intent-means=prj_intentmeans.
  link     Merge task links into <data-dir>/model-links.json (offline;
           stop the LAN server first, or use lan-client task-link while it
           runs). --check-model additionally validates ids against
           <data-dir>/model-db (server must be stopped).

Options:
  --source <dir>     Source PGLite directory copy to import (required).
  --data-dir <dir>   LAN data directory (default ~/.intentmeans/lan-data).
  --map <spec>       LAN->model mapping list (see above).
  --map-file <file>  JSON mapping file ({projects:{...}} or bare record).
  --replace          Replace an existing model-db (keeps a backup).
  --project <p>      LAN project id (link).
  --task <id>        LAN task id (link).
  --outcomes <a,b>   --decisions <a,b>  --means <a,b>  --evidence <a,b>
  --prs <url,...>    GitHub pull-request URLs (link).
  --code <p1,p2>     Repo-relative code paths (link).
  --intent <label>   Free-text intent label stored with the links (link).
  --check-model      Validate link ids against the model copy (link).
  --dry-run          Report the backfill plan without writing (backfill).
  --server <url>     Apply backfill through the live LAN API (backfill).
  --config <file>    Node config for --server mode (token/TLS pinning).
  --tls-cert <cert>  Pinned TLS certificate for --server mode.
  --tls-pin <fp>     Expected TLS fingerprint for --server mode.
  --json             Print machine-readable JSON.
  -h, --help         Show this help.
`;

const VALUE_ALIASES = new Map([
  ['server', 'server'],
  ['server-url', 'server'],
  ['serverUrl', 'server'],
  ['url', 'server'],
  ['config', 'config'],
  ['config-path', 'config'],
  ['tls-cert', 'tls-cert'],
  ['tlsCert', 'tls-cert'],
  ['tls-pin', 'tls-pin'],
  ['tlsPin', 'tls-pin'],
  ['tls-fingerprint', 'tls-pin'],
  ['source', 'source'],
  ['data-dir', 'data-dir'],
  ['datadir', 'data-dir'],
  ['dataDir', 'data-dir'],
  ['map', 'map'],
  ['map-file', 'map-file'],
  ['project', 'project'],
  ['task', 'task'],
  ['outcomes', 'outcomes'],
  ['outcome', 'outcomes'],
  ['decisions', 'decisions'],
  ['decision', 'decisions'],
  ['means', 'means'],
  ['evidence', 'evidence'],
  ['prs', 'prs'],
  ['pull-requests', 'prs'],
  ['code', 'code'],
  ['code-paths', 'code'],
  ['intent', 'intent'],
]);
const BOOLEAN_FLAGS = new Set(['replace', 'check-model', 'dry-run', 'json', 'help']);
const COMMAND_VALUES = {
  import: new Set(['source', 'data-dir', 'map', 'map-file']),
  link: new Set([
    'data-dir',
    'project',
    'task',
    'outcomes',
    'decisions',
    'means',
    'evidence',
    'prs',
    'code',
    'intent',
  ]),
  backfill: new Set(['data-dir', 'server', 'config', 'tls-cert', 'tls-pin']),
};
const COMMAND_BOOLEANS = {
  import: new Set(['replace', 'json', 'help']),
  link: new Set(['check-model', 'json', 'help']),
  backfill: new Set(['dry-run', 'json', 'help']),
};

class UsageError extends Error {}

let kernelPromise;
function loadKernel() {
  kernelPromise ??= import(new URL('../packages/kernel/dist/index.js', import.meta.url).href).catch(
    (error) => {
      throw new Error(
        `Failed to load ../packages/kernel/dist/index.js (${error instanceof Error ? error.message : String(error)}). ` +
          'Build the kernel first: pnpm --filter @intentmeans/kernel build',
      );
    },
  );
  return kernelPromise;
}

function expandHome(target) {
  if (target === '~') return homedir();
  if (target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(homedir(), target.slice(2));
  }
  return target;
}

function parseFlags(rest, command) {
  const allowed = COMMAND_VALUES[command];
  const values = {};
  const booleans = new Set();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? '';
    if (token === '-h' || token === '--help') {
      booleans.add('help');
      continue;
    }
    if (!token.startsWith('--') || token === '--') {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(rawName)) {
      const allowedHere = COMMAND_BOOLEANS[command] ?? new Set(['json', 'help']);
      if (!allowedHere.has(rawName)) {
        throw new UsageError(`Unknown option for ${command}: --${rawName}`);
      }
      if (inline === undefined || inline === 'true') {
        booleans.add(rawName);
      } else if (inline !== 'false') {
        throw new UsageError(`Option --${rawName} does not take a value: ${inline}`);
      }
      continue;
    }
    const canonical = VALUE_ALIASES.get(rawName);
    if (canonical === undefined || !allowed.has(canonical)) {
      throw new UsageError(`Unknown option for ${command}: --${rawName}`);
    }
    let value = inline;
    if (value === undefined) {
      i += 1;
      value = rest[i];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`Missing value for --${rawName}`);
      }
    }
    if (value === '') throw new UsageError(`Missing value for --${rawName}`);
    values[canonical] = value;
  }
  return { values, booleans };
}

function parseArgs(argv) {
  if (argv.length === 0) throw new UsageError('Missing command');
  const [first, ...tail] = argv;
  if (first === '--help' || first === '-h' || first === 'help') {
    return { command: '__help', values: {}, booleans: new Set(['help']) };
  }
  if (first !== 'import' && first !== 'link' && first !== 'backfill') {
    throw new UsageError(`Unknown command: ${first}`);
  }
  const { values, booleans } = parseFlags(tail, first);
  return { command: booleans.has('help') ? '__help' : first, values, booleans };
}

function requireValue(values, name) {
  const value = values[name];
  if (value === undefined || value === '') {
    throw new UsageError(`Missing required option: --${name}`);
  }
  return value;
}

function resolveDataDir(values) {
  const raw = values['data-dir'];
  return raw !== undefined && raw.trim() !== ''
    ? path.resolve(expandHome(raw.trim()))
    : path.join(homedir(), '.intentmeans', 'lan-data');
}

function parseCommaList(name, value) {
  const parts = value.split(',').map((part) => part.trim());
  if (parts.some((part) => part === '')) {
    throw new UsageError(
      `Invalid --${name}: expected a comma-separated list without empty entries`,
    );
  }
  return [...new Set(parts)];
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function atomicWriteJson(target, payload) {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, target);
}

function normalizeCodePath(value) {
  const unified = value.trim().replace(/\\/g, '/');
  if (unified === '' || unified.startsWith('/')) return null;
  const segments = unified.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0 || segments.some((s) => s === '..')) return null;
  return segments.join('/');
}

async function runImport(values, booleans) {
  const kernel = await loadKernel();
  const source = path.resolve(expandHome(requireValue(values, 'source').trim()));
  const dataDir = resolveDataDir(values);
  const dest = path.join(dataDir, 'model-db');
  const mapPath = path.join(dataDir, 'model-map.json');

  if (!existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(`Source model database directory not found: ${source}`);
  }
  if (!existsSync(path.join(source, 'PG_VERSION'))) {
    throw new Error(
      `Source ${source} does not look like a PGLite directory (missing PG_VERSION). Pass a byte copy of the full-model database directory.`,
    );
  }
  if (source === dest || isInside(source, dest) || isInside(dest, source)) {
    throw new Error('Source and destination model-db directories must be distinct and non-nested.');
  }
  const replace = booleans.has('replace');
  if (existsSync(dest) && !replace) {
    throw new Error(
      `Refusing to overwrite existing model database at ${dest}. Stop the LAN server, then re-run with --replace (the existing copy is kept as model-db.backup-<timestamp>), or remove it manually.`,
    );
  }

  let projects;
  if (values.map !== undefined) {
    projects = kernel.parseLanModelMapFlag(values.map);
  } else if (values['map-file'] !== undefined) {
    const mapFile = path.resolve(expandHome(values['map-file'].trim()));
    projects = kernel.parseLanModelMap(JSON.parse(readFileSync(mapFile, 'utf8'))).projects;
  } else {
    projects = structuredClone(kernel.DEFAULT_LAN_MODEL_MAP.projects);
  }
  if (Object.keys(projects).length === 0) {
    throw new UsageError('Mapping is empty: pass --map or --map-file with at least one project.');
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmpDest = path.join(dataDir, `.model-db.tmp-${process.pid}`);
  rmSync(tmpDest, { recursive: true, force: true });
  // Copy only: the source directory is never opened by this process.
  cpSync(source, tmpDest, { recursive: true });

  let counts;
  let provenance;
  try {
    counts = await kernel.countLanModelTables(tmpDest);
    for (const required of [
      'projects',
      'intent_versions',
      'principals',
      'decisions',
      'evidence',
      'project_repos',
    ]) {
      if (!(required in counts)) {
        throw new Error(`Model copy is missing required table "${required}"`);
      }
    }
    provenance = await kernel.computeLanModelProvenance(tmpDest, { version: 1, projects });
  } catch (error) {
    rmSync(tmpDest, { recursive: true, force: true });
    throw error instanceof Error ? error : new Error(String(error));
  }

  const importedAt = new Date().toISOString();
  const stampedProjects = {};
  for (const [lanProjectId, entry] of Object.entries(projects)) {
    stampedProjects[lanProjectId] = {
      modelProjectId: entry.modelProjectId,
      repoFullName: entry.repoFullName ?? null,
      ...(provenance[lanProjectId] !== undefined ? { provenance: provenance[lanProjectId] } : {}),
    };
  }

  let backup = null;
  try {
    if (existsSync(dest)) {
      backup = path.join(dataDir, `model-db.backup-${importedAt.replace(/[:.]/g, '-')}`);
      renameSync(dest, backup);
    }
    renameSync(tmpDest, dest);
  } catch (error) {
    // Best-effort rollback of a replaced copy.
    try {
      if (backup !== null && existsSync(backup) && !existsSync(dest)) {
        renameSync(backup, dest);
        backup = null;
      }
    } catch {
      // Leave the backup in place for manual recovery.
    }
    rmSync(tmpDest, { recursive: true, force: true });
    throw error;
  }

  const mapPayload = { version: 1, importedAt, projects: stampedProjects, counts };
  atomicWriteJson(mapPath, mapPayload);

  const result = {
    ok: true,
    imported: true,
    modelDb: dest,
    replaced: backup !== null,
    backup,
    counts,
    mapping: stampedProjects,
    mapPath,
    importedAt,
  };
  if (booleans.has('json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Imported full-model copy to ${dest}`);
  console.log(`Mapping written to ${mapPath} (imported ${importedAt}):`);
  for (const [lanProjectId, entry] of Object.entries(stampedProjects)) {
    const prov = entry.provenance;
    console.log(
      `  ${lanProjectId} -> ${entry.modelProjectId}${entry.repoFullName ? ` @${entry.repoFullName}` : ''} intent=${prov?.approvalStatus ?? 'none'} (actor ${prov?.actorId ?? '-'}, v${prov?.version ?? '-'})`,
    );
  }
  if (backup !== null) console.log(`Previous model-db backed up to ${backup}`);
  console.log(
    'Restart the LAN server to serve the imported model (the LAN server is now its single authoritative writable store; never open model-db from a second process).',
  );
}

async function runLink(values, booleans) {
  const kernel = await loadKernel();
  const dataDir = resolveDataDir(values);
  const projectId = requireValue(values, 'project').trim();
  const taskId = requireValue(values, 'task').trim();
  const hasAny = ['outcomes', 'decisions', 'means', 'evidence', 'prs', 'code', 'intent'].some(
    (name) => values[name] !== undefined,
  );
  if (!hasAny) {
    throw new UsageError(
      'link requires at least one of --outcomes, --decisions, --means, --evidence, --prs, --code, --intent',
    );
  }
  const pullRequests =
    values.prs !== undefined
      ? parseCommaList('prs', values.prs).map((raw) => {
          const normalized = kernel.normalizeGithubPullRequestUrl(raw);
          if (normalized === null) {
            throw new UsageError(
              `Invalid --prs URL "${raw}": expected https://github.com/<owner>/<repo>/pull/<n>`,
            );
          }
          return normalized;
        })
      : undefined;
  const codePaths =
    values.code !== undefined
      ? parseCommaList('code', values.code).map((raw) => {
          const normalized = normalizeCodePath(raw);
          if (normalized === null) {
            throw new UsageError(`Invalid --code path "${raw}": expected a repo-relative path`);
          }
          return normalized;
        })
      : undefined;

  const provided = {
    ...(values.outcomes !== undefined
      ? { outcomeIds: parseCommaList('outcomes', values.outcomes) }
      : {}),
    ...(values.decisions !== undefined
      ? { decisionIds: parseCommaList('decisions', values.decisions) }
      : {}),
    ...(values.means !== undefined ? { meansKeys: parseCommaList('means', values.means) } : {}),
    ...(values.evidence !== undefined
      ? { evidenceIds: parseCommaList('evidence', values.evidence) }
      : {}),
    ...(pullRequests !== undefined ? { pullRequests } : {}),
    ...(codePaths !== undefined ? { codePaths } : {}),
    ...(values.intent !== undefined ? { intentLabel: values.intent.trim() } : {}),
  };

  if (booleans.has('check-model')) {
    const modelDb = path.join(dataDir, 'model-db');
    if (!existsSync(modelDb)) {
      throw new Error(
        `No model database at ${modelDb}; run import first (server must be stopped).`,
      );
    }
    const mapPath = path.join(dataDir, 'model-map.json');
    const map = existsSync(mapPath)
      ? kernel.parseLanModelMap(JSON.parse(readFileSync(mapPath, 'utf8')))
      : kernel.DEFAULT_LAN_MODEL_MAP;
    console.error(
      'Warning: --check-model opens <data-dir>/model-db in this process; ensure the LAN server is stopped (never open one PGLite directory from two processes).',
    );
    const store = kernel.createPgliteLanModelStore(modelDb, map);
    try {
      const errors = await store.validateLinks(projectId, provided);
      if (errors.length > 0) {
        throw new Error(`Invalid task links: ${errors.join('; ')}`);
      }
    } finally {
      await store.close().catch(() => undefined);
    }
  }

  const linksPath = path.join(dataDir, 'model-links.json');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let existingFile = { version: 1, links: {} };
  if (existsSync(linksPath)) {
    const parsed = JSON.parse(readFileSync(linksPath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(
        `Existing task-links file at ${linksPath} is not a JSON object; refusing to overwrite it.`,
      );
    }
    existingFile = parsed;
    if (
      existingFile.links == null ||
      typeof existingFile.links !== 'object' ||
      Array.isArray(existingFile.links)
    ) {
      existingFile.links = {};
    }
  }
  const key = `${projectId}::${taskId}`;
  const previous = existingFile.links[key] ?? {};
  const candidate = {
    projectId,
    taskId,
    outcomeIds: [],
    decisionIds: [],
    meansKeys: [],
    evidenceIds: [],
    pullRequests: [],
    codePaths: [],
    intentLabel: null,
    ...previous,
    ...provided,
    version: (typeof previous.version === 'number' ? previous.version : 0) + 1,
    updatedAt: new Date().toISOString(),
    updatedBy: 'lan-model-link-cli',
  };
  existingFile.links[key] = candidate;
  atomicWriteJson(linksPath, existingFile);

  const result = { ok: true, projectId, taskId, links: candidate, linksPath };
  if (booleans.has('json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Linked ${taskId} on ${projectId} in ${linksPath} (version ${candidate.version})`);
  console.log(
    'Note: this offline link is read by the LAN server at startup. If the server is running, use lan-client.mjs task-link instead (or restart the server).',
  );
}

function isRecordValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readJsonIfExists(filePath, fallback) {
  if (!existsSync(filePath)) {
    return fallback;
  }
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function hashShort(seed) {
  return createHash('sha256').update(String(seed)).digest('hex').slice(0, 12);
}

function sanitizeIdPart(value) {
  const cleaned = trimChars(String(value).replace(/[^A-Za-z0-9_-]+/g, '-'), '-');
  return cleaned === '' ? 'unknown' : cleaned;
}

function dedupeList(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value !== ''))];
}

function extractPrUrls(kernel, ...texts) {
  if (kernel && typeof kernel.extractGithubPullRequestUrls === 'function') {
    return kernel.extractGithubPullRequestUrls(...texts);
  }
  const found = [];
  for (const text of texts) {
    if (typeof text !== 'string') {
      continue;
    }
    for (const match of text.matchAll(
      /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g,
    )) {
      if (!found.includes(match[0])) {
        found.push(match[0]);
      }
    }
  }
  return found;
}

function collectLanEvents(state, ndjsonRecords) {
  const byKey = new Map();
  const add = (event, projectId) => {
    if (!isRecordValue(event) || projectId === undefined || projectId === '') {
      return;
    }
    const id = typeof event.id === 'string' && event.id !== '' ? event.id : null;
    const key =
      id !== null
        ? `${projectId}:${id}`
        : `${projectId}:${event.seq ?? ''}:${event.type ?? ''}:${event.createdAt ?? ''}:${event.summary ?? ''}`;
    if (!byKey.has(key)) {
      byKey.set(key, { ...event, projectId, _eventId: id ?? key });
    }
  };
  for (const record of ndjsonRecords) {
    if (isRecordValue(record) && typeof record.projectId === 'string') {
      add(record, record.projectId);
    }
  }
  const projects = Array.isArray(state?.projects) ? state.projects : [];
  for (const project of projects) {
    if (!isRecordValue(project) || typeof project.id !== 'string') {
      continue;
    }
    for (const event of Array.isArray(project.events) ? project.events : []) {
      add(event, project.id);
    }
  }
  return [...byKey.values()];
}

function buildBackfillPlan(kernel, { state, ndjsonRecords, linksFile }) {
  const decisions = [];
  const evidence = [];
  const events = collectLanEvents(state, ndjsonRecords);
  for (const event of events) {
    const projectId = event.projectId;
    const payload = isRecordValue(event.payload) ? event.payload : {};
    const typeStr = String(event.type ?? '').toLowerCase();
    const kindStr = String(event.kind ?? payload.kind ?? '').toLowerCase();
    // Structured events were already applied live through the writable
    // API; re-creating them would only collide.
    if (
      typeStr === 'decision_created' ||
      typeStr === 'decision_updated' ||
      typeStr === 'evidence_recorded'
    ) {
      continue;
    }
    const eventId = String(event._eventId ?? event.id ?? `${projectId}:${event.seq ?? ''}`);
    const isMeans =
      payload.means_key !== undefined ||
      payload.meansKey !== undefined ||
      kindStr === 'means' ||
      typeStr.includes('means');
    const payloadDecisionId =
      (typeof payload.decisionId === 'string' && payload.decisionId) ||
      (typeof payload.decision_id === 'string' && payload.decision_id) ||
      null;
    const hasDecisionFields =
      payload.question !== undefined ||
      payload.contenders !== undefined ||
      payload.outcomeId !== undefined ||
      payload.outcome_id !== undefined;
    const isDecisionKind =
      kindStr === 'decision' || String(payload.kind ?? '').toLowerCase() === 'decision';
    const isPlainDecision = isDecisionKind && payloadDecisionId === null;
    const payloadTaskId =
      (typeof payload.taskId === 'string' && payload.taskId) ||
      (typeof payload.task_id === 'string' && payload.task_id) ||
      (typeof payload.task === 'string' && payload.task) ||
      undefined;
    const summaryText = event.summary ?? payload.summary;
    const extractedTaskId =
      payloadTaskId === undefined && typeof summaryText === 'string'
        ? summaryText.match(/task_[0-9a-f]{16,}/)?.[0]
        : undefined;
    const taskId = payloadTaskId ?? extractedTaskId;
    if (
      isMeans ||
      isPlainDecision ||
      (hasDecisionFields &&
        (typeStr.includes('decision') ||
          kindStr.includes('decision') ||
          payloadDecisionId !== null))
    ) {
      const decisionId = payloadDecisionId ?? `D-EVT-${hashShort(`${projectId}:${eventId}`)}`;
      const prUrls = dedupeList([
        ...extractPrUrls(
          kernel,
          typeof payload.summary === 'string' ? payload.summary : null,
          typeof event.summary === 'string' ? event.summary : null,
          typeof payload.message === 'string' ? payload.message : null,
        ),
        ...(Array.isArray(payload.pr_urls) ? payload.pr_urls : []),
        ...(Array.isArray(payload.prUrls) ? payload.prUrls : []),
      ]);
      const question = isPlainDecision
        ? String(
            event.summary ??
              payload.summary ??
              payload.question ??
              payload.message ??
              'Recorded decision (backfilled)',
          )
        : String(
            payload.question ??
              payload.message ??
              event.summary ??
              payload.summary ??
              payload.means_key ??
              'Recorded means (backfilled)',
          );
      const contenders =
        Array.isArray(payload.contenders) && payload.contenders.length > 0
          ? payload.contenders
          : [
              {
                id: `${decisionId}:opt-1`,
                label: String(
                  payload.means_key ??
                    payload.meansKey ??
                    (isDecisionKind ? 'Recorded decision' : 'Recorded means'),
                ),
                ...(Array.isArray(payload.code_paths)
                  ? { code_paths: payload.code_paths }
                  : Array.isArray(payload.codePaths)
                    ? { codePaths: payload.codePaths }
                    : {}),
                ...(prUrls.length > 0 ? { pr_urls: prUrls } : {}),
              },
            ];
      decisions.push({
        id: decisionId,
        projectId,
        outcomeId:
          (typeof payload.outcomeId === 'string' && payload.outcomeId) ||
          (typeof payload.outcome_id === 'string' && payload.outcome_id) ||
          undefined,
        question,
        contenders,
        ...(Array.isArray(payload.constraintIds)
          ? { constraintIds: payload.constraintIds }
          : Array.isArray(payload.constraint_ids)
            ? { constraintIds: payload.constraint_ids }
            : {}),
        ...(Array.isArray(payload.triggers) ? { triggers: payload.triggers } : {}),
        ...(isRecordValue(payload.budget) ? { budget: payload.budget } : {}),
        externalRef: `lan-event:${eventId}`,
        ...(taskId !== undefined ? { taskId } : {}),
        sourceEventId: eventId,
      });
    } else if (payloadDecisionId !== null) {
      evidence.push({
        id: `ev_evt_${hashShort(`${projectId}:${eventId}`)}`,
        projectId,
        targetType: 'decision',
        targetId: payloadDecisionId,
        kind: typeof payload.evidenceKind === 'string' ? payload.evidenceKind : 'decision_update',
        result:
          typeof payload.result === 'string' &&
          ['pass', 'fail', 'partial', 'info'].includes(payload.result)
            ? payload.result
            : 'info',
        uri:
          typeof payload.uri === 'string' && payload.uri !== ''
            ? payload.uri
            : `lan-event://${eventId}`,
        metrics: {
          eventId,
          type: event.type ?? null,
          kind: event.kind ?? null,
          summary: event.summary ?? null,
          backfill: true,
          ...(taskId !== undefined ? { taskId } : {}),
        },
        ...(taskId !== undefined ? { taskId } : {}),
        sourceEventId: eventId,
      });
    }
  }

  const linksByKey = isRecordValue(linksFile?.links) ? linksFile.links : {};
  const projects = Array.isArray(state?.projects) ? state.projects : [];
  for (const project of projects) {
    if (!isRecordValue(project) || typeof project.id !== 'string') {
      continue;
    }
    const projectId = project.id;
    for (const task of Array.isArray(project.tasks) ? project.tasks : []) {
      if (!isRecordValue(task) || typeof task.id !== 'string') {
        continue;
      }
      if (task.status !== 'completed' && task.status !== 'failed') {
        continue;
      }
      const taskId = task.id;
      const linked = isRecordValue(linksByKey[`${projectId}::${taskId}`])
        ? linksByKey[`${projectId}::${taskId}`]
        : {};
      const prUrls = dedupeList([
        ...(Array.isArray(linked.pullRequests) ? linked.pullRequests : []),
        ...extractPrUrls(
          kernel,
          typeof task.resultSummary === 'string' ? task.resultSummary : null,
          typeof task.description === 'string' ? task.description : null,
        ),
      ]);
      if (
        (typeof task.resultSummary !== 'string' || task.resultSummary.trim() === '') &&
        prUrls.length === 0
      ) {
        continue;
      }
      evidence.push({
        id: `ev_task_${sanitizeIdPart(taskId)}`,
        projectId,
        taskId,
        linkedOutcomeIds: Array.isArray(linked.outcomeIds) ? linked.outcomeIds : [],
        linkedDecisionIds: Array.isArray(linked.decisionIds) ? linked.decisionIds : [],
        kind: 'task_result',
        result: task.status === 'failed' ? 'fail' : 'pass',
        uri: prUrls[0] ?? `lan-task://${projectId}/${taskId}`,
        metrics: {
          taskId,
          title: task.title ?? null,
          summary: task.resultSummary ?? null,
          status: task.status,
          prUrls,
          codePaths: dedupeList([
            ...(Array.isArray(task.filesHint) ? task.filesHint : []),
            ...(Array.isArray(linked.codePaths) ? linked.codePaths : []),
          ]),
          completedAt: task.completedAt ?? null,
          backfill: true,
        },
      });
    }
  }
  return { decisions, evidence };
}

function resolveBackfillEvidenceTarget(plan, ctx) {
  if (plan.targetType !== undefined && plan.targetId !== undefined) {
    return { targetType: plan.targetType, targetId: plan.targetId };
  }
  const linkedDecision = (plan.linkedDecisionIds ?? []).find((id) => ctx.decisionIds.has(id));
  if (linkedDecision !== undefined) {
    return { targetType: 'decision', targetId: linkedDecision };
  }
  const linkedOutcome = (plan.linkedOutcomeIds ?? []).find(
    (id) => ctx.outcomeIds.size === 0 || ctx.outcomeIds.has(id),
  );
  if (linkedOutcome !== undefined) {
    return { targetType: 'outcome', targetId: linkedOutcome };
  }
  if (ctx.firstOutcomeId !== null) {
    return { targetType: 'outcome', targetId: ctx.firstOutcomeId };
  }
  return null;
}

function addLinkAdd(linkAdds, projectId, taskId, partial) {
  if (taskId === undefined || taskId === '') {
    return;
  }
  const key = `${projectId}::${taskId}`;
  const current = linkAdds.get(key) ?? {
    projectId,
    taskId,
    outcomeIds: [],
    decisionIds: [],
    evidenceIds: [],
    pullRequests: [],
  };
  for (const field of ['outcomeIds', 'decisionIds', 'evidenceIds', 'pullRequests']) {
    if (Array.isArray(partial[field])) {
      current[field] = dedupeList([...current[field], ...partial[field]]);
    }
  }
  linkAdds.set(key, current);
}

function resolveTlsCertInput(kernel, raw) {
  const trimmed = String(raw).trim();
  if (trimmed.includes('-----BEGIN')) {
    return kernel.decodeCertDerBase64Url(trimmed);
  }
  const candidate = path.resolve(expandHome(trimmed));
  if (existsSync(candidate)) {
    return kernel.decodeCertDerBase64Url(readFileSync(candidate, 'utf8').trim());
  }
  return kernel.decodeCertDerBase64Url(trimmed);
}

async function runBackfill(values, booleans) {
  const kernel = await loadKernel();
  const dataDir = resolveDataDir(values);
  const dryRun = booleans.has('dry-run');
  const serverRaw =
    typeof values.server === 'string' && values.server.trim() !== '' ? values.server.trim() : null;
  const configRaw =
    typeof values.config === 'string' && values.config.trim() !== '' ? values.config.trim() : null;
  const serverMode = serverRaw !== null || configRaw !== null;

  const statePath = path.join(dataDir, 'lan-state.json');
  const ndjsonPath = path.join(dataDir, 'lan-events.ndjson');
  const linksPath = path.join(dataDir, 'model-links.json');
  const state = readJsonIfExists(statePath, { projects: [] });
  if (!isRecordValue(state)) {
    throw new Error(
      `LAN state at ${statePath} is not a JSON object; refusing to backfill from it.`,
    );
  }
  let ndjsonRecords = [];
  if (existsSync(ndjsonPath)) {
    ndjsonRecords = readFileSync(ndjsonPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
  }
  let linksFile = readJsonIfExists(linksPath, { version: 1, links: {} });
  if (!isRecordValue(linksFile)) {
    throw new Error(`Task-links file at ${linksPath} is not a JSON object; refusing to backfill.`);
  }
  if (!isRecordValue(linksFile.links)) {
    linksFile = { ...linksFile, links: {} };
  }

  const plan = buildBackfillPlan(kernel, { state, ndjsonRecords, linksFile });
  const result = {
    ok: true,
    dryRun,
    mode: serverMode ? 'server' : 'offline',
    planned: { decisions: plan.decisions.length, evidence: plan.evidence.length },
    created: { decisions: 0, evidence: 0 },
    skipped: 0,
    linksUpdated: 0,
    failures: [],
  };
  const linkAdds = new Map();
  const noteFailure = (kind, id, error) => {
    result.failures.push({
      kind,
      id,
      error: error instanceof Error ? error.message : String(error),
      ...(error !== null && typeof error === 'object' && typeof error.status === 'number'
        ? { status: error.status }
        : {}),
    });
  };

  if (serverMode) {
    const configPath =
      configRaw !== null
        ? path.resolve(expandHome(configRaw))
        : path.join(homedir(), '.intentmeans', 'lan-node.json');
    let config;
    try {
      config = JSON.parse(readFileSync(configPath, 'utf8'));
    } catch {
      throw new Error(
        `Backfill --server mode needs a node config at ${configPath} (pass --config <path> written by lan-join).`,
      );
    }
    const token = config.token;
    if (typeof token !== 'string' || token === '') {
      throw new Error(`Node config at ${configPath} does not contain a token`);
    }
    const configuredUrl =
      serverRaw ?? config.serverUrl ?? config.server ?? config.baseUrl ?? config.url ?? '';
    const serverUrl = trimEndChars(configuredUrl.trim(), '/');
    if (serverUrl === '') {
      throw new Error(
        'Backfill --server mode needs --server <url> or a serverUrl in the node config',
      );
    }
    const certRaw =
      (typeof values['tls-cert'] === 'string' && values['tls-cert'].trim() !== ''
        ? values['tls-cert']
        : null) ??
      (typeof config.tlsCertPem === 'string' ? config.tlsCertPem : null) ??
      (typeof config.tlsCert === 'string' ? config.tlsCert : null);
    const pinRaw =
      (typeof values['tls-pin'] === 'string' && values['tls-pin'].trim() !== ''
        ? values['tls-pin']
        : null) ??
      (typeof config.tlsFingerprint === 'string' ? config.tlsFingerprint : null) ??
      (typeof config.tlsPin === 'string' ? config.tlsPin : null);
    const client = new kernel.LanTeamClient({
      serverUrl,
      token,
      nodeId: typeof config.nodeId === 'string' ? config.nodeId : undefined,
      role: config.role === 'owner' || config.role === 'agent-worker' ? config.role : undefined,
      ...(certRaw !== null ? { tlsCertPem: resolveTlsCertInput(kernel, certRaw) } : {}),
      ...(pinRaw !== null && certRaw === null ? { tlsFingerprint: pinRaw } : {}),
      ...(pinRaw !== null && certRaw !== null ? { tlsFingerprint: pinRaw } : {}),
    });
    const contexts = new Map();
    const ctxFor = async (projectId) => {
      if (!contexts.has(projectId)) {
        const [means, evidenceResult, model] = await Promise.all([
          client.getModelMeans(projectId).catch(() => ({ decisions: [] })),
          client.getModelEvidence(projectId).catch(() => ({ evidence: [] })),
          client.getModel(projectId).catch(() => ({})),
        ]);
        const outcomes = Array.isArray(model.outcomes)
          ? model.outcomes
          : Array.isArray(model.intent?.outcomes)
            ? model.intent.outcomes
            : [];
        contexts.set(projectId, {
          decisionIds: new Set((means.decisions ?? []).map((d) => d.id)),
          evidenceIds: new Set((evidenceResult.evidence ?? []).map((e) => e.id)),
          outcomeIds: new Set(outcomes.map((o) => o.id).filter((id) => typeof id === 'string')),
          firstOutcomeId: typeof outcomes[0]?.id === 'string' ? outcomes[0].id : null,
        });
      }
      return contexts.get(projectId);
    };

    for (const planDecision of plan.decisions) {
      const ctx = await ctxFor(planDecision.projectId);
      const outcomeId = planDecision.outcomeId ?? ctx.firstOutcomeId;
      if (ctx.decisionIds.has(planDecision.id)) {
        result.skipped += 1;
      } else if (outcomeId === null) {
        result.skipped += 1;
        result.failures.push({
          kind: 'decision',
          id: planDecision.id,
          error: 'no outcome available for project',
        });
      } else if (dryRun) {
        // Planned only.
      } else {
        try {
          await client.createDecision(planDecision.projectId, {
            id: planDecision.id,
            outcomeId,
            question: planDecision.question,
            contenders: planDecision.contenders,
            ...(planDecision.constraintIds !== undefined
              ? { constraintIds: planDecision.constraintIds }
              : {}),
            ...(planDecision.triggers !== undefined ? { triggers: planDecision.triggers } : {}),
            ...(planDecision.budget !== undefined ? { budget: planDecision.budget } : {}),
            externalRef: planDecision.externalRef,
          });
          result.created.decisions += 1;
          ctx.decisionIds.add(planDecision.id);
        } catch (error) {
          if (error !== null && typeof error === 'object' && error.status === 409) {
            result.skipped += 1;
            ctx.decisionIds.add(planDecision.id);
          } else {
            noteFailure('decision', planDecision.id, error);
          }
        }
      }
      addLinkAdd(linkAdds, planDecision.projectId, planDecision.taskId, {
        decisionIds: [planDecision.id],
        ...(outcomeId !== null ? { outcomeIds: [outcomeId] } : {}),
      });
    }
    for (const planEvidence of plan.evidence) {
      const ctx = await ctxFor(planEvidence.projectId);
      if (ctx.evidenceIds.has(planEvidence.id)) {
        result.skipped += 1;
        continue;
      }
      const target = resolveBackfillEvidenceTarget(planEvidence, ctx);
      if (target === null) {
        result.skipped += 1;
        result.failures.push({
          kind: 'evidence',
          id: planEvidence.id,
          error: 'no outcome/decision target available for project',
        });
        continue;
      }
      if (!dryRun) {
        try {
          await client.recordEvidence(planEvidence.projectId, {
            id: planEvidence.id,
            targetType: target.targetType,
            targetId: target.targetId,
            kind: planEvidence.kind,
            result: planEvidence.result,
            uri: planEvidence.uri,
            metrics: planEvidence.metrics,
          });
          result.created.evidence += 1;
          ctx.evidenceIds.add(planEvidence.id);
        } catch (error) {
          if (error !== null && typeof error === 'object' && error.status === 409) {
            result.skipped += 1;
            ctx.evidenceIds.add(planEvidence.id);
          } else {
            noteFailure('evidence', planEvidence.id, error);
            continue;
          }
        }
      }
      const partial = { evidenceIds: [planEvidence.id] };
      if (target.targetType === 'outcome') {
        partial.outcomeIds = [target.targetId];
      } else if (target.targetType === 'decision') {
        partial.decisionIds = [target.targetId];
      } else if (target.targetType === 'contender') {
        const sep = target.targetId.lastIndexOf(':');
        if (sep > 0) {
          partial.decisionIds = [target.targetId.slice(0, sep)];
        }
      }
      if (Array.isArray(planEvidence.metrics?.prUrls)) {
        partial.pullRequests = planEvidence.metrics.prUrls;
      }
      addLinkAdd(linkAdds, planEvidence.projectId, planEvidence.taskId, partial);
    }
    if (!dryRun) {
      for (const linkAdd of linkAdds.values()) {
        const partial = {
          ...(linkAdd.outcomeIds.length > 0 ? { outcomeIds: linkAdd.outcomeIds } : {}),
          ...(linkAdd.decisionIds.length > 0 ? { decisionIds: linkAdd.decisionIds } : {}),
          ...(linkAdd.evidenceIds.length > 0 ? { evidenceIds: linkAdd.evidenceIds } : {}),
          ...(linkAdd.pullRequests.length > 0 ? { pullRequests: linkAdd.pullRequests } : {}),
        };
        if (Object.keys(partial).length === 0) {
          continue;
        }
        try {
          if (typeof client.patchTaskLinks === 'function') {
            await client.patchTaskLinks(linkAdd.projectId, linkAdd.taskId, {
              ...partial,
              mode: 'merge',
            });
          } else {
            await client.putTaskLinks(linkAdd.projectId, linkAdd.taskId, {
              ...partial,
              mode: 'merge',
            });
          }
          result.linksUpdated += 1;
        } catch (error) {
          noteFailure('task-link', `${linkAdd.projectId}::${linkAdd.taskId}`, error);
        }
      }
    }
  } else {
    console.error(
      'Warning: offline backfill opens <data-dir>/model-db in this process. Ensure the LAN server is stopped ' +
        '(never open one PGLite directory from two processes); use --server <url> --config <node-config> to backfill through the live API instead.',
    );
    const modelDb = path.join(dataDir, 'model-db');
    if (!existsSync(modelDb)) {
      throw new Error(
        `No model database at ${modelDb}. Run import first, or backfill through the live API with --server <url> --config <node-config>.`,
      );
    }
    const mapPath = path.join(dataDir, 'model-map.json');
    const map = existsSync(mapPath)
      ? kernel.parseLanModelMap(JSON.parse(readFileSync(mapPath, 'utf8')))
      : kernel.DEFAULT_LAN_MODEL_MAP;
    const store = kernel.createPgliteLanModelStore(modelDb, map);
    const contexts = new Map();
    const ctxFor = async (projectId) => {
      if (!contexts.has(projectId)) {
        const summary = await store.getProjectSummary(projectId).catch(() => null);
        const means = await store.getMeans(projectId).catch(() => null);
        const evidenceResult = await store.getEvidence(projectId).catch(() => null);
        const outcomes = summary?.intent?.outcomes ?? [];
        contexts.set(projectId, {
          decisionIds: new Set((means?.decisions ?? []).map((d) => d.id)),
          evidenceIds: new Set((evidenceResult?.evidence ?? []).map((e) => e.id)),
          outcomeIds: new Set(outcomes.map((o) => o.id)),
          firstOutcomeId: outcomes[0]?.id ?? null,
        });
      }
      return contexts.get(projectId);
    };
    try {
      const actor = { role: 'owner', nodeId: 'backfill' };
      for (const planDecision of plan.decisions) {
        const ctx = await ctxFor(planDecision.projectId);
        const outcomeId = planDecision.outcomeId ?? ctx.firstOutcomeId;
        if (ctx.decisionIds.has(planDecision.id)) {
          result.skipped += 1;
        } else if (outcomeId === null) {
          result.skipped += 1;
          result.failures.push({
            kind: 'decision',
            id: planDecision.id,
            error: 'no outcome available for project',
          });
        } else if (dryRun) {
          // Planned only.
        } else {
          try {
            await store.createDecision(
              planDecision.projectId,
              {
                id: planDecision.id,
                outcomeId,
                question: planDecision.question,
                contenders: planDecision.contenders,
                ...(planDecision.constraintIds !== undefined
                  ? { constraintIds: planDecision.constraintIds }
                  : {}),
                ...(planDecision.triggers !== undefined ? { triggers: planDecision.triggers } : {}),
                ...(planDecision.budget !== undefined ? { budget: planDecision.budget } : {}),
                externalRef: planDecision.externalRef,
              },
              actor,
            );
            result.created.decisions += 1;
            ctx.decisionIds.add(planDecision.id);
          } catch (error) {
            if (error !== null && typeof error === 'object' && error.status === 409) {
              result.skipped += 1;
              ctx.decisionIds.add(planDecision.id);
            } else {
              noteFailure('decision', planDecision.id, error);
            }
          }
        }
        addLinkAdd(linkAdds, planDecision.projectId, planDecision.taskId, {
          decisionIds: [planDecision.id],
          ...(outcomeId !== null ? { outcomeIds: [outcomeId] } : {}),
        });
      }
      for (const planEvidence of plan.evidence) {
        const ctx = await ctxFor(planEvidence.projectId);
        if (ctx.evidenceIds.has(planEvidence.id)) {
          result.skipped += 1;
          continue;
        }
        const target = resolveBackfillEvidenceTarget(planEvidence, ctx);
        if (target === null) {
          result.skipped += 1;
          result.failures.push({
            kind: 'evidence',
            id: planEvidence.id,
            error: 'no outcome/decision target available for project',
          });
          continue;
        }
        if (!dryRun) {
          try {
            await store.recordEvidence(
              planEvidence.projectId,
              {
                id: planEvidence.id,
                targetType: target.targetType,
                targetId: target.targetId,
                kind: planEvidence.kind,
                result: planEvidence.result,
                uri: planEvidence.uri,
                metrics: planEvidence.metrics,
              },
              actor,
            );
            result.created.evidence += 1;
            ctx.evidenceIds.add(planEvidence.id);
          } catch (error) {
            if (error !== null && typeof error === 'object' && error.status === 409) {
              result.skipped += 1;
              ctx.evidenceIds.add(planEvidence.id);
            } else {
              noteFailure('evidence', planEvidence.id, error);
              continue;
            }
          }
        }
        const partial = { evidenceIds: [planEvidence.id] };
        if (target.targetType === 'outcome') {
          partial.outcomeIds = [target.targetId];
        } else if (target.targetType === 'decision') {
          partial.decisionIds = [target.targetId];
        } else if (target.targetType === 'contender') {
          const sep = target.targetId.lastIndexOf(':');
          if (sep > 0) {
            partial.decisionIds = [target.targetId.slice(0, sep)];
          }
        }
        if (Array.isArray(planEvidence.metrics?.prUrls)) {
          partial.pullRequests = planEvidence.metrics.prUrls;
        }
        addLinkAdd(linkAdds, planEvidence.projectId, planEvidence.taskId, partial);
      }
    } finally {
      await store.close().catch(() => undefined);
    }
    if (!dryRun) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      for (const linkAdd of linkAdds.values()) {
        const key = `${linkAdd.projectId}::${linkAdd.taskId}`;
        const previous = isRecordValue(linksFile.links[key]) ? linksFile.links[key] : {};
        const candidate = {
          projectId: linkAdd.projectId,
          taskId: linkAdd.taskId,
          meansKeys: [],
          codePaths: [],
          intentLabel: null,
          ...previous,
          outcomeIds: dedupeList([
            ...(Array.isArray(previous.outcomeIds) ? previous.outcomeIds : []),
            ...linkAdd.outcomeIds,
          ]),
          decisionIds: dedupeList([
            ...(Array.isArray(previous.decisionIds) ? previous.decisionIds : []),
            ...linkAdd.decisionIds,
          ]),
          evidenceIds: dedupeList([
            ...(Array.isArray(previous.evidenceIds) ? previous.evidenceIds : []),
            ...linkAdd.evidenceIds,
          ]),
          pullRequests: dedupeList([
            ...(Array.isArray(previous.pullRequests) ? previous.pullRequests : []),
            ...linkAdd.pullRequests,
          ]),
          version: (typeof previous.version === 'number' ? previous.version : 0) + 1,
          updatedAt: new Date().toISOString(),
          updatedBy: 'lan-model-backfill',
        };
        linksFile.links[key] = candidate;
        result.linksUpdated += 1;
      }
      if (result.linksUpdated > 0) {
        atomicWriteJson(linksPath, linksFile);
      }
    }
  }

  if (booleans.has('json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Backfill ${result.mode}${dryRun ? ' (dry-run)' : ''}: planned ${result.planned.decisions} decision(s), ${result.planned.evidence} evidence; ` +
        `created ${result.created.decisions} decision(s), ${result.created.evidence} evidence; skipped ${result.skipped}; links updated ${result.linksUpdated}; failures ${result.failures.length}`,
    );
    for (const failure of result.failures) {
      console.log(`  failure ${failure.kind} ${failure.id}: ${failure.error}`);
    }
  }
  if (result.failures.length > 0) {
    process.exitCode = 1;
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === '__help') {
    console.log(USAGE);
    return;
  }
  if (parsed.command === 'import') {
    await runImport(parsed.values, parsed.booleans);
  } else if (parsed.command === 'link') {
    await runLink(parsed.values, parsed.booleans);
  } else if (parsed.command === 'backfill') {
    await runBackfill(parsed.values, parsed.booleans);
  } else {
    throw new UsageError(`Unknown command: ${parsed.command}`);
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`Error: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
