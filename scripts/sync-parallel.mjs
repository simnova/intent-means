#!/usr/bin/env node
/**
 * Generic live parallel agent synchronization ledger CLI.
 *
 * Claims, broadcasts, cursors, and status live in a shared directory under
 * the repository common git directory (`intentmeans-live-sync`), so linked
 * worktrees of the same repository automatically share one ledger. Pass
 * --repo <path> to target another repository (default: the current
 * directory, like integrate-parallel.mjs), or --sync-dir to use an explicit
 * directory instead.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

const USAGE = `Usage: sync-parallel.mjs <command> [options]

Commands:
  claim    --lane <lane> --paths <comma-separated-paths> [--branch <branch>] [--ttl-ms <ms>] [--repo <path>] [--sync-dir <dir>] [--json]
  publish  --lane <lane> --kind <contract|interface|schema|hotspot|note> --summary <text> [--paths <comma-separated-paths>] [--symbols <comma-separated-symbols>] [--repo <path>] [--sync-dir <dir>] [--json]
  poll     --lane <lane> [--since <seq>] [--no-advance] [--repo <path>] [--sync-dir <dir>] [--json]
  status   [--repo <path>] [--sync-dir <dir>] [--json]
  release  --lane <lane> [--repo <path>] [--sync-dir <dir>] [--json]

--repo <path>           Repository to operate on (default: current directory).
                        Like integrate-parallel.mjs, a relative --repo is
                        resolved against the current directory, and --repo
                        may also precede the command.

Without --sync-dir, the ledger is stored in <git-common-dir>/intentmeans-live-sync,
resolved with "git -C <repo> rev-parse --git-common-dir"; a relative result
is resolved against <repo>. An explicit --sync-dir takes precedence over --repo.
`;

const KINDS = new Set(['contract', 'interface', 'schema', 'hotspot', 'note']);
const COMMANDS = {
  claim: {
    values: new Set(['lane', 'paths', 'branch', 'ttl-ms', 'repo', 'sync-dir']),
    booleans: new Set(['json']),
  },
  publish: {
    values: new Set(['lane', 'kind', 'summary', 'paths', 'symbols', 'repo', 'sync-dir']),
    booleans: new Set(['json']),
  },
  poll: {
    values: new Set(['lane', 'since', 'repo', 'sync-dir']),
    booleans: new Set(['no-advance', 'json']),
  },
  status: {
    values: new Set(['repo', 'sync-dir']),
    booleans: new Set(['json']),
  },
  release: {
    values: new Set(['lane', 'repo', 'sync-dir']),
    booleans: new Set(['json']),
  },
};

const STRIPPED_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];

// Resolve git by absolute path so a caller-supplied PATH cannot shadow it.
// The child environment deliberately keeps the caller's PATH for git's own
// subprocesses (hooks may legitimately invoke node/pnpm through it).
const GIT_BIN =
  ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git', '/bin/git'].find((candidate) =>
    existsSync(candidate),
  ) ?? '/usr/bin/git';

function buildStrippedEnv() {
  const env = { ...process.env };
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

const childEnv = buildStrippedEnv();

class UsageError extends Error {}

function formatPaths(paths) {
  return Array.isArray(paths) && paths.length > 0 ? paths.join(', ') : '(none)';
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function parseArgs(argv) {
  if (argv.length === 0) {
    throw new UsageError('Missing command');
  }
  // Like integrate-parallel.mjs, --repo is a top-level option and may also
  // precede the subcommand: sync-parallel.mjs --repo <path> <command> ...
  let args = argv;
  const leadingValues = {};
  if (args[0] === '--repo' || args[0].startsWith('--repo=')) {
    if (args[0] === '--repo') {
      if (args[1] === undefined || args[1] === '' || args[1].startsWith('--')) {
        throw new UsageError('Missing value for --repo');
      }
      leadingValues.repo = args[1];
      args = args.slice(2);
    } else {
      const value = args[0].slice('--repo='.length);
      if (value === '' || value.startsWith('--')) {
        throw new UsageError('Missing value for --repo');
      }
      leadingValues.repo = value;
      args = args.slice(1);
    }
    if (args.length === 0) {
      throw new UsageError('Missing command');
    }
  }
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help') {
    return { command: '__help' };
  }
  const spec = COMMANDS[command];
  if (!spec) {
    throw new UsageError(`Unknown command: ${command}`);
  }
  const values = {};
  const booleans = new Set();
  const seen = new Set();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--help' || token === '-h') {
      return { command: '__help' };
    }
    if (!token.startsWith('--') || token === '--') {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const eqIndex = token.indexOf('=');
    const name = eqIndex === -1 ? token.slice(2) : token.slice(2, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);
    if (seen.has(name)) {
      throw new UsageError(`Duplicate option: --${name}`);
    }
    if (spec.booleans.has(name)) {
      seen.add(name);
      if (inlineValue === undefined || inlineValue === 'true') {
        booleans.add(name);
      } else if (inlineValue === 'false') {
        // Explicitly disabled boolean flag.
      } else {
        throw new UsageError(`Option --${name} does not take a value: ${inlineValue}`);
      }
      continue;
    }
    if (!spec.values.has(name)) {
      throw new UsageError(`Unknown option for ${command}: --${name}`);
    }
    seen.add(name);
    let value = inlineValue;
    if (value === undefined) {
      i += 1;
      value = rest[i];
      if (value === undefined) {
        throw new UsageError(`Missing value for --${name}`);
      }
    }
    if (value === '') {
      throw new UsageError(`Missing value for --${name}`);
    }
    if (name === 'repo' && value.startsWith('--')) {
      throw new UsageError(`Missing value for --${name}`);
    }
    values[name] = value;
  }
  if (leadingValues.repo !== undefined) {
    if (values.repo !== undefined) {
      throw new UsageError('Duplicate option: --repo');
    }
    values.repo = leadingValues.repo;
  }
  return { command, values, booleans };
}

function requireValue(values, name) {
  const value = values[name];
  if (value === undefined || value === '') {
    throw new UsageError(`Missing required option: --${name}`);
  }
  return value;
}

function parseCommaList(name, value) {
  const parts = value.split(',').map((part) => part.trim());
  if (parts.some((part) => part === '')) {
    throw new UsageError(
      `Invalid --${name}: expected a comma-separated list without empty entries`,
    );
  }
  return parts;
}

function parseNonNegativeInteger(name, value) {
  if (!/^\d+$/.test(value)) {
    throw new UsageError(`Invalid --${name}: expected a non-negative integer, got ${value}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new UsageError(`Invalid --${name}: integer is too large: ${value}`);
  }
  return parsed;
}

function parsePositiveInteger(name, value) {
  const parsed = parseNonNegativeInteger(name, value);
  if (parsed <= 0) {
    throw new UsageError(`Invalid --${name}: expected a positive integer, got ${value}`);
  }
  return parsed;
}

function resolveSyncDir(values) {
  if (values['sync-dir'] !== undefined) {
    return path.resolve(process.cwd(), values['sync-dir']);
  }
  // Match integrate-parallel.mjs: --repo defaults to the current directory
  // and a relative --repo is resolved against the current directory.
  const repo = values.repo !== undefined ? path.resolve(process.cwd(), values.repo) : process.cwd();
  let output;
  try {
    output = execFileSync(GIT_BIN, ['-C', repo, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error(
      `Could not resolve the git common directory for repository ${repo}; ` +
        'run inside a git repository, pass --repo pointing at one, or pass --sync-dir',
    );
  }
  const commonDir = output.trim();
  if (commonDir === '') {
    throw new Error(
      'Could not resolve the git common directory; pass --repo or --sync-dir explicitly',
    );
  }
  const absolute = path.isAbsolute(commonDir) ? commonDir : path.resolve(repo, commonDir);
  return path.join(absolute, 'intentmeans-live-sync');
}

async function loadLiveSync() {
  let kernel;
  try {
    kernel = await import(new URL('../packages/kernel/src/live-sync.ts', import.meta.url).href);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load packages/kernel/src/live-sync.ts: ${message}`);
  }
  for (const name of [
    'claimLane',
    'publishBroadcast',
    'pollSync',
    'getSyncStatus',
    'releaseLane',
  ]) {
    if (typeof kernel[name] !== 'function') {
      throw new Error(`Loaded live-sync module does not export ${name}()`);
    }
  }
  return kernel;
}

function printClaimHuman(result) {
  const { claim, overlaps } = result;
  const extras = [];
  if (claim.branch) {
    extras.push(`branch ${claim.branch}`);
  }
  if (claim.host) {
    extras.push(`host ${claim.host}`);
  }
  const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
  console.log(`Claimed lane "${claim.lane}"${suffix}`);
  console.log(`  paths: ${formatPaths(claim.paths)}`);
  console.log(`  claimed_at: ${claim.claimed_at}`);
  console.log(`  expires_at: ${claim.expires_at}`);
  console.log(`  updated_at: ${claim.updated_at}`);
  if (overlaps.length === 0) {
    console.log('Overlaps: none');
  } else {
    console.log(`Overlaps (${overlaps.length}):`);
    for (const overlap of overlaps) {
      console.log(`  ${overlap.other_lane}: ${overlap.my_path} overlaps ${overlap.other_path}`);
    }
  }
}

function printBroadcastLine(broadcast) {
  const paths = broadcast.paths.length > 0 ? ` paths: ${broadcast.paths.join(', ')}` : '';
  const symbols = broadcast.symbols.length > 0 ? ` symbols: ${broadcast.symbols.join(', ')}` : '';
  console.log(
    `#${broadcast.seq} ${broadcast.lane} [${broadcast.kind}] ${broadcast.summary}${paths}${symbols}`,
  );
}

function printPublishHuman(broadcast) {
  const deduplicated = broadcast.deduplicated === true ? ' (deduplicated)' : '';
  console.log(
    `Published #${broadcast.seq} [${broadcast.kind}] ${broadcast.lane}: ${broadcast.summary}${deduplicated}`,
  );
  if (broadcast.paths.length > 0) {
    console.log(`  id: ${broadcast.id}`);
    console.log(`  paths: ${broadcast.paths.join(', ')}`);
  } else {
    console.log(`  id: ${broadcast.id}`);
  }
  if (broadcast.symbols.length > 0) {
    console.log(`  symbols: ${broadcast.symbols.join(', ')}`);
  }
  console.log(`  created_at: ${broadcast.created_at}`);
}

function printPollHuman(result) {
  console.log(
    `Lane "${result.lane}" cursor ${result.cursor}: ${result.events.length} event(s), ${result.active_lanes.length} active lane(s)`,
  );
  console.log('Active lanes:');
  if (result.active_lanes.length === 0) {
    console.log('  (none)');
  } else {
    for (const claim of result.active_lanes) {
      console.log(`  ${claim.lane}: ${formatPaths(claim.paths)} (expires ${claim.expires_at})`);
    }
  }
  console.log('Events:');
  if (result.events.length === 0) {
    console.log('  (none)');
  } else {
    for (const broadcast of result.events) {
      printBroadcastLine(broadcast);
    }
  }
  if (result.overlaps.length === 0) {
    console.log('Overlaps: none');
  } else {
    console.log(`Overlaps (${result.overlaps.length}):`);
    for (const overlap of result.overlaps) {
      console.log(`  ${overlap.other_lane}: ${overlap.my_path} overlaps ${overlap.other_path}`);
    }
  }
}

function printStatusHuman(status) {
  console.log(`Active claims (${status.active_claims.length}):`);
  if (status.active_claims.length === 0) {
    console.log('  (none)');
  } else {
    for (const claim of status.active_claims) {
      const extras = [];
      if (claim.branch) {
        extras.push(`branch ${claim.branch}`);
      }
      if (claim.host) {
        extras.push(`host ${claim.host}`);
      }
      const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
      console.log(
        `  ${claim.lane}${suffix}: ${formatPaths(claim.paths)} (expires ${claim.expires_at})`,
      );
    }
  }
  console.log(`Stale claims: ${status.stale_count}`);
  if (status.overlaps.length === 0) {
    console.log('Overlaps: none');
  } else {
    console.log(`Overlaps (${status.overlaps.length}):`);
    for (const overlap of status.overlaps) {
      console.log(
        `  ${overlap.lane} <-> ${overlap.other_lane}: ${overlap.my_path} overlaps ${overlap.other_path}`,
      );
    }
  }
  console.log(`Recent broadcasts (${status.broadcasts.length}, last 20):`);
  if (status.broadcasts.length === 0) {
    console.log('  (none)');
  } else {
    for (const broadcast of status.broadcasts) {
      printBroadcastLine(broadcast);
    }
  }
}

async function main() {
  const kernel = await loadLiveSync();
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === '__help') {
    console.log(USAGE);
    return;
  }
  const { command, values, booleans } = parsed;
  const asJson = booleans.has('json');
  const syncDir = resolveSyncDir(values);

  if (command === 'claim') {
    const lane = requireValue(values, 'lane');
    const paths = parseCommaList('paths', requireValue(values, 'paths'));
    const host = hostname().trim();
    const result = kernel.claimLane(syncDir, {
      lane,
      paths,
      ...(values.branch !== undefined ? { branch: values.branch } : {}),
      ...(host !== '' ? { host } : {}),
      ...(values['ttl-ms'] !== undefined
        ? { ttlMs: parsePositiveInteger('ttl-ms', values['ttl-ms']) }
        : {}),
    });
    if (asJson) {
      printJson(result);
    } else {
      printClaimHuman(result);
    }
    return;
  }

  if (command === 'publish') {
    const lane = requireValue(values, 'lane');
    const kind = requireValue(values, 'kind');
    if (!KINDS.has(kind)) {
      throw new UsageError(
        `Invalid --kind: ${kind} (expected one of contract, interface, schema, hotspot, note)`,
      );
    }
    const summary = requireValue(values, 'summary');
    const broadcast = kernel.publishBroadcast(syncDir, {
      lane,
      kind,
      summary,
      ...(values.paths !== undefined ? { paths: parseCommaList('paths', values.paths) } : {}),
      ...(values.symbols !== undefined
        ? { symbols: parseCommaList('symbols', values.symbols) }
        : {}),
    });
    if (asJson) {
      printJson(broadcast);
    } else {
      printPublishHuman(broadcast);
    }
    return;
  }

  if (command === 'poll') {
    const lane = requireValue(values, 'lane');
    const result = kernel.pollSync(syncDir, {
      lane,
      ...(values.since !== undefined
        ? { sinceSeq: parseNonNegativeInteger('since', values.since) }
        : {}),
      ...(booleans.has('no-advance') ? { advanceCursor: false } : {}),
    });
    if (asJson) {
      printJson(result);
    } else {
      printPollHuman(result);
    }
    return;
  }

  if (command === 'status') {
    const result = kernel.getSyncStatus(syncDir);
    if (asJson) {
      printJson(result);
    } else {
      printStatusHuman(result);
    }
    return;
  }

  if (command === 'release') {
    const lane = requireValue(values, 'lane');
    const released = kernel.releaseLane(syncDir, { lane });
    if (asJson) {
      printJson({ lane, released });
    } else if (released) {
      console.log(`Released lane "${lane}"`);
    } else {
      console.log(`Lane "${lane}" had no recognized claim to release (no-op)`);
    }
    return;
  }

  throw new UsageError(`Unknown command: ${command}`);
}

try {
  await main();
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`Error: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exitCode = 1;
  }
}
