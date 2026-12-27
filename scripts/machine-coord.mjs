#!/usr/bin/env node
/**
 * IntentMeans machine-coordination CLI.
 *
 * `run` executes a command while holding a machine-local compute slot,
 * `quiesce` drains every pool into an exclusive still state and then runs a
 * command, `status` reports slot pools and a lightweight capacity snapshot,
 * `cleanup` conservatively scans (dry-run by default) or removes managed
 * git worktrees after verified backups (with live-process detection that
 * fails safe, and persistent protected paths), `protect` manages that
 * persistent protected-paths list, and `snippet` prints copy-pasteable
 * agent integration snippets. `snippet` only prints text: it never modifies
 * ~/.claude, ~/.codex, ~/.gemini, ~/.opencode, or any other global agent
 * configuration.
 */

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

const USAGE = `Usage:
  node scripts/machine-coord.mjs run [--pool <pool>] [--label <label>]
      [--timeout-ms <ms>] [--lock-root <dir>] [--no-openclinxr-interop] [--json]
      -- <cmd> [args...]
  node scripts/machine-coord.mjs quiesce [--label <label>]
      [--drain-timeout-ms <ms>] [--ttl-ms <ms>] [--timeout-ms <ms>]
      [--lock-root <dir>] [--no-openclinxr-interop] [--json] -- <cmd> [args...]
  node scripts/machine-coord.mjs status [--lock-root <dir>]
      [--no-openclinxr-interop] [--json]
  node scripts/machine-coord.mjs cleanup --root <dir> [--root <dir2>...]
      [--backup-root <dir>] [--min-age-hours <n>] [--protect <path>...]
      [--protected-file <path>] [--lock-root <dir>] [--no-openclinxr-interop]
      [--apply] [--json]
  node scripts/machine-coord.mjs protect list [--protected-file <path>] [--json]
  node scripts/machine-coord.mjs protect add <path> [path2...]
      [--protected-file <path>] [--json]
  node scripts/machine-coord.mjs protect remove <path> [path2...]
      [--protected-file <path>] [--json]
  node scripts/machine-coord.mjs snippet [--agent claude|antigravity|codex|opencode|all]

Commands:
  run       Run a command while holding one slot from a compute pool
            (default pool "heavy"). The child inherits stdio unless --json
            is passed; with --json the child output is captured and a single
            JSON result (exit code, pool, waited/held ms, stdout, stderr)
            is printed instead. The child exit code is propagated.
  quiesce   Drain all pools, hold every slot as a barrier, and run a
            command in the resulting still state. --drain-timeout-ms bounds
            the drain wait, --ttl-ms sets the quiesce lease, and
            --timeout-ms bounds waiting to enter the quiesce queue.
  status    Show lock root, pools (size/active/waiting), any active
            quiesce, and a secret-free capacity snapshot (CPU, load,
            memory, disk, active/waiting counts).
  cleanup   Scan managed worktree roots and classify each entry. This is a
            dry run unless --apply is passed: removable entries are removed
            only with --apply, and entries with unpushed commits, dirty
            changes, or non-regenerable assets are removed only after a
            verified, checksummed backup (git bundle, diffs, preserved
            files, manifest.json). Main, protected, active, recent, and
            uncertain entries are always skipped. Cleanup also performs
            live-process detection (process cwds via lsof on macOS or
            /proc on Linux, plus ps command lines): a worktree with a live
            process inside or executing from it is skip-active, and if live
            process inspection fails, cleanup fails safe to skip-uncertain
            and removes nothing. Persistent protected paths (see protect)
            are merged with --protect.
  protect   Manage the persistent protected-worktrees list so important
            worktrees stay protected without passing --protect every time:
            "protect list" shows it, "protect add <path>..." adds paths, and
            "protect remove <path>..." removes them. The file defaults to
            ~/.intentmeans/protected-worktrees.json (or
            $INTENTMEANS_PROTECTED_WORKTREES_FILE); pass --protected-file to
            use another file. A corrupt protected-paths file is an error:
            cleanup refuses to run rather than deleting anything.
  snippet   Print copy-pasteable integration snippets for Claude,
            Antigravity, Codex, or OpenCode (default: all). Printing only;
            global agent configuration is never modified.

Options:
  --pool <pool>             Slot pool for run (default "heavy"; built-in
                            pools: heavy, blender, gpu, browser-capture,
                            xr-headset). Use --pool xr-headset (size 1) for a
                            USB-connected XR headset (e.g. Meta Quest 3 over
                            ADB) validation or XR perf run.
  --label <label>           Human-readable label recorded on the holder
                            file / quiesce holder and usage log.
  --timeout-ms <ms>         run: maximum wait for a free slot. quiesce:
                            maximum wait for the quiesce queue head.
  --drain-timeout-ms <ms>   quiesce only: maximum wait for running jobs to
                            drain before the still state is declared.
  --ttl-ms <ms>             quiesce only: lease lifetime of the quiesce
                            holder (expired holders are reclaimed).
  --lock-root <dir>         Machine-coordination lock root (default:
                            $INTENTMEANS_LOCK_ROOT, else an existing
                            ~/.openclinxr/locks for OpenClinXR interop,
                            else ~/.intentmeans/locks).
  --no-openclinxr-interop   Do not use the OpenClinXR lock root or slot
                            environment interop; stay on the IntentMeans
                            lock root.
  --root <dir>              cleanup only: managed worktree root. Repeat
                            for multiple roots.
  --backup-root <dir>       cleanup only: directory under which verified
                            backup folders are written.
  --min-age-hours <n>       cleanup only: skip worktrees modified more
                            recently than <n> hours (default 24).
  --protect <path>          cleanup only: path to always skip. Repeatable,
                            and one flag may take several paths in a row.
  --protected-file <path>   cleanup/protect only: persistent protected
                            worktrees file (default:
                            ~/.intentmeans/protected-worktrees.json, or
                            $INTENTMEANS_PROTECTED_WORKTREES_FILE).
  --apply                   cleanup only: actually remove entries that
                            are classified removable (after a verified
                            backup when one is required). Without it,
                            cleanup is a dry run.
  --agent <name>            snippet only: claude, antigravity, codex,
                            opencode, or all (default all).
  --json                    Print machine-readable JSON.
  -h, --help                Show this help.
`;

const VALUE_ALIASES = new Map([
  ['pool', 'pool'],
  ['label', 'label'],
  ['timeout-ms', 'timeout-ms'],
  ['timeoutMs', 'timeout-ms'],
  ['drain-timeout-ms', 'drain-timeout-ms'],
  ['drainTimeoutMs', 'drain-timeout-ms'],
  ['ttl-ms', 'ttl-ms'],
  ['ttlMs', 'ttl-ms'],
  ['lock-root', 'lock-root'],
  ['lockRoot', 'lock-root'],
  ['root', 'root'],
  ['backup-root', 'backup-root'],
  ['backupRoot', 'backup-root'],
  ['min-age-hours', 'min-age-hours'],
  ['minAgeHours', 'min-age-hours'],
  ['protect', 'protect'],
  ['protected-file', 'protected-file'],
  ['protectedFile', 'protected-file'],
  ['agent', 'agent'],
]);
const BOOLEAN_ALIASES = new Map([
  ['json', 'json'],
  ['help', 'help'],
  ['apply', 'apply'],
  ['no-openclinxr-interop', 'no-openclinxr-interop'],
  ['noOpenclinxrInterop', 'no-openclinxr-interop'],
]);
const VALUE_FLAGS = new Set(VALUE_ALIASES.values());
const BOOLEAN_FLAGS = new Set(BOOLEAN_ALIASES.values());
const MULTI_VALUE_FLAGS = new Set(['root', 'protect']);
const COMMAND_VALUES = {
  run: new Set(['pool', 'label', 'timeout-ms', 'lock-root']),
  quiesce: new Set(['label', 'drain-timeout-ms', 'ttl-ms', 'timeout-ms', 'lock-root']),
  status: new Set(['lock-root']),
  cleanup: new Set([
    'root',
    'backup-root',
    'min-age-hours',
    'protect',
    'protected-file',
    'lock-root',
  ]),
  protect: new Set(['protected-file']),
  snippet: new Set(['agent']),
};
const COMMAND_BOOLEANS = {
  run: new Set(['json', 'no-openclinxr-interop']),
  quiesce: new Set(['json', 'no-openclinxr-interop']),
  status: new Set(['json', 'no-openclinxr-interop']),
  cleanup: new Set(['json', 'apply', 'no-openclinxr-interop']),
  protect: new Set(['json']),
  snippet: new Set(),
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
  if (target === '~') {
    return homedir();
  }
  if (target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(homedir(), target.slice(2));
  }
  return target;
}

function resolveDirectory(raw) {
  return path.resolve(expandHome(raw.trim()));
}

function readFlagValue(argv, index, rawName, inline) {
  if (inline !== undefined) {
    if (inline === '') {
      throw new UsageError(`Missing value for --${rawName}`);
    }
    return { value: inline, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`Missing value for --${rawName}`);
  }
  return { value, nextIndex: index + 1 };
}

function parseArgs(argv) {
  const [first] = argv;
  if (first === undefined) {
    throw new UsageError('Missing command');
  }
  if (first === '-h' || first === '--help' || first === 'help') {
    return {
      command: '__help',
      values: {},
      multi: { root: [], protect: [] },
      booleans: new Set(['help']),
      commandArgs: [],
      protectAction: undefined,
      protectPaths: [],
    };
  }
  const command = first.replace(/_/g, '-');
  if (!Object.hasOwn(COMMAND_VALUES, command)) {
    throw new UsageError(`Unknown command: ${first}`);
  }
  const rest = argv.slice(1);
  const values = {};
  const multi = { root: [], protect: [] };
  const booleans = new Set();
  let commandArgs = [];
  let protectAction;
  const protectPaths = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? '';
    if (token === '--') {
      commandArgs = rest.slice(i + 1);
      break;
    }
    if (token === '-h' || token === '--help') {
      booleans.add('help');
      continue;
    }
    if (!token.startsWith('--')) {
      if (command === 'run' || command === 'quiesce') {
        commandArgs = rest.slice(i);
        break;
      }
      if (command === 'protect') {
        if (protectAction === undefined) {
          protectAction = token;
        } else {
          protectPaths.push(token);
        }
        continue;
      }
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const booleanCanonical = BOOLEAN_ALIASES.get(rawName);
    if (booleanCanonical !== undefined && BOOLEAN_FLAGS.has(booleanCanonical)) {
      if (!COMMAND_BOOLEANS[command].has(booleanCanonical)) {
        throw new UsageError(`Unknown option for ${command}: --${rawName}`);
      }
      if (inline === undefined || inline === 'true') {
        booleans.add(booleanCanonical);
      } else if (inline !== 'false') {
        throw new UsageError(`Option --${rawName} does not take a value: ${inline}`);
      }
      continue;
    }
    const canonical = VALUE_ALIASES.get(rawName);
    if (canonical === undefined || !VALUE_FLAGS.has(canonical)) {
      throw new UsageError(`Unknown option for ${command}: --${rawName}`);
    }
    if (!COMMAND_VALUES[command].has(canonical)) {
      throw new UsageError(`Unknown option for ${command}: --${rawName}`);
    }
    const read = readFlagValue(rest, i, rawName, inline);
    i = read.nextIndex;
    if (MULTI_VALUE_FLAGS.has(canonical)) {
      multi[canonical].push(read.value);
      // Also accept the variadic form (--protect <p1> <p2>...) in addition
      // to repeating the flag; values run until the next --flag.
      while (i + 1 < rest.length && !(rest[i + 1] ?? '').startsWith('--')) {
        i += 1;
        multi[canonical].push(rest[i] ?? '');
      }
    } else {
      values[canonical] = read.value;
    }
  }
  if (command === 'protect' && commandArgs.length > 0) {
    // Tokens after `--` are the protect subcommand and/or its paths.
    const [firstAfterDashDash, ...remainingAfterDashDash] = commandArgs;
    if (protectAction === undefined && firstAfterDashDash !== undefined) {
      protectAction = firstAfterDashDash;
      protectPaths.push(...remainingAfterDashDash);
    } else {
      protectPaths.push(...commandArgs);
    }
    commandArgs = [];
  }
  if (command !== 'run' && command !== 'quiesce' && commandArgs.length > 0) {
    throw new UsageError(`Unexpected argument: ${commandArgs[0]}`);
  }
  return {
    command: booleans.has('help') ? '__help' : command,
    values,
    multi,
    booleans,
    commandArgs,
    protectAction,
    protectPaths,
  };
}

// Strip ANSI escape sequences and replace terminal control characters so
// holder labels, paths, and other untrusted strings cannot forge extra
// terminal lines in human-readable output.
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
    const body = error.body !== null && typeof error.body === 'object' ? error.body : undefined;
    const bodyMessage =
      body !== undefined && typeof body.message === 'string' ? body.message : undefined;
    const message = bodyMessage ?? (error instanceof Error ? error.message : String(error));
    return sanitizeTerminal(status !== undefined ? `${message} (status ${status})` : message);
  }
  return sanitizeTerminal(error);
}

function parseNonNegativeInteger(name, raw) {
  if (!/^\d+$/.test(raw.trim())) {
    throw new UsageError(`Invalid --${name}: expected a non-negative integer, got ${raw}`);
  }
  return Number(raw.trim());
}

function parseNonNegativeNumber(name, raw) {
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new UsageError(`Invalid --${name}: expected a non-negative number, got ${raw}`);
  }
  return Number(trimmed);
}

function coordinatorOptions(parsed) {
  return {
    ...(typeof parsed.values['lock-root'] === 'string' && parsed.values['lock-root'].trim() !== ''
      ? { lockRoot: resolveDirectory(parsed.values['lock-root']) }
      : {}),
    ...(parsed.booleans.has('no-openclinxr-interop') ? { interopOpenClinXR: false } : {}),
  };
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function errorFields(error) {
  const fields = {
    error: formatError(error),
  };
  if (error !== null && typeof error === 'object') {
    if (typeof error.code === 'string') {
      fields.code = error.code;
    }
    if (typeof error.pool === 'string') {
      fields.pool = error.pool;
    }
    if (typeof error.waitedMs === 'number') {
      fields.waitedMs = error.waitedMs;
    }
    if (typeof error.timeoutMs === 'number') {
      fields.timeoutMs = error.timeoutMs;
    }
  }
  return fields;
}

function printJsonError(error, extra) {
  printJson({ ok: false, ...extra, ...errorFields(error) });
  process.exitCode = 1;
  return true;
}

function requireCommand(command, commandArgs) {
  if (commandArgs.length === 0) {
    throw new UsageError(`Missing command for ${command}: pass -- <cmd> [args...]`);
  }
  return commandArgs;
}

function spawnAndWait(command, args, options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    if (options.capture) {
      child.stdout?.on('data', (chunk) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on('data', (chunk) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    }
    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      const result = { exitCode: code, signal };
      if (options.capture) {
        result.stdout = Buffer.concat(stdoutChunks).toString('utf8');
        result.stderr = Buffer.concat(stderrChunks).toString('utf8');
      }
      resolve(result);
    });
  });
}

async function runCommandRun(parsed, kernel) {
  const args = requireCommand('run', parsed.commandArgs);
  const [command, ...childArgs] = args;
  const pool = parsed.values.pool ?? 'heavy';
  const label = parsed.values.label ?? pool;
  const timeoutMs =
    parsed.values['timeout-ms'] !== undefined
      ? parseNonNegativeInteger('timeout-ms', parsed.values['timeout-ms'])
      : undefined;
  const asJson = parsed.booleans.has('json');
  let result;
  try {
    result = await kernel.runCommandWithMachineSlot({
      ...coordinatorOptions(parsed),
      pool,
      label,
      ...(timeoutMs !== undefined ? { waitTimeoutMs: timeoutMs } : {}),
      command,
      args: childArgs,
      stdio: asJson ? 'pipe' : 'inherit',
    });
  } catch (error) {
    if (asJson) {
      printJsonError(error, { pool, label, command, args: childArgs });
      return;
    }
    throw error;
  }
  if (asJson) {
    printJson({
      ok: result.exitCode === 0,
      command,
      args: childArgs,
      pool: result.pool,
      label,
      exitCode: result.exitCode,
      signal: result.signal,
      waitedMs: result.waitedMs,
      heldMs: result.heldMs,
      quiesced: result.quiesced,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    });
  }
  process.exitCode = result.exitCode ?? 1;
}

async function runQuiesce(parsed, kernel) {
  const args = requireCommand('quiesce', parsed.commandArgs);
  const [command, ...childArgs] = args;
  const label = parsed.values.label ?? 'quiesce';
  const drainTimeoutMs =
    parsed.values['drain-timeout-ms'] !== undefined
      ? parseNonNegativeInteger('drain-timeout-ms', parsed.values['drain-timeout-ms'])
      : undefined;
  const ttlMs =
    parsed.values['ttl-ms'] !== undefined
      ? parseNonNegativeInteger('ttl-ms', parsed.values['ttl-ms'])
      : undefined;
  const timeoutMs =
    parsed.values['timeout-ms'] !== undefined
      ? parseNonNegativeInteger('timeout-ms', parsed.values['timeout-ms'])
      : undefined;
  const asJson = parsed.booleans.has('json');
  const extra = { label, command, args: childArgs };
  let handle;
  try {
    handle = await kernel.acquireQuiesce({
      ...coordinatorOptions(parsed),
      label,
      ...(drainTimeoutMs !== undefined ? { drainTimeoutMs } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(timeoutMs !== undefined ? { waitTimeoutMs: timeoutMs } : {}),
    });
  } catch (error) {
    if (asJson) {
      printJsonError(error, extra);
      return;
    }
    throw error;
  }
  const startedAt = performance.now();
  let spawned;
  let spawnError;
  try {
    spawned = await spawnAndWait(command, childArgs, {
      cwd: process.cwd(),
      env: { ...process.env, INTENTMEANS_QUIESCE_HELD: handle.token },
      capture: asJson,
    });
  } catch (error) {
    spawnError = error;
  } finally {
    handle.release();
  }
  const heldMs = Math.round(performance.now() - startedAt);
  if (spawnError !== undefined) {
    if (asJson) {
      printJsonError(spawnError, { ...extra, quiesced: true, heldMs });
      return;
    }
    throw spawnError;
  }
  if (asJson) {
    printJson({
      ok: spawned.exitCode === 0,
      ...extra,
      exitCode: spawned.exitCode,
      signal: spawned.signal,
      quiesced: true,
      pools: handle.pools,
      waitedMs: 0,
      heldMs,
      stdout: spawned.stdout ?? '',
      stderr: spawned.stderr ?? '',
    });
  }
  process.exitCode = spawned.exitCode ?? 1;
}

function printStatusHuman(status) {
  console.log(`Machine coordinator status (${sanitizeTerminal(status.root)}):`);
  console.log(`  OpenClinXR interop: ${status.interopOpenClinXR ? 'yes' : 'no'}`);
  if (status.quiesce !== null && status.quiesce !== undefined) {
    const quiesce = status.quiesce;
    console.log(
      `  quiesce: active state=${sanitizeTerminal(quiesce.state)} label=${sanitizeTerminal(quiesce.label)} ` +
        `pid=${sanitizeTerminal(quiesce.pid)} startedAt=${sanitizeTerminal(quiesce.startedAt)} ` +
        `pools=${(quiesce.pools ?? []).map((pool) => sanitizeTerminal(pool)).join(',')}`,
    );
  } else {
    console.log('  quiesce: none');
  }
  console.log('  pools:');
  for (const pool of status.pools ?? []) {
    console.log(
      `    ${sanitizeTerminal(pool.pool)}: size=${sanitizeTerminal(pool.size)} active=${sanitizeTerminal(pool.active)} waiting=${sanitizeTerminal(pool.waiting)}`,
    );
    for (const holder of pool.holders ?? []) {
      console.log(
        `      pid=${sanitizeTerminal(holder.pid)} label=${sanitizeTerminal(holder.label)} cwd=${sanitizeTerminal(holder.cwd)} startedAt=${sanitizeTerminal(holder.startedAt)}`,
      );
    }
  }
  const capacity = status.capacity;
  if (capacity !== undefined && capacity !== null) {
    console.log(
      `  capacity: cpu=${sanitizeTerminal(capacity.cpuCount)} load1m=${sanitizeTerminal(capacity.loadAvg1m)} ` +
        `freeMemMb=${sanitizeTerminal(capacity.freeMemMb)} totalMemMb=${sanitizeTerminal(capacity.totalMemMb)}` +
        `${capacity.diskFreeGb !== undefined ? ` diskFreeGb=${sanitizeTerminal(capacity.diskFreeGb)}` : ''} ` +
        `activeSlots=${sanitizeTerminal(capacity.activeSlots)} waitingJobs=${sanitizeTerminal(capacity.waitingJobs)} ` +
        `quiesced=${capacity.quiesced ? 'yes' : 'no'} updatedAt=${sanitizeTerminal(capacity.updatedAt)}`,
    );
  }
}

async function runStatus(parsed, kernel) {
  const status = kernel.readMachineCoordinatorStatus(coordinatorOptions(parsed));
  if (parsed.booleans.has('json')) {
    printJson(status);
    return;
  }
  printStatusHuman(status);
}

function printCleanupHuman(report) {
  const mode = report.dryRun ? 'dry-run (pass --apply to actually remove entries)' : 'apply';
  console.log(
    `Worktree cleanup (${mode}) at ${sanitizeTerminal(report.scannedAt)} ` +
      `for ${sanitizeTerminal((report.managedRoots ?? []).length)} root(s):`,
  );
  for (const root of report.managedRoots ?? []) {
    console.log(`  root: ${sanitizeTerminal(root)}`);
  }
  const summary = report.summary ?? {};
  const summaryText = Object.entries(summary)
    .map(([key, value]) => `${sanitizeTerminal(key)}=${sanitizeTerminal(value)}`)
    .join(' ');
  console.log(`  summary: ${summaryText}`);
  console.log(
    `  removed=${sanitizeTerminal(report.removedCount ?? 0)} backups=${sanitizeTerminal(report.backupCount ?? 0)}`,
  );
  for (const entry of report.results ?? report.entries ?? []) {
    const reasons = (entry.reasons ?? []).map((reason) => sanitizeTerminal(reason)).join(', ');
    console.log(
      `  ${sanitizeTerminal(entry.classification)}: ${sanitizeTerminal(entry.path)}` +
        `${entry.removed ? ' removed' : ''}` +
        `${entry.backupPath !== undefined ? ` backup=${sanitizeTerminal(entry.backupPath)}` : ''}` +
        `${reasons === '' ? '' : ` (${reasons})`}`,
    );
  }
}

function protectedFileOptions(parsed) {
  return typeof parsed.values['protected-file'] === 'string' &&
    parsed.values['protected-file'].trim() !== ''
    ? { protectedPathsFile: resolveDirectory(parsed.values['protected-file']) }
    : {};
}

function requireProtectKernel(kernel) {
  for (const name of [
    'readPersistentProtectedPaths',
    'addPersistentProtectedPaths',
    'removePersistentProtectedPaths',
  ]) {
    if (typeof kernel[name] !== 'function') {
      throw new Error(
        `Kernel does not export ${name}. Build the kernel first: pnpm --filter @intentmeans/kernel build`,
      );
    }
  }
}

async function runProtect(parsed, kernel) {
  const action = parsed.protectAction;
  if (action !== 'list' && action !== 'add' && action !== 'remove') {
    throw new UsageError(
      'Missing or invalid protect subcommand: expected "protect list", ' +
        '"protect add <path>...", or "protect remove <path>..."',
    );
  }
  const asJson = parsed.booleans.has('json');
  const fileOptions = protectedFileOptions(parsed);
  try {
    requireProtectKernel(kernel);
    if (action === 'list') {
      if (parsed.protectPaths.length > 0) {
        throw new UsageError(`Unexpected argument for protect list: ${parsed.protectPaths[0]}`);
      }
      const result = kernel.readPersistentProtectedPaths(fileOptions);
      if (asJson) {
        printJson({
          ok: true,
          action,
          file: result.file,
          exists: result.exists,
          paths: result.paths,
        });
        return;
      }
      console.log(`Persistent protected worktrees (${sanitizeTerminal(result.file)}):`);
      if (result.paths.length === 0) {
        console.log('  (none)');
      } else {
        for (const entry of result.paths) {
          console.log(`  ${sanitizeTerminal(entry)}`);
        }
      }
      return;
    }
    if (parsed.protectPaths.length === 0) {
      throw new UsageError(`Missing path for protect ${action}: pass at least one path`);
    }
    const targets = parsed.protectPaths.map((target) => resolveDirectory(target));
    const result =
      action === 'add'
        ? kernel.addPersistentProtectedPaths(targets, fileOptions)
        : kernel.removePersistentProtectedPaths(targets, fileOptions);
    if (asJson) {
      printJson({
        ok: true,
        action,
        file: result.file,
        exists: result.exists,
        paths: result.paths,
      });
      return;
    }
    const verb = action === 'add' ? 'Protected' : 'Removed protection from';
    for (const target of targets) {
      console.log(`${verb}: ${sanitizeTerminal(target)}`);
    }
    console.log(
      `Persistent protected worktrees (${sanitizeTerminal(result.file)}): ${result.paths.length} path(s)`,
    );
    for (const entry of result.paths) {
      console.log(`  ${sanitizeTerminal(entry)}`);
    }
  } catch (error) {
    if (asJson && !(error instanceof UsageError)) {
      printJsonError(error, { action });
      return;
    }
    throw error;
  }
}

async function runCleanup(parsed, kernel) {
  if (parsed.multi.root.length === 0) {
    throw new UsageError('Missing required option: --root');
  }
  const managedRoots = parsed.multi.root.map((root) => resolveDirectory(root));
  const protectedPaths = parsed.multi.protect.map((target) => resolveDirectory(target));
  const minAgeHours =
    parsed.values['min-age-hours'] !== undefined
      ? parseNonNegativeNumber('min-age-hours', parsed.values['min-age-hours'])
      : undefined;
  const report = await kernel.cleanupManagedWorktrees({
    ...coordinatorOptions(parsed),
    ...protectedFileOptions(parsed),
    managedRoots,
    ...(protectedPaths.length > 0 ? { protectedPaths } : {}),
    ...(typeof parsed.values['backup-root'] === 'string' &&
    parsed.values['backup-root'].trim() !== ''
      ? { backupRoot: resolveDirectory(parsed.values['backup-root']) }
      : {}),
    ...(minAgeHours !== undefined ? { minAgeHours } : {}),
    dryRun: !parsed.booleans.has('apply'),
  });
  if (parsed.booleans.has('json')) {
    printJson(report);
    return;
  }
  printCleanupHuman(report);
}

const SNIPPET_AGENTS = ['claude', 'antigravity', 'codex', 'opencode'];

const SNIPPETS = {
  claude: `## Claude

Paste into this project's \`CLAUDE.md\` (project instructions, not the global ~/.claude configuration):

\`\`\`markdown
# Machine coordination (IntentMeans)

This machine is shared. Coordinate heavy work through the machine slot
pools instead of running unbounded parallel jobs:

- Wrap heavy commands in a slot:
  \`node scripts/machine-coord.mjs run --pool heavy --label "<short-label>" -- <command>\`
- Pools: \`heavy\`, \`blender\`, \`gpu\`, \`browser-capture\`, \`xr-headset\`.
  Slot-held child processes get capped \`TURBO_CONCURRENCY\` / vitest worker
  counts.
- For a USB-connected XR headset (e.g. Meta Quest 3 over ADB validation or
  XR perf runs), use the exclusive \`xr-headset\` pool:
  \`node scripts/machine-coord.mjs run --pool xr-headset --label "<short-label>" -- <command>\`
- Before benchmarks or measurements that need a still machine, quiesce:
  \`node scripts/machine-coord.mjs quiesce --label "<label>" --drain-timeout-ms 60000 -- <command>\`
  Quiesce drains running jobs, holds every pool, and releases afterwards.
- Check who is using the machine first:
  \`node scripts/machine-coord.mjs status --json\`
- Worktree cleanup is dry-run by default and backup-verified with
  \`--apply\`; never delete worktrees by hand:
  \`node scripts/machine-coord.mjs cleanup --root <managed-dir> --json\`
- In TypeScript, prefer \`withMachineSlot\` / \`withQuiesce\` /
  \`runCommandWithMachineSlot\` from \`@intentmeans/kernel\`.
\`\`\``,
  antigravity: `## Antigravity

Paste into this project's Antigravity rules (for example \`.antigravity/rules.md\` or the workspace GEMINI instructions, not a global configuration):

\`\`\`markdown
# Machine coordination (IntentMeans)

This machine is shared. Coordinate heavy work through the machine slot
pools instead of running unbounded parallel jobs:

- Wrap heavy commands in a slot:
  \`node scripts/machine-coord.mjs run --pool heavy --label "<short-label>" -- <command>\`
- Pools: \`heavy\`, \`blender\`, \`gpu\`, \`browser-capture\`, \`xr-headset\`.
  Slot-held child processes get capped \`TURBO_CONCURRENCY\` / vitest worker
  counts.
- For a USB-connected XR headset (e.g. Meta Quest 3 over ADB validation or
  XR perf runs), use the exclusive \`xr-headset\` pool:
  \`node scripts/machine-coord.mjs run --pool xr-headset --label "<short-label>" -- <command>\`
- Before benchmarks or measurements that need a still machine, quiesce:
  \`node scripts/machine-coord.mjs quiesce --label "<label>" --drain-timeout-ms 60000 -- <command>\`
  Quiesce drains running jobs, holds every pool, and releases afterwards.
- Check who is using the machine first:
  \`node scripts/machine-coord.mjs status --json\`
- Worktree cleanup is dry-run by default and backup-verified with
  \`--apply\`; never delete worktrees by hand:
  \`node scripts/machine-coord.mjs cleanup --root <managed-dir> --json\`
- In TypeScript, prefer \`withMachineSlot\` / \`withQuiesce\` /
  \`runCommandWithMachineSlot\` from \`@intentmeans/kernel\`.
\`\`\``,
  codex: `## Codex

Paste into this project's \`AGENTS.md\` (project instructions, not the global ~/.codex configuration):

\`\`\`markdown
# Machine coordination (IntentMeans)

This machine is shared. Coordinate heavy work through the machine slot
pools instead of running unbounded parallel jobs:

- Wrap heavy commands in a slot:
  \`node scripts/machine-coord.mjs run --pool heavy --label "<short-label>" -- <command>\`
- Pools: \`heavy\`, \`blender\`, \`gpu\`, \`browser-capture\`, \`xr-headset\`.
  Slot-held child processes get capped \`TURBO_CONCURRENCY\` / vitest worker
  counts.
- For a USB-connected XR headset (e.g. Meta Quest 3 over ADB validation or
  XR perf runs), use the exclusive \`xr-headset\` pool:
  \`node scripts/machine-coord.mjs run --pool xr-headset --label "<short-label>" -- <command>\`
- Before benchmarks or measurements that need a still machine, quiesce:
  \`node scripts/machine-coord.mjs quiesce --label "<label>" --drain-timeout-ms 60000 -- <command>\`
  Quiesce drains running jobs, holds every pool, and releases afterwards.
- Check who is using the machine first:
  \`node scripts/machine-coord.mjs status --json\`
- Worktree cleanup is dry-run by default and backup-verified with
  \`--apply\`; never delete worktrees by hand:
  \`node scripts/machine-coord.mjs cleanup --root <managed-dir> --json\`
- In TypeScript, prefer \`withMachineSlot\` / \`withQuiesce\` /
  \`runCommandWithMachineSlot\` from \`@intentmeans/kernel\`.
\`\`\``,
  opencode: `## OpenCode

Paste into this project's \`AGENTS.md\` (project instructions, not the global OpenCode configuration):

\`\`\`markdown
# Machine coordination (IntentMeans)

This machine is shared. Coordinate heavy work through the machine slot
pools instead of running unbounded parallel jobs:

- Wrap heavy commands in a slot:
  \`node scripts/machine-coord.mjs run --pool heavy --label "<short-label>" -- <command>\`
- Pools: \`heavy\`, \`blender\`, \`gpu\`, \`browser-capture\`, \`xr-headset\`.
  Slot-held child processes get capped \`TURBO_CONCURRENCY\` / vitest worker
  counts.
- For a USB-connected XR headset (e.g. Meta Quest 3 over ADB validation or
  XR perf runs), use the exclusive \`xr-headset\` pool:
  \`node scripts/machine-coord.mjs run --pool xr-headset --label "<short-label>" -- <command>\`
- Before benchmarks or measurements that need a still machine, quiesce:
  \`node scripts/machine-coord.mjs quiesce --label "<label>" --drain-timeout-ms 60000 -- <command>\`
  Quiesce drains running jobs, holds every pool, and releases afterwards.
- Check who is using the machine first:
  \`node scripts/machine-coord.mjs status --json\`
- Worktree cleanup is dry-run by default and backup-verified with
  \`--apply\`; never delete worktrees by hand:
  \`node scripts/machine-coord.mjs cleanup --root <managed-dir> --json\`
- In TypeScript, prefer \`withMachineSlot\` / \`withQuiesce\` /
  \`runCommandWithMachineSlot\` from \`@intentmeans/kernel\`.
\`\`\``,
};

function runSnippet(parsed) {
  const agent = (parsed.values.agent ?? 'all').trim().toLowerCase();
  if (agent !== 'all' && !SNIPPET_AGENTS.includes(agent)) {
    throw new UsageError(
      `Invalid --agent: expected claude, antigravity, codex, opencode, or all, got ${parsed.values.agent}`,
    );
  }
  const intro =
    'Copy-paste machine-coordination snippets. This command only prints text; ' +
    'it never modifies global agent configuration (~/.claude, ~/.codex, ~/.gemini, ~/.opencode).';
  const sections =
    agent === 'all' ? SNIPPET_AGENTS.map((name) => SNIPPETS[name]) : [SNIPPETS[agent]];
  console.log([intro, ...sections].join('\n\n'));
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === '__help') {
    console.log(USAGE);
    return;
  }
  if (parsed.command === 'snippet') {
    runSnippet(parsed);
    return;
  }
  const kernel = await loadKernel();
  if (parsed.command === 'run') {
    await runCommandRun(parsed, kernel);
  } else if (parsed.command === 'quiesce') {
    await runQuiesce(parsed, kernel);
  } else if (parsed.command === 'status') {
    await runStatus(parsed, kernel);
  } else if (parsed.command === 'cleanup') {
    await runCleanup(parsed, kernel);
  } else if (parsed.command === 'protect') {
    await runProtect(parsed, kernel);
  } else {
    throw new UsageError(`Unknown command: ${parsed.command}`);
  }
}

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
