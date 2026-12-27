#!/usr/bin/env node
/**
 * Integrate parallel branches into the current branch.
 *
 * Batch mode squash-merges every ref onto a detached HEAD and moves that
 * HEAD with temporary commit-tree commits, then restores the original
 * branch before preparing and making the single real commit. The temporary
 * commits are unreachable objects: moving only detached HEAD means the
 * branch ref never moves during staging and ancestry stays right for
 * stacked refs, and the only commit created on the branch goes through
 * hooks. Per-branch mode makes one ordinary merge commit per ref.
 *
 * A conflicted merge is offered to combine-insertions.mjs; sections it
 * cannot prove independent keep their markers and the run stops.
 * Progress and child output go to stderr; stdout is the final report.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 1800000;
const DEFAULT_MIN_TEST_COUNT = 1;
// An ownerless/corrupt lock (crash between mkdir and owner.json) or an
// orphaned `.recover` mutex becomes recoverable once it is older than this
// grace period; a live holder writes owner.json within milliseconds of
// mkdir, so the grace only ever expires for abandoned locks.
const LOCK_RECOVERY_GRACE_MS = 5000;
const LOCK_FILE_NAME = 'intentmeans-integrate.lock';
const REPORT_FILE_NAME = 'intentmeans-integrate-report.json';
const BATCH_STAGING_MESSAGE = 'integrate-parallel staging';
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
const OPERATION_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
];

const USAGE = `Usage:
  node scripts/integrate-parallel.mjs [--repo path] [--config path] --refs a,b,c [--mode batch|per-branch] [options]

Options:
  --repo <path>           Repository to operate on (default: current directory).
  --config <path>         Integration config JSON (default: <repo>/.intentmeans/integrate.json if present).
  --refs <a,b,c>          Comma-separated refs to integrate.
  --mode <mode>          batch or per-branch (default: batch).
  --prepare <cmd>         Prepare command to run before committing (repeatable).
  --test-cmd <cmd>        Full test command to run after committing.
  --lock-path <path>      Lock directory path for the full test phase.
  --lock-timeout-ms <ms>  How long to wait for the lock (default: 1800000).
  --min-tests <n>         Minimum executed tests required (default: 1).
  --order <order>         auto, ours-first, or theirs-first for combining (default: auto).
  --message-prefix <text> Commit message prefix (default: chore(integrate):).
  --report <path>         Report JSON path.
  --json                  Print the JSON report to stdout.
  --dry-run               Validate and resolve refs only; change nothing.
  -h, --help              Show this help.

Exit codes: 0 = success, 1 = failure, 2 = usage/config/preflight refusal,
3 = unresolved conflict, 4 = lock timeout, 130/143 = interrupted.`;

class UsageError extends Error {}

class IntegrationError extends Error {
  constructor(stage, exitCode, message, recoveryHint) {
    super(message);
    this.stage = stage;
    this.exitCode = exitCode;
    this.recoveryHint = recoveryHint;
  }
}

class SignalInterrupt extends Error {
  constructor(signal) {
    super(`Interrupted by ${signal}`);
    this.signalName = signal;
    this.exitCode = signal === 'SIGTERM' ? 143 : 130;
  }
}

function buildStrippedEnv() {
  const env = { ...process.env };
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

const childEnv = buildStrippedEnv();
let activeChild = null;
let activeKillTimer = null;
let interruptedSignal = null;

function killActiveChild(signal) {
  const child = activeChild;
  if (!child || typeof child.pid !== 'number') {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The process may already have exited.
  }
}

function handleSignal(signal) {
  if (!interruptedSignal) {
    interruptedSignal = signal;
  }
  killActiveChild(signal);
  if (activeChild && !activeKillTimer) {
    activeKillTimer = setTimeout(() => {
      activeKillTimer = null;
      killActiveChild('SIGKILL');
    }, 10000);
  }
}

function installSignalHandlers() {
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}

function removeSignalHandlers() {
  process.removeListener('SIGINT', handleSignal);
  process.removeListener('SIGTERM', handleSignal);
  if (activeKillTimer) {
    clearTimeout(activeKillTimer);
    activeKillTimer = null;
  }
}

function checkSignal() {
  if (interruptedSignal) {
    throw new SignalInterrupt(interruptedSignal);
  }
}

async function loadKernel() {
  try {
    const kernel = await import('@intentmeans/kernel');
    if (typeof kernel.validateIntegrationConfig === 'function') {
      return kernel;
    }
  } catch {
    // Not built yet: Node can load the import-free source directly.
  }
  return import(new URL('../packages/kernel/src/parallel-integrate.ts', import.meta.url).href);
}

function parseNumberOption(flag, value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new UsageError(`Invalid numeric value for ${flag}: ${value}`);
  }
  return number;
}

// One table drives CLI parsing and loadConfig's merge (repo/config are CLI-only).
const VALUE_OPTIONS = new Map([
  ['--repo', { key: 'repo' }],
  ['--config', { key: 'config' }],
  ['--refs', { key: 'refs', parse: (_flag, value) => value.split(',').map((part) => part.trim()) }],
  ['--mode', { key: 'mode' }],
  ['--prepare', { key: 'prepareCommands', append: true }],
  ['--test-cmd', { key: 'fullTestCommand' }],
  ['--lock-path', { key: 'lockPath' }],
  ['--lock-timeout-ms', { key: 'lockTimeoutMs', parse: parseNumberOption }],
  ['--min-tests', { key: 'minTestCount', parse: parseNumberOption }],
  ['--order', { key: 'order' }],
  ['--message-prefix', { key: 'commitMessagePrefix' }],
  ['--report', { key: 'reportPath' }],
]);

function assignOption(options, flag, value) {
  const spec = VALUE_OPTIONS.get(flag);
  if (!spec) {
    throw new UsageError(`Unknown option: ${flag}`);
  }
  const parsed = spec.parse ? spec.parse(flag, value) : value;
  if (spec.append) {
    options[spec.key] ??= [];
    options[spec.key].push(parsed);
    return;
  }
  options[spec.key] = parsed;
}

const BOOLEAN_OPTIONS = new Map([
  ['-h', 'help'],
  ['--help', 'help'],
  ['--json', 'json'],
  ['--dry-run', 'dryRun'],
]);

function assignEqualsOption(options, arg) {
  const eq = arg.indexOf('=');
  const flag = arg.slice(0, eq);
  if (!VALUE_OPTIONS.has(flag)) {
    throw new UsageError(`Unknown option: ${arg}`);
  }
  const value = arg.slice(eq + 1);
  if (value === '') {
    throw new UsageError(`Missing value for ${flag}`);
  }
  assignOption(options, flag, value);
}

function parseArgs(rawArgv) {
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  // Unset value options stay absent (read back as undefined) until assigned.
  const options = {
    repo: process.cwd(),
    config: null,
    refs: null,
    prepareCommands: null,
    json: false,
    dryRun: false,
    help: false,
  };
  const positionals = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const booleanKey = BOOLEAN_OPTIONS.get(arg);
    if (booleanKey) {
      options[booleanKey] = true;
      continue;
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      assignEqualsOption(options, arg);
      continue;
    }
    if (VALUE_OPTIONS.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`Missing value for ${arg}`);
      }
      assignOption(options, arg, value);
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new UsageError(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }

  if (positionals.length > 0) {
    throw new UsageError(`Unexpected argument(s): ${positionals.join(' ')}`);
  }
  if (options.repo === '') {
    throw new UsageError('Missing value for --repo');
  }
  options.repo = path.resolve(options.repo);
  return options;
}

function appendChunk(state, chunk, forward, collectStdout) {
  if (forward) {
    process.stderr.write(chunk);
  }
  state.output = (state.output + chunk).slice(-MAX_OUTPUT_CHARS);
  if (collectStdout) {
    state.stdout = (state.stdout + chunk).slice(-MAX_OUTPUT_CHARS);
  }
}

function wireChildOutput(child, state, forward) {
  if (child.stdout) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => appendChunk(state, chunk, forward, true));
  }
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => appendChunk(state, chunk, forward, false));
  }
}

function clearActiveChild(child) {
  if (activeChild !== child) {
    return;
  }
  activeChild = null;
  clearTimeout(activeKillTimer);
  activeKillTimer = null;
}

// Only interruptible children (prepare, test, commit) are signalled. Short git
// steps, above all restoring HEAD, must finish so the repository stays consistent.
function runCommand({
  command,
  args = [],
  shell = false,
  cwd,
  forward = false,
  interruptible = false,
}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        shell,
        cwd,
        detached: true,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        code: 1,
        signal: null,
        output: error instanceof Error ? error.message : String(error),
        stdout: '',
        error,
      });
      return;
    }
    if (interruptible) {
      activeChild = child;
    }
    const state = { output: '', stdout: '', spawnError: null };
    wireChildOutput(child, state, forward);
    child.on('error', (error) => {
      state.spawnError = error;
    });
    child.on('close', (code, signal) => {
      clearActiveChild(child);
      resolve({
        code: code ?? (state.spawnError ? 1 : null),
        signal: signal ?? null,
        output: state.output,
        stdout: state.stdout,
        error: state.spawnError,
      });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function runGit(ctx, args, { forward = false, interruptible = false } = {}) {
  return runCommand({
    command: 'git',
    args: ['-C', ctx.repoPath, ...args],
    cwd: ctx.cwd,
    forward,
    interruptible,
  });
}

async function gitCapture(ctx, args) {
  const result = await runGit(ctx, args);
  return { ...result, text: result.stdout.trim() };
}

// Run a git step that must succeed. `check: false` is only for restoring
// HEAD, which must run even after a signal and is never interruptible.
async function gitChecked(
  ctx,
  args,
  label,
  { stage = 'merge', exitCode = 1, hint, timing, forward = false, check = true } = {},
) {
  const started = performance.now();
  const result = await runGit(ctx, args, { forward });
  if (timing) {
    addTiming(ctx, timing, started);
  }
  if (check) {
    checkSignal();
  }
  if (result.code !== 0) {
    throw new IntegrationError(stage, exitCode, `${label}${resultDetail(result)}`, hint);
  }
  return result;
}

async function gitLine(ctx, args, label, options) {
  const result = await gitChecked(ctx, args, label, options);
  return firstLine(result.stdout);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function firstLine(text) {
  return (text ?? '').split('\n')[0]?.trim() ?? '';
}

function resultDetail(result) {
  const text = (result.output ?? '').trim();
  if (text === '') {
    return result.error ? `\n${errorMessage(result.error)}` : '';
  }
  const limited = text.length > 2000 ? text.slice(text.length - 2000) : text;
  return `\n${limited}`;
}

function setStage(ctx, stage) {
  ctx.currentStage = stage;
  ctx.report.stage = stage;
}

function addTiming(ctx, field, started) {
  ctx.report.timings[field] += Math.round(performance.now() - started);
}

function remainingRefsText(ctx) {
  const names =
    ctx.report.refs.length > 0
      ? ctx.report.refs
          .filter((ref) => ref.status === 'pending' || ref.status === 'failed')
          .map((ref) => ref.ref)
      : [...ctx.rawRefs];
  return names.length > 0 ? names.join(', ') : 'none';
}

function withRemaining(ctx, base) {
  return `${base} Remaining refs: ${remainingRefsText(ctx)}.`;
}

function stateHint(ctx) {
  const bases = {
    combine:
      'Resolve the conflicted files manually, then `git add` them and commit; markers remain in place',
    prepare: 'Merged changes remain staged; fix the problem and commit manually',
    commit: 'Merged changes remain staged; fix the problem and commit manually',
    lock: 'Commits already made stay on the branch; fix and re-run',
    'full-test': 'Commits already made stay on the branch; fix and re-run',
    'zero-test-guard': 'Commits already made stay on the branch; fix and re-run',
    merge: 'Check `git status` for the staged or conflicted merge',
  };
  return withRemaining(
    ctx,
    bases[ctx.currentStage] ?? 'Check `git status`, fix the problem, then re-run',
  );
}

function parseStatusOutput(output) {
  const entries = [];
  const tokens = output.split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (token === '') {
      continue;
    }
    const code = token.slice(0, 2);
    const isRename = code.includes('R') || code.includes('C');
    entries.push({
      code,
      path: token.length > 3 ? token.slice(3) : '',
      origPath: isRename ? (tokens[index + 1] ?? '') : null,
    });
    if (isRename) {
      index += 1;
    }
  }
  return entries;
}

// Resolve symlinked parents (e.g. /var vs /private/var on macOS) so paths
// from git status compare equal to paths built from CLI arguments.
function canonicalPath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    const parent = path.dirname(filePath);
    if (parent === filePath) {
      return filePath;
    }
    return path.join(canonicalPath(parent), path.basename(filePath));
  }
}

function isExemptUntracked(ctx, relPath) {
  const candidate = canonicalPath(path.resolve(ctx.root, relPath));
  if (ctx.configFilePath && candidate === canonicalPath(ctx.configFilePath)) {
    return true;
  }
  if (ctx.reportPath && candidate === canonicalPath(ctx.reportPath)) {
    return true;
  }
  if (!ctx.config?.lockPath) {
    return false;
  }
  const lockPath = canonicalPath(ctx.config.lockPath);
  return candidate === lockPath || candidate.startsWith(`${lockPath}${path.sep}`);
}

async function getStatusEntries(ctx, stage, exitCode) {
  const hint = withRemaining(ctx, 'Check the repository state manually, then re-run');
  const result = await gitChecked(
    ctx,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    'git status failed',
    { stage, exitCode, hint },
  );
  return parseStatusOutput(result.stdout);
}

function cleanProblems(ctx, entries) {
  return entries.flatMap((entry) => {
    if (entry.code === '??') {
      return isExemptUntracked(ctx, entry.path) ? [] : [`untracked ${entry.path}`];
    }
    return entry.code.includes('U') || entry.code[1] !== ' '
      ? [`unstaged ${entry.code} ${entry.path}`]
      : [];
  });
}

async function verifyClean(ctx, stage, afterWhat) {
  const problems = cleanProblems(ctx, await getStatusEntries(ctx, stage, 1));
  if (problems.length === 0) {
    return;
  }
  throw new IntegrationError(
    stage,
    1,
    `Working tree is not clean after ${afterWhat}: ${problems.join(', ')}`,
    withRemaining(
      ctx,
      'Add generated output inside the prepare command with `git add` or ignore it, then re-run',
    ),
  );
}

async function isAncestor(ctx, sha, target) {
  const result = await runGit(ctx, ['merge-base', '--is-ancestor', sha, target]);
  checkSignal();
  return result.code === 0;
}

async function recordHeadSha(ctx) {
  const result = await gitCapture(ctx, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  if (result.code !== 0) {
    return '';
  }
  const sha = firstLine(result.text);
  if (sha !== '') {
    ctx.report.headSha = sha;
  }
  return sha;
}

async function getConflictedPaths(ctx) {
  const hint = withRemaining(ctx, 'Check `git status` manually');
  const result = await gitChecked(
    ctx,
    ['diff', '--name-only', '--diff-filter=U', '-z', '--'],
    'git diff failed',
    { hint },
  );
  return result.stdout.split('\0').filter((part) => part !== '');
}

function parseCombineResult(output) {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end < start) {
    return null;
  }
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
}

function conflictHint(ctx, refResolution, listed) {
  const later = ctx.report.refs
    .filter((entry) => entry !== refResolution && entry.status === 'pending')
    .map((entry) => entry.ref);
  const next = later.length > 0 ? ` Then re-run with --refs ${later.join(',')}.` : '';
  return `Resolve the conflict markers in ${listed}, \`git add\` them, run any prepare commands, and \`git commit\` (this also commits refs already staged).${next}`;
}

async function attemptCombine(ctx, refResolution, mergeResult) {
  const conflictedBefore = await getConflictedPaths(ctx);
  if (conflictedBefore.length === 0) {
    throw new IntegrationError(
      'merge',
      1,
      `git merge failed (exit ${mergeResult.code})${resultDetail(mergeResult)}`,
      withRemaining(ctx, 'Check `git status` and resolve the merge failure manually'),
    );
  }
  ctx.report.conflictedFiles = [...conflictedBefore];
  setStage(ctx, 'combine');
  const scriptPath = fileURLToPath(new URL('./combine-insertions.mjs', import.meta.url));
  const started = performance.now();
  const result = await runCommand({
    command: process.execPath,
    args: [scriptPath, '--repo', ctx.root, '--order', ctx.config.order, '--json'],
    cwd: ctx.root,
    forward: true,
  });
  addTiming(ctx, 'combineMs', started);
  checkSignal();
  const remaining = await getConflictedPaths(ctx);
  if (result.code === 0 && remaining.length === 0) {
    const parsed = parseCombineResult(result.stdout);
    refResolution.status = 'combined';
    refResolution.sectionsCombined =
      parsed && typeof parsed.sectionsResolved === 'number' ? parsed.sectionsResolved : 0;
    ctx.report.conflictedFiles = [];
    setStage(ctx, 'merge');
    return;
  }
  ctx.report.conflictedFiles = remaining.length > 0 ? remaining : [...conflictedBefore];
  const listed = ctx.report.conflictedFiles.join(', ');
  throw new IntegrationError(
    'combine',
    3,
    `Combine fallback could not resolve conflicts in: ${listed}`,
    conflictHint(ctx, refResolution, listed),
  );
}

async function mergeRef(ctx, refResolution) {
  setStage(ctx, 'merge');
  const started = performance.now();
  const args =
    ctx.config.mode === 'batch'
      ? ['-c', 'merge.ff=true', 'merge', '--squash', '--no-rerere-autoupdate', refResolution.sha]
      : ['merge', '--no-ff', '--no-commit', '--no-rerere-autoupdate', refResolution.sha];
  const result = await runGit(ctx, args, { forward: true });
  addTiming(ctx, 'mergeMs', started);
  checkSignal();
  if (result.code === 0) {
    refResolution.status = 'merged';
    return;
  }
  await attemptCombine(ctx, refResolution, result);
}

// Prepare and full-test shell commands are the interruptible shell runs.
async function runShell(ctx, command, timing) {
  const started = performance.now();
  const result = await runCommand({
    command,
    args: [],
    shell: true,
    cwd: ctx.root,
    forward: true,
    interruptible: true,
  });
  addTiming(ctx, timing, started);
  // No checkSignal here: callers record the outcome (notably the full-test
  // result) before honouring an interrupt, so evidence survives SIGINT/SIGTERM.
  return result;
}

async function runPrepare(ctx) {
  const commands = ctx.config.prepareCommands ?? [];
  setStage(ctx, 'prepare');
  for (const command of commands) {
    checkSignal();
    const result = await runShell(ctx, command, 'prepareMs');
    checkSignal();
    if (result.code !== 0) {
      throw new IntegrationError(
        'prepare',
        1,
        `Prepare command failed (exit ${result.code}): ${command}${resultDetail(result)}`,
        withRemaining(
          ctx,
          'Fix the prepare command; merged changes remain staged and no commit was made',
        ),
      );
    }
  }
  await verifyClean(ctx, 'prepare', 'prepare');
}

async function runCommit(ctx, message, { perBranch, refs }) {
  setStage(ctx, 'commit');
  const args = ['commit', ...(perBranch ? ['--no-edit'] : []), '-m', message];
  const started = performance.now();
  const result = await runGit(ctx, args, { forward: true, interruptible: true });
  addTiming(ctx, 'commitMs', started);
  if (result.code !== 0) {
    checkSignal();
    const stateText = perBranch
      ? 'The merge remains staged (MERGE_HEAD present); fix the hook problem and run `git commit` manually'
      : 'Merged changes remain staged; fix the hook problem and run `git commit` manually';
    throw new IntegrationError(
      'commit',
      1,
      `git commit failed (exit ${result.code})${resultDetail(result)}`,
      withRemaining(ctx, stateText),
    );
  }
  const commitSha = await recordHeadSha(ctx);
  for (const refResolution of refs) {
    refResolution.commit = commitSha;
  }
  checkSignal();
  await verifyClean(ctx, 'commit', 'commit');
  return commitSha;
}

async function stageBatchRef(ctx, refResolution) {
  const hint = withRemaining(ctx, 'Check `git status`; staged batch changes remain');
  const options = { timing: 'mergeMs', hint };
  const tree = await gitLine(ctx, ['write-tree'], 'git write-tree failed', options);
  const tempCommit = await gitLine(
    ctx,
    ['commit-tree', tree, '-p', 'HEAD', '-p', refResolution.sha, '-m', BATCH_STAGING_MESSAGE],
    'git commit-tree failed',
    options,
  );
  await gitLine(
    ctx,
    ['update-ref', '--no-deref', 'HEAD', tempCommit],
    'git update-ref failed',
    options,
  );
}

async function restoreBatchHead(ctx, batch) {
  if (!batch.active) {
    return;
  }
  const args = batch.branch
    ? ['symbolic-ref', 'HEAD', batch.branch]
    : ['update-ref', '--no-deref', 'HEAD', batch.baseSha];
  const manualCommand = batch.branch
    ? `git symbolic-ref HEAD ${batch.branch}`
    : `git update-ref --no-deref HEAD ${batch.baseSha}`;
  await gitChecked(ctx, args, 'Failed to restore HEAD after batch staging', {
    check: false,
    hint: withRemaining(ctx, `Restore HEAD manually with \`${manualCommand}\``),
  });
  // Only a successful restore clears `active`: on failure the outer safety
  // net (restoreBatchQuietly) must be able to retry instead of believing
  // HEAD was already put back.
  batch.active = false;
}

// Refs that merged but were not committed yet keep their status (without a
// commit sha), so recovery hints do not ask for them to be merged twice.
function markUnmergedRefFailed(refResolution) {
  if (refResolution.status === 'pending') {
    refResolution.status = 'failed';
  }
}

// Returns false when the ref is already an ancestor of HEAD (nothing to do).
async function mergeUnlessAncestor(ctx, refResolution) {
  checkSignal();
  if (await isAncestor(ctx, refResolution.sha, 'HEAD')) {
    refResolution.status = 'already-merged';
    return false;
  }
  checkSignal();
  await mergeRef(ctx, refResolution);
  return true;
}

async function stageBatchRefs(ctx, integrated) {
  for (const refResolution of ctx.report.refs) {
    try {
      if (await mergeUnlessAncestor(ctx, refResolution)) {
        await stageBatchRef(ctx, refResolution);
        integrated.push(refResolution);
      }
    } catch (error) {
      markUnmergedRefFailed(refResolution);
      throw error;
    }
  }
}

// HEAD restore must happen even when staging failed; the original staging
// error (if any) wins over a restore error, preserving the first failure.
async function finishBatchStaging(ctx, batch, pendingError) {
  let restoreError = null;
  try {
    await restoreBatchHead(ctx, batch);
  } catch (error) {
    restoreError = error;
  }
  if (pendingError && restoreError) {
    // Never swallow a restore failure behind a staging error: HEAD may be
    // left detached at a temp commit, and the operator (plus the outer
    // retry in executeIntegration) needs to know and how to fix it.
    const manualCommand = batch.branch
      ? `git symbolic-ref HEAD ${batch.branch}`
      : `git update-ref --no-deref HEAD ${batch.baseSha}`;
    process.stderr.write(
      `Warning: failed to restore HEAD after batch staging: ${errorMessage(restoreError)}\n`,
    );
    if (pendingError instanceof Error) {
      pendingError.message = `${pendingError.message}\nAlso failed to restore HEAD: ${errorMessage(restoreError)}; restore manually with \`${manualCommand}\``;
    }
    if (pendingError instanceof IntegrationError) {
      pendingError.recoveryHint = `${pendingError.recoveryHint} Also restore HEAD manually with \`${manualCommand}\`.`;
    }
  }
  if (pendingError) {
    throw pendingError;
  }
  if (restoreError) {
    throw restoreError;
  }
  checkSignal();
}

async function runBatch(ctx) {
  setStage(ctx, 'merge');
  const branchResult = await runGit(ctx, ['symbolic-ref', '-q', 'HEAD']);
  checkSignal();
  const branch = branchResult.code === 0 ? firstLine(branchResult.stdout) || null : null;
  if (!branch) {
    // Preflight already refused a detached HEAD; never guess "detached" here
    // and strand the user by restoring via update-ref to the base sha.
    throw new IntegrationError(
      'preflight',
      2,
      'HEAD is not on a branch; refusing to stage batch merges',
      withRemaining(
        ctx,
        'Check out a branch first (for example `git switch <branch>`); no changes were made',
      ),
    );
  }
  const batch = { branch, baseSha: ctx.report.baseSha, active: true };
  ctx.batchState = batch;
  const integrated = [];
  let pendingError = null;

  try {
    await stageBatchRefs(ctx, integrated);
  } catch (error) {
    pendingError = error;
  }
  await finishBatchStaging(ctx, batch, pendingError);

  const diffResult = await runGit(ctx, ['diff', '--cached', '--quiet']);
  checkSignal();
  if (diffResult.code === 0) {
    process.stderr.write('Nothing staged after batch merge; skipping prepare and commit.\n');
    return;
  }
  if (diffResult.code !== 1) {
    throw new IntegrationError(
      'merge',
      1,
      `git diff --cached --quiet failed (exit ${diffResult.code})${resultDetail(diffResult)}`,
      withRemaining(ctx, 'Check `git status` manually'),
    );
  }

  await runPrepare(ctx);
  const message = ctx.kernel.buildBatchCommitMessage(integrated, ctx.config.commitMessagePrefix);
  await runCommit(ctx, message, { perBranch: false, refs: integrated });
}

async function runPerBranch(ctx) {
  for (const refResolution of ctx.report.refs) {
    try {
      if (!(await mergeUnlessAncestor(ctx, refResolution))) {
        continue;
      }
      await runPrepare(ctx);
      const message = ctx.kernel.buildPerBranchCommitMessage(
        refResolution.ref,
        refResolution.sha,
        ctx.config.commitMessagePrefix,
      );
      await runCommit(ctx, message, { perBranch: true, refs: [refResolution] });
    } catch (error) {
      markUnmergedRefFailed(refResolution);
      throw error;
    }
  }
}

function readLockOwner(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isOwnerStale(owner) {
  if (!owner || typeof owner.pid !== 'number' || !Number.isInteger(owner.pid)) {
    return false;
  }
  if (owner.pid <= 0 || owner.hostname !== hostname()) {
    return false;
  }
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return Boolean(error) && error.code === 'ESRCH';
  }
}

function lockError(ctx, message, hintBase, exitCode = 1) {
  return new IntegrationError(
    'lock',
    exitCode,
    message,
    `${hintBase}. Remaining refs: ${remainingRefsText(ctx)}.`,
  );
}

function removeQuietly(targetPath) {
  try {
    rmSync(targetPath, { recursive: true, force: true });
  } catch {
    // Best effort: the path may already be gone.
  }
}

// The recovery guard: only the exact owner first seen as stale, still stale,
// may have its lock directory removed.
function isSameStaleOwner(current, staleOwner) {
  return (
    Boolean(current) &&
    current.token === staleOwner.token &&
    current.pid === staleOwner.pid &&
    isOwnerStale(current)
  );
}

function statMtimeMs(targetPath) {
  try {
    return statSync(targetPath).mtimeMs;
  } catch {
    return null;
  }
}

function hasValidOwnerShape(owner) {
  return (
    Boolean(owner) &&
    typeof owner.token === 'string' &&
    owner.token !== '' &&
    Number.isInteger(owner.pid) &&
    owner.pid > 0 &&
    typeof owner.hostname === 'string' &&
    owner.hostname !== ''
  );
}

// Age base for an ownerless lock: the newest of the lock dir and a corrupt
// owner.json mtime, so a lock still being written is never stolen early.
function ownerlessLockBaseMs(lockPath) {
  const dirMtime = statMtimeMs(lockPath);
  if (dirMtime === null) {
    return null;
  }
  const ownerMtime = statMtimeMs(path.join(lockPath, 'owner.json'));
  return ownerMtime === null ? dirMtime : Math.max(dirMtime, ownerMtime);
}

// True when the lock holds no usable owner record (missing/corrupt/invalid
// owner.json, or the lock path is a plain file) and that state is older than
// the grace period. A live holder always installs a valid owner.json within
// milliseconds of mkdir, so expiry here means the lock was abandoned.
function isRecoverableOwnerlessLock(lockPath) {
  let stats;
  try {
    stats = statSync(lockPath);
  } catch {
    return false;
  }
  if (!stats.isDirectory()) {
    return Date.now() - stats.mtimeMs > LOCK_RECOVERY_GRACE_MS;
  }
  if (hasValidOwnerShape(readLockOwner(lockPath))) {
    return false;
  }
  const base = ownerlessLockBaseMs(lockPath);
  return base !== null && Date.now() - base > LOCK_RECOVERY_GRACE_MS;
}

// Take the `.recover` mutex, stealing it when an orphaned mutex (SIGKILL
// inside the critical section) is older than the grace period. Stealing is
// safe here because removal of the lock itself is re-verified under the mutex.
function tryTakeRecoverMutex(ctx, recoverPath) {
  try {
    mkdirSync(recoverPath);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw lockError(
        ctx,
        `Failed to take lock recovery directory ${recoverPath}: ${errorMessage(error)}`,
        `Check the lock path ${ctx.config.lockPath} and its parent directory, then re-run`,
      );
    }
  }
  const orphanMtime = statMtimeMs(recoverPath);
  if (orphanMtime === null || Date.now() - orphanMtime <= LOCK_RECOVERY_GRACE_MS) {
    return false;
  }
  removeQuietly(recoverPath);
  try {
    mkdirSync(recoverPath);
    return true;
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      return false;
    }
    throw lockError(
      ctx,
      `Failed to take lock recovery directory ${recoverPath}: ${errorMessage(error)}`,
      `Check the lock path ${ctx.config.lockPath} and its parent directory, then re-run`,
    );
  }
}

// `staleOwner === null` recovers an ownerless/corrupt lock or a lock-as-file
// past the grace period; otherwise only the exact stale owner is removed.
function tryRecoverStaleLock(ctx, staleOwner) {
  const lockPath = ctx.config.lockPath;
  const recoverPath = `${lockPath}.recover`;
  if (!tryTakeRecoverMutex(ctx, recoverPath)) {
    return false;
  }
  try {
    if (staleOwner) {
      if (!isSameStaleOwner(readLockOwner(lockPath), staleOwner)) {
        return false;
      }
    } else if (!isRecoverableOwnerlessLock(lockPath)) {
      return false;
    }
    rmSync(lockPath, { recursive: true, force: true });
    return true;
  } finally {
    removeQuietly(recoverPath);
  }
}

function writeLockOwner(ctx) {
  const lockPath = ctx.config.lockPath;
  ctx.lockToken = randomUUID();
  ctx.lockHeld = true;
  try {
    // Tmp + rename inside the lock dir: contenders never observe a torn
    // owner.json, and a crash mid-write leaves at most an ownerless lock
    // (recoverable after the grace period) instead of a corrupt record.
    const tmpOwnerPath = path.join(lockPath, `owner.json.tmp-${process.pid}`);
    writeFileSync(
      tmpOwnerPath,
      `${JSON.stringify(
        {
          pid: process.pid,
          hostname: hostname(),
          startedAt: new Date().toISOString(),
          repo: ctx.root,
          token: ctx.lockToken,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    renameSync(tmpOwnerPath, path.join(lockPath, 'owner.json'));
  } catch (error) {
    removeQuietly(lockPath);
    ctx.lockHeld = false;
    ctx.lockToken = null;
    throw lockError(
      ctx,
      `Failed to write lock owner file in ${lockPath}: ${errorMessage(error)}`,
      `Check the lock path ${lockPath}, then re-run`,
    );
  }
}

function tryTakeLock(ctx) {
  const lockPath = ctx.config.lockPath;
  try {
    mkdirSync(lockPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw lockError(
        ctx,
        `Failed to acquire lock at ${lockPath}: ${errorMessage(error)}`,
        `Check the lock path ${lockPath} and its parent directory, then re-run`,
      );
    }
    return false;
  }
  writeLockOwner(ctx);
  return true;
}

function maybeRecoverStale(ctx, state) {
  if (ctx.config.lockTimeoutMs === 0 && state.recoveryDone) {
    return false;
  }
  const owner = readLockOwner(ctx.config.lockPath);
  let removed = false;
  if (isOwnerStale(owner)) {
    removed = tryRecoverStaleLock(ctx, owner);
  } else if (isRecoverableOwnerlessLock(ctx.config.lockPath)) {
    removed = tryRecoverStaleLock(ctx, null);
  }
  if (removed) {
    state.recoveryDone = true;
  }
  return removed;
}

async function waitForLock(ctx, deadline) {
  const lockPath = ctx.config.lockPath;
  try {
    mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (error) {
    throw lockError(
      ctx,
      `Failed to create lock parent directory for ${lockPath}: ${errorMessage(error)}`,
      `Check the lock path ${lockPath} and its parent directory, then re-run`,
    );
  }
  const state = { recoveryDone: false };
  while (true) {
    checkSignal();
    if (tryTakeLock(ctx)) {
      return;
    }
    if (maybeRecoverStale(ctx, state)) {
      continue;
    }
    if (performance.now() >= deadline) {
      return;
    }
    await sleep(Math.min(200, Math.max(0, deadline - performance.now())));
    checkSignal();
  }
}

async function acquireLock(ctx) {
  const started = performance.now();
  try {
    await waitForLock(ctx, started + ctx.config.lockTimeoutMs);
    if (ctx.lockHeld) {
      return;
    }
    throw lockError(
      ctx,
      `Timed out acquiring lock at ${ctx.config.lockPath} after ${ctx.config.lockTimeoutMs}ms`,
      `Lock at ${ctx.config.lockPath} is still held (or its owner record is missing, corrupt, or from another host, or the recovery mutex ${ctx.config.lockPath}.recover is held); wait for it to be released or investigate ${ctx.config.lockPath} and ${ctx.config.lockPath}.recover, then re-run`,
      4,
    );
  } finally {
    ctx.report.timings.lockWaitMs += Math.round(performance.now() - started);
  }
}

function releaseLock(ctx) {
  if (!ctx.lockHeld || !ctx.lockToken) {
    return;
  }
  try {
    const owner = readLockOwner(ctx.config.lockPath);
    if (owner && owner.token === ctx.lockToken) {
      rmSync(ctx.config.lockPath, { recursive: true, force: true });
    }
  } catch (error) {
    process.stderr.write(
      `Warning: failed to release lock at ${ctx.config.lockPath}: ${errorMessage(error)}\n`,
    );
  } finally {
    ctx.lockHeld = false;
    ctx.lockToken = null;
  }
}

function requireTestOutcome(ctx, result, parsed) {
  if (result.code !== 0) {
    throw new IntegrationError(
      'full-test',
      1,
      `Full test command failed (exit ${result.code}): ${ctx.config.fullTestCommand}${resultDetail(result)}`,
      withRemaining(ctx, 'Fix the failing tests; commits already made stay on the branch'),
    );
  }
  if (!parsed.detected || parsed.count < ctx.config.minTestCount) {
    setStage(ctx, 'zero-test-guard');
    const unit = parsed.evidence === 'file-count' ? 'file(s)' : 'test(s)';
    const reason = parsed.detected
      ? `Only ${parsed.count} ${unit} counted (evidence: ${parsed.evidence ?? 'test-count'}), below the minimum ${ctx.config.minTestCount}`
      : 'Could not detect any executed tests in the full test output';
    throw new IntegrationError(
      'zero-test-guard',
      1,
      `Zero-test guard triggered: ${reason}`,
      withRemaining(
        ctx,
        'Make sure the test command actually runs tests; commits already made stay on the branch',
      ),
    );
  }
}

async function runFullTest(ctx) {
  if (!ctx.config.fullTestCommand) {
    process.stderr.write('No full test command configured; skipping full tests.\n');
    ctx.report.tests = null;
    return;
  }
  setStage(ctx, 'lock');
  await acquireLock(ctx);
  let result = null;
  let shellError = null;
  try {
    setStage(ctx, 'full-test');
    try {
      result = await runShell(ctx, ctx.config.fullTestCommand, 'fullTestMs');
    } catch (error) {
      shellError = error;
    }
  } finally {
    // The lock serializes test *execution* only. Output is fully captured by
    // now, so parsing (custom patterns included) happens after release and
    // can never wedge other integrators waiting on the lock.
    releaseLock(ctx);
  }
  if (shellError) {
    throw shellError;
  }
  const parsed = ctx.kernel.parseExecutedTestCount(result.output, ctx.config.testCountPatterns);
  ctx.report.tests = {
    detected: parsed.detected,
    count: parsed.count,
    matchedPattern: parsed.matchedPattern,
    evidence: parsed.evidence,
    command: ctx.config.fullTestCommand,
    exitCode: result.code,
    minTestCount: ctx.config.minTestCount,
  };
  checkSignal();
  requireTestOutcome(ctx, result, parsed);
}

function configFileError(
  message,
  hint = 'Fix the config file; no changes were made. Remaining refs: none.',
) {
  return new IntegrationError('config', 2, message, hint);
}

function findConfigPath(ctx, options) {
  if (options.config !== null) {
    ctx.configFilePath = path.resolve(options.config);
    if (!existsSync(ctx.configFilePath)) {
      throw configFileError(
        `Config file not found: ${ctx.configFilePath}`,
        'Pass an existing --config path or create the file; no changes were made. Remaining refs: none.',
      );
    }
    return;
  }
  const autoPath = path.join(ctx.root, '.intentmeans', 'integrate.json');
  if (existsSync(autoPath)) {
    ctx.configFilePath = autoPath;
  }
}

function readFileConfig(ctx) {
  if (!ctx.configFilePath) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(ctx.configFilePath, 'utf8'));
  } catch (error) {
    throw configFileError(
      `Could not read config file ${ctx.configFilePath}: ${errorMessage(error)}`,
    );
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed;
  }
  const errors = ctx.kernel.validateIntegrationConfig(parsed);
  const detail = errors.length > 0 ? errors.join('; ') : 'Config file must contain a JSON object';
  throw configFileError(`Invalid integration config: ${detail}`);
}

function mergeConfigOptions(fileConfig, options) {
  const merged = { ...fileConfig };
  for (const { key } of VALUE_OPTIONS.values()) {
    if (key === 'repo' || key === 'config') {
      continue;
    }
    const value = options[key];
    if (value === undefined || value === null) {
      continue;
    }
    merged[key] = Array.isArray(value) ? [...value] : value;
  }
  return merged;
}

function loadConfig(ctx, options) {
  setStage(ctx, 'config');
  findConfigPath(ctx, options);
  const fileConfig = readFileConfig(ctx);
  if (options.reportPath === undefined && typeof fileConfig.reportPath === 'string') {
    ctx.reportPath = path.resolve(ctx.root, fileConfig.reportPath);
    ctx.explicitReport = true;
  }

  const merged = mergeConfigOptions(fileConfig, options);

  ctx.rawRefs = Array.isArray(merged.refs)
    ? merged.refs.filter((value) => typeof value === 'string').map((value) => value.trim())
    : [];
  // The kernel requires mode, but the CLI default is batch.
  if (merged.mode === undefined) {
    merged.mode = 'batch';
  }
  ctx.report.mode = merged.mode === 'per-branch' ? 'per-branch' : 'batch';
  const errors = ctx.kernel.validateIntegrationConfig(merged);
  if (errors.length > 0) {
    throw new IntegrationError(
      'config',
      2,
      `Invalid integration config: ${errors.join('; ')}`,
      withRemaining(ctx, 'Fix the configuration; no changes were made'),
    );
  }

  const defaultLockPath = path.join(ctx.gitCommonDir, LOCK_FILE_NAME);
  const defaultReportPath = path.join(ctx.gitDir, REPORT_FILE_NAME);
  ctx.config = {
    refs: merged.refs.map((value) => value.trim()),
    mode: merged.mode ?? 'batch',
    prepareCommands: Array.isArray(merged.prepareCommands) ? [...merged.prepareCommands] : [],
    fullTestCommand: merged.fullTestCommand,
    lockPath: path.resolve(ctx.root, merged.lockPath ?? defaultLockPath),
    lockTimeoutMs: merged.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    minTestCount: merged.minTestCount ?? DEFAULT_MIN_TEST_COUNT,
    order: merged.order ?? 'auto',
    commitMessagePrefix: merged.commitMessagePrefix,
    reportPath: path.resolve(ctx.root, merged.reportPath ?? defaultReportPath),
    testCountPatterns: merged.testCountPatterns,
  };
  ctx.report.mode = ctx.config.mode;
  ctx.reportPath = ctx.config.reportPath;
  ctx.explicitReport = options.reportPath !== undefined || Object.hasOwn(fileConfig, 'reportPath');
}

function preflightError(ctx, message, hint) {
  return new IntegrationError('preflight', 2, message, withRemaining(ctx, hint));
}

async function checkWorkTreeAndHead(ctx) {
  const inside = await gitCapture(ctx, ['rev-parse', '--is-inside-work-tree']);
  checkSignal();
  if (inside.code !== 0 || inside.text !== 'true') {
    throw preflightError(
      ctx,
      `Not inside a git work tree: ${ctx.root}`,
      'Run inside a git work tree; no changes were made',
    );
  }
  const head = await gitCapture(ctx, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  checkSignal();
  if (head.code !== 0) {
    throw preflightError(
      ctx,
      'HEAD does not exist (no commits yet)',
      'Create an initial commit first; no changes were made',
    );
  }
  const baseSha = firstLine(head.text);
  ctx.report.baseSha = baseSha;
  ctx.report.headSha = baseSha;
  const branchResult = await gitCapture(ctx, ['symbolic-ref', '-q', 'HEAD']);
  checkSignal();
  if (branchResult.code !== 0 || branchResult.text === '') {
    throw preflightError(
      ctx,
      'HEAD is detached; refusing to integrate onto a detached HEAD because the resulting commit would not be reachable from any branch',
      'Check out a branch first (for example `git switch <branch>`); no changes were made',
    );
  }
  ctx.branch = branchResult.text;
  ctx.report.branch = branchResult.text;
  return baseSha;
}

function checkNoOperationInProgress(ctx) {
  const inProgress = OPERATION_MARKERS.filter((name) => existsSync(path.join(ctx.gitDir, name)));
  if (inProgress.length > 0) {
    throw preflightError(
      ctx,
      `A git operation is already in progress (${inProgress.join(', ')})`,
      'Finish or abort the existing operation manually; this tool made no changes',
    );
  }
}

async function requireCleanWorkingTree(ctx) {
  const entries = await getStatusEntries(ctx, 'preflight', 2);
  const dirty = entries.filter(
    (entry) => !(entry.code === '??' && isExemptUntracked(ctx, entry.path)),
  );
  if (dirty.length === 0) {
    return;
  }
  const listed = dirty.map((entry) => `${entry.code} ${entry.path}`).join(', ');
  throw preflightError(
    ctx,
    `Working tree is not clean: ${listed}`,
    'Commit, remove, or ignore the listed changes, then re-run; no refs were merged',
  );
}

async function resolveRefs(ctx, baseSha) {
  const resolutions = [];
  const failures = [];
  for (const ref of ctx.config.refs) {
    const result = await runGit(ctx, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${ref}^{commit}`,
    ]);
    checkSignal();
    const resolved = result.code === 0;
    const sha = resolved ? firstLine(result.stdout) : '';
    resolutions.push({ ref, sha, status: resolved ? 'pending' : 'failed' });
    if (!resolved) {
      failures.push(ref);
    }
  }
  ctx.report.refs = resolutions;
  for (const refResolution of resolutions) {
    if (refResolution.sha !== '' && (await isAncestor(ctx, refResolution.sha, baseSha))) {
      refResolution.status = 'already-merged';
    }
  }
  return failures;
}

async function runPreflight(ctx) {
  setStage(ctx, 'preflight');
  const baseSha = await checkWorkTreeAndHead(ctx);
  checkNoOperationInProgress(ctx);
  await requireCleanWorkingTree(ctx);

  const failures = await resolveRefs(ctx, baseSha);
  if (failures.length > 0) {
    throw preflightError(
      ctx,
      `Could not resolve ref(s): ${failures.join(', ')}`,
      'Check the ref names; all refs are resolved before any change',
    );
  }
}

function recordFailure(ctx, error) {
  ctx.report.status = 'failed';
  if (error instanceof SignalInterrupt) {
    ctx.report.stage = ctx.currentStage;
    ctx.report.error = error.message;
    ctx.report.recoveryHint = stateHint(ctx);
    return error.exitCode;
  }
  if (error instanceof IntegrationError) {
    setStage(ctx, error.stage);
    ctx.report.error = error.message;
    ctx.report.recoveryHint = error.recoveryHint;
    return error.exitCode;
  }
  ctx.report.error = errorMessage(error);
  ctx.report.recoveryHint = stateHint(ctx);
  return 1;
}

async function restoreBatchQuietly(ctx) {
  if (!ctx.batchState?.active) {
    return;
  }
  try {
    await restoreBatchHead(ctx, ctx.batchState);
  } catch (error) {
    process.stderr.write(
      `Warning: failed to restore HEAD after batch staging: ${errorMessage(error)}\n`,
    );
  }
}

async function executeIntegration(ctx, options) {
  let exitCode = 0;
  try {
    loadConfig(ctx, options);
    await runPreflight(ctx);
    if (options.dryRun) {
      checkSignal();
      ctx.report.status = 'dry-run';
      setStage(ctx, 'done');
      ctx.report.exitCode = 0;
      return 0;
    }
    if (ctx.config.mode === 'per-branch') {
      await runPerBranch(ctx);
    } else {
      await runBatch(ctx);
    }
    await runFullTest(ctx);
    checkSignal();
    ctx.report.status = 'success';
    setStage(ctx, 'done');
    exitCode = 0;
  } catch (error) {
    exitCode = recordFailure(ctx, error);
  } finally {
    await restoreBatchQuietly(ctx);
    try {
      releaseLock(ctx);
    } catch {
      // releaseLock warns on its own failures.
    }
  }
  ctx.report.exitCode = exitCode;
  return exitCode;
}

function tryWriteReport(ctx) {
  try {
    mkdirSync(path.dirname(ctx.reportPath), { recursive: true });
    writeFileSync(ctx.reportPath, `${JSON.stringify(ctx.report, null, 2)}\n`, 'utf8');
    return null;
  } catch (error) {
    return error;
  }
}

function createContext(options, kernel, startedAt) {
  // Path/config/lock fields start absent and are filled in as the run proceeds.
  return {
    repoPath: options.repo,
    cwd: process.cwd(),
    explicitReport: options.reportPath !== undefined,
    dryRun: options.dryRun,
    rawRefs: [],
    currentStage: 'config',
    lockHeld: false,
    kernel,
    report: {
      status: 'success',
      exitCode: 0,
      stage: 'config',
      mode: 'batch',
      repo: options.repo,
      branch: null,
      baseSha: null,
      headSha: null,
      refs: [],
      timings: {
        mergeMs: 0,
        combineMs: 0,
        prepareMs: 0,
        commitMs: 0,
        lockWaitMs: 0,
        fullTestMs: 0,
        totalMs: 0,
      },
      tests: null,
      conflictedFiles: [],
      error: null,
      recoveryHint: null,
      startedAt,
      finishedAt: startedAt,
    },
  };
}

function missingKernelExport(kernel) {
  const required = [
    'validateIntegrationConfig',
    'parseExecutedTestCount',
    'buildBatchCommitMessage',
    'buildPerBranchCommitMessage',
    'summarizeIntegrationReport',
  ];
  return required.find((name) => typeof kernel[name] !== 'function') ?? null;
}

async function captureGitLine(ctx, args, message) {
  const result = await gitCapture(ctx, args);
  checkSignal();
  if (result.code !== 0 || result.text === '') {
    console.error(`${message}${resultDetail(result)}`);
    return null;
  }
  return firstLine(result.text);
}

// Normalise the repo and resolve its git dirs; false means exit 2 (reported).
async function resolveRepo(ctx, options) {
  const topLine = await captureGitLine(
    ctx,
    ['rev-parse', '--show-toplevel'],
    `Not inside a git work tree: ${options.repo}`,
  );
  if (topLine === null) {
    return false;
  }
  const root = path.resolve(topLine);
  ctx.root = root;
  ctx.repoPath = root;
  ctx.cwd = root;
  ctx.report.repo = root;
  const gitDirLine = await captureGitLine(
    ctx,
    ['rev-parse', '--path-format=absolute', '--git-dir'],
    'Could not resolve git dir',
  );
  if (gitDirLine === null) {
    return false;
  }
  ctx.gitDir = path.resolve(root, gitDirLine);
  const commonDirLine = await captureGitLine(
    ctx,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    'Could not resolve git common dir',
  );
  if (commonDirLine === null) {
    return false;
  }
  ctx.gitCommonDir = path.resolve(root, commonDirLine);
  return true;
}

function finishReportWrite(ctx, exitCode) {
  if (ctx.dryRun && !ctx.explicitReport) {
    return exitCode;
  }
  const writeError = tryWriteReport(ctx);
  if (!writeError) {
    return exitCode;
  }
  const detail = errorMessage(writeError);
  process.stderr.write(`Warning: failed to write report file ${ctx.reportPath}: ${detail}\n`);
  if (exitCode !== 0) {
    return exitCode;
  }
  ctx.report.status = 'failed';
  ctx.report.exitCode = 1;
  ctx.report.error = `Failed to write report file ${ctx.reportPath}: ${detail}`;
  ctx.report.recoveryHint =
    'Check the report path and its parent directory permissions, then re-run if needed.';
  return 1;
}

function printReport(ctx, kernel, options) {
  if (options.json) {
    console.log(JSON.stringify(ctx.report, null, 2));
    return;
  }
  try {
    console.log(kernel.summarizeIntegrationReport(ctx.report));
  } catch {
    console.log(JSON.stringify(ctx.report, null, 2));
  }
}

async function main(rawArgv) {
  const startedPerf = performance.now();
  const startedAt = new Date().toISOString();
  installSignalHandlers();
  try {
    let options;
    try {
      options = parseArgs(rawArgv);
    } catch (error) {
      console.error(errorMessage(error));
      console.error(USAGE);
      return 2;
    }
    if (options.help) {
      console.log(USAGE);
      return 0;
    }
    let kernel;
    try {
      kernel = await loadKernel();
    } catch (error) {
      console.error(`Could not load @intentmeans/kernel: ${errorMessage(error)}`);
      return 2;
    }
    const missing = missingKernelExport(kernel);
    if (missing !== null) {
      console.error(`Loaded kernel does not export ${missing}`);
      return 2;
    }
    const { HUSKY: husky, HUSKY_SKIP_HOOKS: huskySkipHooks = '' } = childEnv;
    if (husky === '0' || huskySkipHooks !== '') {
      console.error(
        'Refusing to run with HUSKY=0 or a non-empty HUSKY_SKIP_HOOKS in the environment; it would silently bypass hooks.',
      );
      return 2;
    }
    const ctx = createContext(options, kernel, startedAt);
    try {
      if (!(await resolveRepo(ctx, options))) {
        return 2;
      }
    } catch (error) {
      if (!(error instanceof SignalInterrupt)) {
        throw error;
      }
      console.error(error.message);
      return error.exitCode;
    }
    ctx.reportPath =
      options.reportPath !== undefined
        ? path.resolve(ctx.root, options.reportPath)
        : path.join(ctx.gitDir, REPORT_FILE_NAME);
    let exitCode = await executeIntegration(ctx, options);
    ctx.report.timings.totalMs = Math.round(performance.now() - startedPerf);
    ctx.report.finishedAt = new Date().toISOString();
    ctx.report.exitCode = exitCode;
    exitCode = finishReportWrite(ctx, exitCode);
    printReport(ctx, kernel, options);
    return exitCode;
  } finally {
    removeSignalHandlers();
  }
}

process.exitCode = await main(process.argv.slice(2));
