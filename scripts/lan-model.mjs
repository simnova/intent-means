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
 */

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

const USAGE = `Usage:
  node scripts/lan-model.mjs import --source <copy-of-full-model-db>
      --data-dir <lan-data-dir> [--map <lan>=<model>[@<repo>],...]
      [--map-file <file>] [--replace] [--json]
  node scripts/lan-model.mjs link --data-dir <lan-data-dir>
      --project <p> --task <id> [--outcomes <a,b>] [--decisions <a,b>]
      [--means <a,b>] [--evidence <a,b>] [--prs <url,...>]
      [--code <p1,p2>] [--intent <label>] [--check-model] [--json]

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
  --json             Print machine-readable JSON.
  -h, --help         Show this help.
`;

const VALUE_ALIASES = new Map([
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
const BOOLEAN_FLAGS = new Set(['replace', 'check-model', 'json', 'help']);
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
      const allowedHere =
        command === 'import'
          ? new Set(['replace', 'json', 'help'])
          : new Set(['check-model', 'json', 'help']);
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
  if (first !== 'import' && first !== 'link') {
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
  const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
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
  console.log('Restart the LAN server to serve the imported model (read-only).');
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
      existingFile.links === null ||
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
