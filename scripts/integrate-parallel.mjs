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
  readdirSync,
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
import { Script } from 'node:vm';

const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
// Wall-clock limit for one custom test-count pattern, executed in a vm
// context below. A pattern that passes the static backtracking checks can
// still run for arbitrarily long on up to 16 MB of output, so execution is
// cut off; 1000 ms leaves headroom for a loaded machine to finish honest
// patterns over large output.
const CUSTOM_PATTERN_TIMEOUT_MS = 1000;
// The fail-fast semantic error joins warning summaries into one message;
// cap how many are joined so a runaway drift report cannot flood it. All
// warnings are still written to stderr and the report.
const MAX_SEMANTIC_ERROR_SUMMARIES = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 1800000;
const DEFAULT_MIN_TEST_COUNT = 1;
// An ownerless/corrupt lock (crash between mkdir and owner.json) or an
// orphaned `.recover` mutex becomes recoverable once it is older than this
// grace period; a live holder writes owner.json within milliseconds of
// mkdir, so the grace only ever expires for abandoned locks.
const LOCK_RECOVERY_GRACE_MS = 5000;
const LOCK_FILE_NAME = 'intentmeans-integrate.lock';
const WORKTREE_LOCK_FILE_NAME = 'intent-means-integrate.lock';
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

// Precompiled once: RegExp construction, the match loop, token extraction and
// JSON.stringify of the tokens all run inside the vm context, so only a JSON
// string crosses back to the host.
const CUSTOM_PATTERN_SCRIPT = new Script(`
  const regex = new RegExp(source, flags);
  const tokens = [];
  for (const match of text.matchAll(regex)) {
    const named = match.groups?.count;
    const token =
      named !== undefined ? named : match.slice(1).find((group) => group !== undefined);
    tokens.push(token ?? '');
  }
  JSON.stringify(tokens);
`);

function matchCustomPattern(source, flags, text) {
  const sandbox = Object.create(null);
  sandbox.source = source;
  sandbox.flags = flags;
  sandbox.text = text;
  try {
    const json = CUSTOM_PATTERN_SCRIPT.runInNewContext(sandbox, {
      timeout: CUSTOM_PATTERN_TIMEOUT_MS,
    });
    return JSON.parse(json);
  } catch (error) {
    if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      return 'timeout';
    }
    throw error;
  }
}

const USAGE = `Usage:
  node scripts/integrate-parallel.mjs [--repo path] [--config path] --refs a,b,c [--mode batch|per-branch] [options]

Options:
  --repo <path>           Repository to operate on (default: current directory).
  --config <path>         Integration config JSON (default: <repo>/.intentmeans/integrate.json if present).
  --manifest <path>       Repo manifest JSON (default: <repo>/intentmeans.json if present).
  --strict-co-change      Fail when a manifest co-change pair is touched on only one side.
  --fail-on-semantic-mismatch
                          Fail fast (before prepare/commit/tests) when semantic
                          mismatch warnings are found.
  --no-semantic-check     Skip the semantic mismatch check.
  --refs <a,b,c>          Comma-separated refs to integrate.
  --mode <mode>          batch or per-branch (default: batch).
  --prepare <cmd>         Prepare command to run before committing (repeatable).
  --parallel-prepare      Run prepare commands concurrently (default: serial).
  --test-cmd <cmd>        Full test command to run after committing.
  --lock-path <path>      Lock directory path for the full test phase.
  --lock-timeout-ms <ms>  How long to wait for the lock (default: 1800000).
  --min-tests <n>         Minimum executed tests required (default: 1).
  --evidence-tier <tier>  Evidence tier of the full test command: unit, integration, or e2e.
  --entrypoint <path>     Live entrypoint file or directory for the reachability
                          check (repeatable; replaces manifest entrypoints).
  --reachability <mode>   Reachability check mode: warn or block (default: warn).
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
// A set, not a single child: parallel prepare spawns several interruptible
// children at once and a signal must reach all of them.
const activeChildren = new Set();
let activeKillTimer = null;
let interruptedSignal = null;

function killChild(child, signal) {
  if (typeof child.pid !== 'number') {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // No process group with that id: the leader may not have called setsid
    // yet, or it may already have exited while its group is gone. Signal
    // the child directly instead of silently dropping the interrupt.
    try {
      process.kill(child.pid, signal);
    } catch {
      // The process may already have exited.
    }
  }
}

function killActiveChild(signal) {
  for (const child of [...activeChildren]) {
    killChild(child, signal);
  }
}

function armActiveKillTimer() {
  if (activeChildren.size > 0 && !activeKillTimer) {
    activeKillTimer = setTimeout(() => {
      activeKillTimer = null;
      killActiveChild('SIGKILL');
    }, 10000);
  }
}

function handleSignal(signal) {
  if (!interruptedSignal) {
    interruptedSignal = signal;
  }
  killActiveChild(signal);
  armActiveKillTimer();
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

// repo-manifest.ts is import-free at runtime, so its source can be loaded
// directly when a stale dist predates the manifest exports.
async function loadManifestModule() {
  try {
    const manifestModule = await import(
      new URL('../packages/kernel/src/repo-manifest.ts', import.meta.url).href
    );
    if (
      typeof manifestModule.loadRepoManifestFromJson === 'function' &&
      typeof manifestModule.computeCoChangeWarnings === 'function'
    ) {
      return manifestModule;
    }
  } catch {
    // Manifest support is unavailable; readManifest reports that cleanly.
  }
  return null;
}

async function loadEvidenceReachabilityModule() {
  try {
    const evidenceModule = await import(
      new URL('../packages/kernel/src/evidence-reachability.ts', import.meta.url).href
    );
    if (
      typeof evidenceModule.analyzeReachability === 'function' &&
      typeof evidenceModule.summarizeEvidenceTiers === 'function'
    ) {
      return evidenceModule;
    }
  } catch {
    // Evidence/reachability support is unavailable; the checks report that cleanly.
  }
  return null;
}

async function loadSemanticModule() {
  try {
    const semanticModule = await import(
      new URL('../packages/kernel/src/semantic-mismatch.ts', import.meta.url).href
    );
    if (
      typeof semanticModule.detectCrossLaneVocabularyDrift === 'function' &&
      typeof semanticModule.evaluateSemanticContracts === 'function' &&
      typeof semanticModule.extractVocabularies === 'function'
    ) {
      return semanticModule;
    }
  } catch {
    // Semantic support is unavailable; the semantic check reports that cleanly.
  }
  return null;
}

async function loadKernel() {
  let kernel = null;
  try {
    const distKernel = await import('@intentmeans/kernel');
    // A stale dist has a 2-parameter parseExecutedTestCount and would
    // silently ignore the vm matcher argument; only the 3-parameter
    // signature actually enforces the custom-pattern timeout.
    if (
      typeof distKernel.validateIntegrationConfig === 'function' &&
      distKernel.parseExecutedTestCount?.length >= 3
    ) {
      kernel = distKernel;
    }
  } catch {
    // Not built yet: Node can load the import-free source directly.
  }
  if (!kernel) {
    kernel = await import(
      new URL('../packages/kernel/src/parallel-integrate.ts', import.meta.url).href
    );
  }
  // Overlay the fresh source modules when they are loadable so a stale dist
  // cannot hide manifest (semantic_contracts) or semantic-check support.
  const manifestModule = await loadManifestModule();
  if (manifestModule) {
    kernel = { ...kernel, ...manifestModule };
  }
  const semanticModule = await loadSemanticModule();
  if (semanticModule) {
    kernel = { ...kernel, ...semanticModule };
  }
  const evidenceModule = await loadEvidenceReachabilityModule();
  if (evidenceModule) {
    kernel = { ...kernel, ...evidenceModule };
  }
  return kernel;
}

function parseNumberOption(flag, value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new UsageError(`Invalid numeric value for ${flag}: ${value}`);
  }
  return number;
}

function parseEvidenceTierOption(flag, value) {
  if (value !== 'unit' && value !== 'integration' && value !== 'e2e') {
    throw new UsageError(
      `Invalid value for ${flag}: ${value} (expected unit, integration, or e2e)`,
    );
  }
  return value;
}

function parseReachabilityOption(flag, value) {
  if (value !== 'warn' && value !== 'block') {
    throw new UsageError(`Invalid value for ${flag}: ${value} (expected warn or block)`);
  }
  return value;
}

// One table drives CLI parsing and loadConfig's merge (repo/config are CLI-only).
const VALUE_OPTIONS = new Map([
  ['--repo', { key: 'repo' }],
  ['--config', { key: 'config' }],
  ['--manifest', { key: 'manifest' }],
  ['--refs', { key: 'refs', parse: (_flag, value) => value.split(',').map((part) => part.trim()) }],
  ['--mode', { key: 'mode' }],
  ['--prepare', { key: 'prepareCommands', append: true }],
  ['--test-cmd', { key: 'fullTestCommand' }],
  ['--lock-path', { key: 'lockPath' }],
  ['--lock-timeout-ms', { key: 'lockTimeoutMs', parse: parseNumberOption }],
  ['--min-tests', { key: 'minTestCount', parse: parseNumberOption }],
  ['--evidence-tier', { key: 'evidenceTier', parse: parseEvidenceTierOption }],
  ['--entrypoint', { key: 'entrypoints', append: true }],
  ['--reachability', { key: 'reachabilityMode', parse: parseReachabilityOption }],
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
  ['--strict-co-change', 'strictCoChange'],
  ['--fail-on-semantic-mismatch', 'failOnSemanticMismatch'],
  ['--no-semantic-check', 'noSemanticCheck'],
  ['--parallel-prepare', 'prepareParallel'],
]);

function assignEqualsOption(options, arg) {
  const eq = arg.indexOf('=');
  const flag = arg.slice(0, eq);
  const booleanKey = BOOLEAN_OPTIONS.get(flag);
  if (booleanKey) {
    const rawValue = arg.slice(eq + 1);
    if (rawValue === 'true' || rawValue === '1') {
      options[booleanKey] = true;
      return;
    }
    if (rawValue === 'false' || rawValue === '0') {
      options[booleanKey] = false;
      return;
    }
    throw new UsageError(`Invalid boolean value for ${flag}: ${rawValue}`);
  }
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
    manifest: null,
    refs: null,
    prepareCommands: null,
    json: false,
    dryRun: false,
    strictCoChange: false,
    failOnSemanticMismatch: false,
    noSemanticCheck: false,
    // prepareParallel stays undefined until the flag is given so an unset
    // flag cannot override manifest/config values (see mergeConfigOptions).
    prepareParallel: undefined,
    // Evidence/reachability options stay undefined until given, for the same
    // manifest-precedence reason; they are also excluded from the merged
    // integration config (see mergeConfigOptions).
    evidenceTier: undefined,
    entrypoints: undefined,
    reachabilityMode: undefined,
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
  if (!activeChildren.delete(child)) {
    return;
  }
  if (activeChildren.size === 0) {
    clearTimeout(activeKillTimer);
    activeKillTimer = null;
  }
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
      activeChildren.add(child);
      // A signal delivered before this child was registered found nothing
      // to kill; re-deliver it now (and arm the SIGKILL escalation) so a
      // child spawned just after the interrupt cannot run untracked.
      if (interruptedSignal) {
        killChild(child, interruptedSignal);
        armActiveKillTimer();
      }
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
    'semantic-check':
      'Check `git status` for staged merged changes; fix the semantic mismatch and commit manually',
    'reachability-check':
      'Commits already made stay on the branch; wire the file in, or add it to reachability.ignore_paths',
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
  if (ctx.manifestFilePath && candidate === canonicalPath(ctx.manifestFilePath)) {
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

// HEAD must not move under a run: an external commit on the branch (or an
// external switch while batch staging is detached) would otherwise be
// silently committed on top of, reverting it, or stranded.
async function verifyHeadUnchanged(ctx, stage) {
  const expected = ctx.expectedHead;
  const refResult = await runGit(ctx, ['symbolic-ref', '-q', 'HEAD']);
  checkSignal();
  const foundRef = refResult.code === 0 ? firstLine(refResult.stdout) || null : null;
  const shaResult = await gitCapture(ctx, ['rev-parse', '--verify', 'HEAD^{commit}']);
  checkSignal();
  const foundSha = shaResult.code === 0 ? firstLine(shaResult.text) : '';
  if (foundSha === expected.sha && foundRef === expected.ref) {
    return;
  }
  throw new IntegrationError(
    stage,
    1,
    `HEAD changed outside this run: expected ${expected.sha} on ${expected.ref ?? 'detached HEAD'}, found ${foundSha || '(none)'} on ${foundRef ?? 'detached HEAD'}; refusing to continue`,
    withRemaining(
      ctx,
      'Check `git status` and review HEAD manually; merged changes remain staged if any and nothing destructive was done',
    ),
  );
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
  persistSnapshot(ctx);
  const failPrepare = async (command, result) => {
    try {
      await unstageReportIfStaged(ctx);
    } catch {
      // A failed unstage must not mask the prepare error below.
    }
    throw new IntegrationError(
      'prepare',
      1,
      `Prepare command failed (exit ${result.code}): ${command}${resultDetail(result)}`,
      withRemaining(
        ctx,
        'Fix the prepare command; merged changes remain staged and no commit was made',
      ),
    );
  };
  if (ctx.config.prepareParallel && commands.length > 1) {
    // Opt-in concurrency for independent prepare commands. Every command
    // still runs to completion (Promise.all) and the first failure in
    // command order is reported; locks, unstage and clean-tree
    // verification below are unchanged.
    checkSignal();
    const results = await Promise.all(
      commands.map(async (command) => ({
        command,
        result: await runShell(ctx, command, 'prepareMs'),
      })),
    );
    checkSignal();
    const failed = results.find(({ result }) => result.code !== 0);
    if (failed) {
      await failPrepare(failed.command, failed.result);
    }
  } else {
    for (const command of commands) {
      checkSignal();
      const result = await runShell(ctx, command, 'prepareMs');
      checkSignal();
      if (result.code !== 0) {
        await failPrepare(command, result);
      }
    }
  }
  await unstageReportIfStaged(ctx);
  persistSnapshot(ctx);
  await verifyClean(ctx, 'prepare', 'prepare');
}

async function runCommit(ctx, message, { perBranch, refs }) {
  setStage(ctx, 'commit');
  // Prepare can take long; re-check HEAD immediately before committing so an
  // external commit made meanwhile is never built on silently.
  await verifyHeadUnchanged(ctx, 'commit');
  persistSnapshot(ctx);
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
  if (commitSha !== '') {
    ctx.expectedHead.sha = commitSha;
  }
  for (const refResolution of refs) {
    refResolution.commit = commitSha;
  }
  persistSnapshot(ctx);
  checkSignal();
  await verifyClean(ctx, 'commit', 'commit');
  return commitSha;
}

async function stageBatchRef(ctx, refResolution) {
  const hint = withRemaining(ctx, 'Check `git status`; staged batch changes remain');
  const options = { timing: 'mergeMs', hint };
  const expectedSha = ctx.expectedHead.sha;
  const tree = await gitLine(ctx, ['write-tree'], 'git write-tree failed', options);
  const tempCommit = await gitLine(
    ctx,
    ['commit-tree', tree, '-p', expectedSha, '-p', refResolution.sha, '-m', BATCH_STAGING_MESSAGE],
    'git commit-tree failed',
    options,
  );
  // Compare-and-swap on the expected HEAD: if HEAD moved externally, this
  // fails instead of moving a HEAD we no longer own.
  await gitLine(
    ctx,
    ['update-ref', '--no-deref', 'HEAD', tempCommit, expectedSha],
    'git update-ref failed',
    options,
  );
  ctx.expectedHead = { sha: tempCommit, ref: null };
}

async function restoreBatchHead(ctx, batch) {
  if (!batch.active) {
    return;
  }
  // If HEAD is now symbolic, someone switched it externally: after we
  // detached it any symbolic HEAD is foreign, and before the first detach
  // a symbolic HEAD on a different branch is foreign. Leave HEAD where it
  // is instead of forcing it back onto our branch. No checkSignal here:
  // restoring must run even after an interrupt.
  const refResult = await runGit(ctx, ['symbolic-ref', '-q', 'HEAD']);
  const currentRef = refResult.code === 0 ? firstLine(refResult.stdout) || null : null;
  if (currentRef && (ctx.expectedHead?.ref === null || currentRef !== batch.branch)) {
    batch.active = false;
    const expectedSha = ctx.expectedHead?.sha ?? batch.baseSha;
    const error = new IntegrationError(
      'merge',
      1,
      `HEAD was switched to ${currentRef} during batch staging; leaving HEAD there, batch staging commit ${expectedSha} remains findable by sha.`,
      withRemaining(
        ctx,
        `Check \`git status\`; HEAD left on ${currentRef} and not forced back during batch staging, and nothing destructive was done`,
      ),
    );
    error.headLeftAlone = true;
    throw error;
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
  ctx.expectedHead = { sha: batch.baseSha, ref: batch.branch };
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
  await verifyHeadUnchanged(ctx, 'merge');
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
        persistSnapshot(ctx);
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
    if (restoreError.headLeftAlone) {
      // HEAD was switched externally and deliberately left alone: say so
      // instead of suggesting a manual restore onto our branch.
      process.stderr.write(`Warning: ${errorMessage(restoreError)}\n`);
      if (pendingError instanceof Error) {
        pendingError.message = `${pendingError.message}\n${errorMessage(restoreError)}`;
      }
      if (pendingError instanceof IntegrationError && restoreError instanceof IntegrationError) {
        pendingError.recoveryHint = `${pendingError.recoveryHint} ${restoreError.recoveryHint}`;
      }
    } else {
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
  persistSnapshot(ctx);
  // The branch ref may have moved externally while HEAD was detached for
  // staging; committing the staged tree on top of it would silently revert
  // that commit, so re-check HEAD now that it is back on the branch.
  await verifyHeadUnchanged(ctx, 'merge');

  // All refs are merged (and any insertions combined) into the worktree and
  // index at this point, but nothing is prepared or committed yet.
  await checkSemanticMismatch(ctx, 'worktree');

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

// One handle per lock: the shared full-test lock (stage 'lock') and the
// per-worktree lock taken before preflight (stage 'preflight'). All lock
// helpers work on the handle instead of on ctx.config / ctx fields.
function createLockHandle(lockPath, stage, exitCode) {
  return { path: lockPath, stage, exitCode, held: false, token: null };
}

function lockError(ctx, lock, message, hintBase, exitCode = lock.exitCode) {
  return new IntegrationError(
    lock.stage,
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

// The only entries writeLockOwner ever creates inside a lock directory:
// owner.json, installed by renaming owner.json.tmp-<pid> over it (and the
// lock.json spelling used by older/other holders). Stale-lock recovery may
// only remove a directory containing nothing else: an arbitrary directory
// passed via --lock-path must never be recursively deleted.
const RECOGNIZED_LOCK_FILES = new Set(['owner.json', 'lock.json']);
const RECOGNIZED_LOCK_TMP_PREFIXES = ['owner.json.tmp-', 'lock.json.tmp-'];

function isRecognizedLockEntry(entry) {
  return (
    entry.isFile() &&
    (RECOGNIZED_LOCK_FILES.has(entry.name) ||
      RECOGNIZED_LOCK_TMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix)))
  );
}

function isEmptyDirectory(targetPath) {
  try {
    return (
      statSync(targetPath).isDirectory() &&
      readdirSync(targetPath, { withFileTypes: true }).length === 0
    );
  } catch {
    return false;
  }
}

// Refuse (throw) rather than remove when the lock path is not a genuinely
// empty-or-recognized-metadata IntentMeans lock directory.
function assertRecognizedLockContents(ctx, lock) {
  const lockPath = lock.path;
  let stats;
  try {
    stats = statSync(lockPath);
  } catch {
    return;
  }
  if (!stats.isDirectory()) {
    throw lockError(
      ctx,
      lock,
      `Refusing to recover lock at ${lockPath}: lock path contains unrecognized files (it is not a directory); it is not a recognized IntentMeans lock directory`,
      `Leave ${lockPath} in place, inspect it manually, and remove it yourself only if it is certainly an abandoned IntentMeans lock`,
    );
  }
  let entries;
  try {
    entries = readdirSync(lockPath, { withFileTypes: true });
  } catch (error) {
    throw lockError(
      ctx,
      lock,
      `Refusing to recover lock at ${lockPath}: could not inspect lock path contents: ${errorMessage(error)}`,
      `Leave ${lockPath} in place, inspect it manually, then re-run`,
    );
  }
  const unrecognized = entries
    .filter((entry) => !isRecognizedLockEntry(entry))
    .map((entry) => entry.name);
  if (unrecognized.length > 0) {
    throw lockError(
      ctx,
      lock,
      `Refusing to recover lock at ${lockPath}: lock path contains unrecognized files (${unrecognized.join(', ')}); it is not a recognized IntentMeans lock directory`,
      `Leave ${lockPath} in place, inspect those files manually, and remove the lock directory yourself only if it is certainly an abandoned IntentMeans lock`,
    );
  }
}

// True when the lock holds no usable owner record (missing/corrupt/invalid
// owner.json) and that state is older than the grace period. A live holder
// always installs a valid owner.json within milliseconds of mkdir, so
// expiry here means the lock was abandoned. A plain-file lock also reads
// as stale past the grace period, but it is never auto-recovered:
// tryRecoverStaleLock reaches assertRecognizedLockContents, which refuses
// non-directories fail-closed and directs manual removal instead.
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
function tryTakeRecoverMutex(ctx, lock, recoverPath) {
  try {
    mkdirSync(recoverPath);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw lockError(
        ctx,
        lock,
        `Failed to take lock recovery directory ${recoverPath}: ${errorMessage(error)}`,
        `Check the lock path ${lock.path} and its parent directory, then re-run`,
      );
    }
  }
  const orphanMtime = statMtimeMs(recoverPath);
  if (orphanMtime === null || Date.now() - orphanMtime <= LOCK_RECOVERY_GRACE_MS) {
    return false;
  }
  // Recovery mutexes we create are always empty directories; never
  // recursively remove a non-empty `.recover` path we did not create.
  if (!isEmptyDirectory(recoverPath)) {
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
      lock,
      `Failed to take lock recovery directory ${recoverPath}: ${errorMessage(error)}`,
      `Check the lock path ${lock.path} and its parent directory, then re-run`,
    );
  }
}

// `staleOwner === null` recovers an ownerless/corrupt lock directory past
// the grace period; otherwise only the exact stale owner is removed.
// Plain-file locks are intentionally refused by
// assertRecognizedLockContents (fail-closed, manual removal required),
// never recovered here.
function tryRecoverStaleLock(ctx, lock, staleOwner) {
  const lockPath = lock.path;
  const recoverPath = `${lockPath}.recover`;
  if (!tryTakeRecoverMutex(ctx, lock, recoverPath)) {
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
    assertRecognizedLockContents(ctx, lock);
    rmSync(lockPath, { recursive: true, force: true });
    return true;
  } finally {
    removeQuietly(recoverPath);
  }
}

function writeLockOwner(ctx, lock) {
  const lockPath = lock.path;
  lock.token = randomUUID();
  lock.held = true;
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
          token: lock.token,
          // A run refused by a live lock uses this to avoid clobbering the
          // holder's report file.
          reportPath: ctx.reportPath,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    renameSync(tmpOwnerPath, path.join(lockPath, 'owner.json'));
  } catch (error) {
    removeQuietly(lockPath);
    lock.held = false;
    lock.token = null;
    throw lockError(
      ctx,
      lock,
      `Failed to write lock owner file in ${lockPath}: ${errorMessage(error)}`,
      `Check the lock path ${lockPath}, then re-run`,
    );
  }
}

function tryTakeLock(ctx, lock) {
  const lockPath = lock.path;
  try {
    mkdirSync(lockPath);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw lockError(
        ctx,
        lock,
        `Failed to acquire lock at ${lockPath}: ${errorMessage(error)}`,
        `Check the lock path ${lockPath} and its parent directory, then re-run`,
      );
    }
    return false;
  }
  writeLockOwner(ctx, lock);
  return true;
}

function maybeRecoverStale(ctx, lock, state) {
  if (lock === ctx.testLock && ctx.config.lockTimeoutMs === 0 && state.recoveryDone) {
    return false;
  }
  const owner = readLockOwner(lock.path);
  let removed = false;
  if (isOwnerStale(owner)) {
    removed = tryRecoverStaleLock(ctx, lock, owner);
  } else if (isRecoverableOwnerlessLock(lock.path)) {
    removed = tryRecoverStaleLock(ctx, lock, null);
  }
  if (removed) {
    state.recoveryDone = true;
  }
  return removed;
}

async function waitForLock(ctx, lock, deadline) {
  const lockPath = lock.path;
  try {
    mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (error) {
    throw lockError(
      ctx,
      lock,
      `Failed to create lock parent directory for ${lockPath}: ${errorMessage(error)}`,
      `Check the lock path ${lockPath} and its parent directory, then re-run`,
    );
  }
  const state = { recoveryDone: false };
  let waitingNoticeEmitted = false;
  while (true) {
    checkSignal();
    if (tryTakeLock(ctx, lock)) {
      return;
    }
    if (maybeRecoverStale(ctx, lock, state)) {
      continue;
    }
    if (performance.now() >= deadline) {
      return;
    }
    if (!waitingNoticeEmitted) {
      waitingNoticeEmitted = true;
      process.stderr.write(`Waiting for test lock at ${lockPath}...\n`);
    }
    await sleep(Math.min(200, Math.max(0, deadline - performance.now())));
    checkSignal();
  }
}

async function acquireLock(ctx, lock) {
  const started = performance.now();
  try {
    await waitForLock(ctx, lock, started + ctx.config.lockTimeoutMs);
    if (lock.held) {
      return;
    }
    throw lockError(
      ctx,
      lock,
      `Timed out acquiring lock at ${lock.path} after ${ctx.config.lockTimeoutMs}ms`,
      `Lock at ${lock.path} is still held (or its owner record is missing, corrupt, or from another host, or the recovery mutex ${lock.path}.recover is held); wait for it to be released or investigate ${lock.path} and ${lock.path}.recover, then re-run`,
      4,
    );
  } finally {
    ctx.report.timings.lockWaitMs += Math.round(performance.now() - started);
  }
}

function worktreeLockBlockedError(ctx, lock, owner) {
  // Remember the holder so finishReportWrite can leave its report alone.
  ctx.blockedLockOwner = owner;
  return lockError(
    ctx,
    lock,
    `Worktree is already being integrated by pid ${owner.pid} on host ${owner.hostname}; refusing to run concurrently (lock at ${lock.path})`,
    `Wait for pid ${owner.pid} on host ${owner.hostname} to finish, or if that process is certainly gone remove the directory ${lock.path}`,
  );
}

// Fail fast on a live fellow run in this worktree: two integrators in one
// worktree would corrupt each other's index. Poll only while there is no
// usable owner record yet (a holder between mkdir and owner.json, a crashed
// holder there, or another process recovering the lock), so abandoned
// ownerless locks are still recovered by the grace-period logic above.
async function acquireWorktreeLock(ctx) {
  const lock = ctx.worktreeLock;
  const lockPath = lock.path;
  try {
    mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (error) {
    throw lockError(
      ctx,
      lock,
      `Failed to create lock parent directory for ${lockPath}: ${errorMessage(error)}`,
      `Check the lock path ${lockPath} and its parent directory, then re-run`,
    );
  }
  const deadline = performance.now() + LOCK_RECOVERY_GRACE_MS + 1000;
  const state = { recoveryDone: false };
  while (true) {
    checkSignal();
    if (tryTakeLock(ctx, lock)) {
      return;
    }
    const owner = readLockOwner(lockPath);
    if (hasValidOwnerShape(owner) && !isOwnerStale(owner)) {
      throw worktreeLockBlockedError(ctx, lock, owner);
    }
    if (maybeRecoverStale(ctx, lock, state)) {
      continue;
    }
    if (performance.now() >= deadline) {
      const finalOwner = readLockOwner(lockPath);
      if (hasValidOwnerShape(finalOwner) && !isOwnerStale(finalOwner)) {
        throw worktreeLockBlockedError(ctx, lock, finalOwner);
      }
      throw lockError(
        ctx,
        lock,
        `Timed out acquiring worktree lock at ${lockPath} after ${LOCK_RECOVERY_GRACE_MS + 1000}ms (lock at ${lockPath} has no usable owner record or its recovery is still in progress)`,
        `Check the lock path ${lockPath} and the recovery mutex ${lockPath}.recover; wait for any recovering process to finish, then re-run`,
      );
    }
    await sleep(50);
    checkSignal();
  }
}

function releaseLock(lock) {
  if (!lock?.held || !lock.token) {
    return;
  }
  try {
    const owner = readLockOwner(lock.path);
    if (owner && owner.token === lock.token) {
      rmSync(lock.path, { recursive: true, force: true });
    }
  } catch (error) {
    process.stderr.write(
      `Warning: failed to release lock at ${lock.path}: ${errorMessage(error)}\n`,
    );
  } finally {
    lock.held = false;
    lock.token = null;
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
    const unit =
      parsed.evidence === 'file-count'
        ? 'file(s)'
        : parsed.evidence === 'package-count'
          ? 'package(s)'
          : 'test(s)';
    const reason = parsed.detected
      ? `Only ${parsed.count} ${unit} counted (evidence: ${parsed.evidence ?? 'test-count'}), below the minimum ${ctx.config.minTestCount}`
      : 'Could not detect any executed tests in the full test output';
    const timedOutNote =
      parsed.timedOutPatterns && parsed.timedOutPatterns.length > 0
        ? ` (custom test count pattern(s) timed out and were ignored: ${parsed.timedOutPatterns.join(', ')})`
        : '';
    throw new IntegrationError(
      'zero-test-guard',
      1,
      `Zero-test guard triggered: ${reason}${timedOutNote}`,
      withRemaining(
        ctx,
        'Make sure the test command actually runs tests; commits already made stay on the branch',
      ),
    );
  }
}

async function getIntegratedChangedFiles(ctx, stage = 'co-change-check') {
  const result = await runGit(ctx, ['diff', '--name-only', '-z', ctx.report.baseSha, 'HEAD', '--']);
  checkSignal();
  if (result.code !== 0) {
    throw new IntegrationError(
      stage,
      1,
      `Failed to compute integrated changed files${resultDetail(result)}`,
      withRemaining(ctx, 'Check `git status` manually; commits already made stay on the branch'),
    );
  }
  return result.stdout.split('\0').filter((part) => part !== '');
}

// Additive: warnings never fail a run unless --strict-co-change was passed.
// The report field is set only when the manifest declares pairs, so runs
// without a manifest stay byte-compatible with earlier reports.
async function checkCoChangePairs(ctx, options) {
  const pairs = ctx.manifest?.co_change_pairs;
  if (!pairs || pairs.length === 0) {
    return;
  }
  const changedFiles = await getIntegratedChangedFiles(ctx);
  if (typeof ctx.kernel.computeCoChangeWarnings !== 'function') {
    // Fail closed: with declared pairs, silently reporting no warnings
    // would let --strict-co-change pass without ever checking.
    throw new IntegrationError(
      'co-change-check',
      1,
      'Co-change check unavailable: loaded kernel does not export computeCoChangeWarnings',
      withRemaining(
        ctx,
        'Rebuild @intentmeans/kernel or run from a worktree that contains packages/kernel/src/repo-manifest.ts; commits already made stay on the branch',
      ),
    );
  }
  const warnings = ctx.kernel.computeCoChangeWarnings(pairs, changedFiles);
  ctx.report.co_change_warnings = warnings;
  if (warnings.length === 0) {
    return;
  }
  setStage(ctx, 'co-change-check');
  for (const warning of warnings) {
    process.stderr.write(`Warning: ${warning.message}\n`);
  }
  persistSnapshot(ctx);
  if (options.strictCoChange) {
    throw new IntegrationError(
      'co-change-check',
      1,
      `Co-change check failed (--strict-co-change): ${warnings.map((warning) => warning.message).join('; ')}`,
      withRemaining(
        ctx,
        'Update the missing counterpart side(s) listed above; commits already made stay on the branch. Re-run without --strict-co-change only if the one-sided change is intentional',
      ),
    );
  }
}

// Additive like the co-change check: in warn mode findings never fail a
// run, in block mode unreachable files (or an incomplete check) fail before
// the full test runs. The report field is set only when entrypoints are
// configured, so earlier reports stay byte-compatible.
async function checkReachability(ctx) {
  const entrypoints = ctx.entrypoints;
  if (!entrypoints || entrypoints.length === 0) {
    return;
  }
  const mode = ctx.reachabilityMode ?? 'warn';
  const blockError = (message) =>
    new IntegrationError(
      'reachability-check',
      1,
      message,
      withRemaining(
        ctx,
        'Commits already made stay on the branch; wire the file in, or add it to reachability.ignore_paths',
      ),
    );
  const missingEntrypoints = entrypoints.filter(
    (entrypoint) => !existsSync(path.join(ctx.root, entrypoint)),
  );
  for (const entrypoint of missingEntrypoints) {
    process.stderr.write(`Warning: reachability: entrypoint ${entrypoint} does not exist\n`);
  }
  if (typeof ctx.kernel.analyzeReachability !== 'function') {
    ctx.report.reachability = {
      checked: false,
      entrypoints_checked: [],
      unreachable_files: [],
    };
    if (mode === 'block') {
      setStage(ctx, 'reachability-check');
      persistSnapshot(ctx);
      throw blockError(
        'Reachability check failed: loaded kernel does not export analyzeReachability',
      );
    }
    process.stderr.write(
      'Warning: reachability check unavailable (kernel does not export analyzeReachability); skipping.\n',
    );
    persistSnapshot(ctx);
    return;
  }
  const changedFiles = await getIntegratedChangedFiles(ctx, 'reachability-check');
  let result;
  try {
    result = ctx.kernel.analyzeReachability({
      repoRoot: ctx.root,
      entrypoints: [...entrypoints],
      changedFiles,
      ignorePaths: ctx.reachabilityIgnorePaths ? [...ctx.reachabilityIgnorePaths] : undefined,
    });
  } catch (error) {
    ctx.report.reachability = {
      checked: false,
      entrypoints_checked: [],
      unreachable_files: [],
    };
    if (mode === 'block') {
      setStage(ctx, 'reachability-check');
      persistSnapshot(ctx);
      throw blockError(`Reachability check failed: ${errorMessage(error)}`);
    }
    process.stderr.write(`Warning: reachability check failed: ${errorMessage(error)}; skipping.\n`);
    persistSnapshot(ctx);
    return;
  }
  const { checked, entrypoints_checked, unreachable_files } = result;
  ctx.report.reachability = { checked, entrypoints_checked, unreachable_files };
  if (checked && unreachable_files.length === 0) {
    return;
  }
  setStage(ctx, 'reachability-check');
  const listed = entrypoints_checked.join(', ');
  for (const finding of unreachable_files) {
    process.stderr.write(
      `Warning: reachability: ${finding.file} is not reachable from any entrypoint (${listed}); it may never run in the live application\n`,
    );
  }
  if (!checked) {
    process.stderr.write(
      'Warning: reachability: no configured entrypoint exists; changed files were not checked\n',
    );
  }
  persistSnapshot(ctx);
  if (mode === 'block') {
    throw blockError(
      checked
        ? `Reachability check failed (reachability mode block): not reachable from any entrypoint (${listed}): ${unreachable_files.map((finding) => finding.file).join(', ')}`
        : `Reachability check failed (reachability mode block): no configured entrypoint exists: ${missingEntrypoints.join(', ')}`,
    );
  }
}

function recordEvidenceSummary(ctx, runs) {
  if (!ctx.evidenceTier) {
    return;
  }
  if (typeof ctx.kernel.summarizeEvidenceTiers !== 'function') {
    process.stderr.write(
      'Warning: evidence tier summary unavailable (kernel does not export summarizeEvidenceTiers); skipping evidence summary.\n',
    );
    return;
  }
  let summary;
  try {
    summary = ctx.kernel.summarizeEvidenceTiers(runs);
  } catch (error) {
    process.stderr.write(
      `Warning: evidence tier summary failed: ${errorMessage(error)}; skipping evidence summary.\n`,
    );
    return;
  }
  ctx.report.evidence = summary;
  if (summary?.unit_only_warning) {
    process.stderr.write(
      'Warning: only unit-level evidence ran; unit tests do not prove the change is wired into a live entrypoint. Run integration or e2e checks for stronger evidence.\n',
    );
  }
}

async function getRefChangedFiles(ctx, sha) {
  if (!ctx.report.baseSha) {
    return [];
  }
  // Three-dot diff from the merge-base: only the ref's own changes count,
  // so target-side changes since the branch point are never misattributed
  // to the ref.
  const result = await runGit(ctx, [
    'diff',
    '--name-only',
    '-z',
    `${ctx.report.baseSha}...${sha}`,
    '--',
  ]);
  checkSignal();
  if (result.code !== 0) {
    throw new IntegrationError(
      'semantic-check',
      1,
      `Failed to compute changed files for ref ${sha} for the semantic check${resultDetail(result)}`,
      withRemaining(ctx, 'Check `git status` manually'),
    );
  }
  return result.stdout.split('\0').filter((part) => part !== '');
}

function readWorktreeFile(ctx, relPath) {
  if (typeof relPath !== 'string' || relPath === '' || path.isAbsolute(relPath)) {
    return null;
  }
  if (relPath.split('/').includes('..')) {
    return null;
  }
  try {
    return readFileSync(path.resolve(ctx.root, relPath), 'utf8');
  } catch {
    return null;
  }
}

async function readRefFileContent(ctx, sha, relPath) {
  const result = await runGit(ctx, ['show', `${sha}:${relPath}`]);
  if (result.code !== 0) {
    return null;
  }
  return result.stdout;
}

// Batch mode reads the merged worktree. Per-branch mode cannot merge every
// ref before committing, so each lane's snapshot is read from that ref's own
// tree via `git show`, while declared contracts are still evaluated against
// a merged view built up front from the same refs (last ref wins per path)
// and read through the synchronous reader evaluateSemanticContracts expects,
// falling back to the pre-merge worktree for untouched files. Refs that are
// already merged into the target never become lanes.
async function buildSemanticInputs(ctx, source) {
  const perRef = [];
  for (const refResolution of ctx.report.refs) {
    if (!refResolution.sha || refResolution.status === 'already-merged') {
      continue;
    }
    const changed = await getRefChangedFiles(ctx, refResolution.sha);
    perRef.push({ ref: refResolution.ref, sha: refResolution.sha, changed });
  }
  if (source === 'worktree') {
    const lanes = perRef.map((entry) => ({
      lane: entry.ref,
      files: entry.changed.flatMap((relPath) => {
        const content = readWorktreeFile(ctx, relPath);
        return content === null ? [] : [{ path: relPath, content }];
      }),
    }));
    return { lanes, readContractFile: (relPath) => readWorktreeFile(ctx, relPath) };
  }
  const contentByRefPath = new Map();
  const readOwnContent = async (sha, relPath) => {
    const key = `${sha}\n${relPath}`;
    if (!contentByRefPath.has(key)) {
      contentByRefPath.set(key, await readRefFileContent(ctx, sha, relPath));
    }
    return contentByRefPath.get(key);
  };
  const mergedContentByPath = new Map();
  for (const entry of perRef) {
    for (const relPath of entry.changed) {
      mergedContentByPath.set(relPath, await readOwnContent(entry.sha, relPath));
    }
  }
  for (const contract of ctx.manifest?.semantic_contracts ?? []) {
    for (const relPath of [contract.left_file, contract.right_file]) {
      if (!mergedContentByPath.has(relPath)) {
        mergedContentByPath.set(relPath, readWorktreeFile(ctx, relPath));
      }
    }
  }
  const lanes = [];
  for (const entry of perRef) {
    const files = [];
    for (const relPath of entry.changed) {
      const content = await readOwnContent(entry.sha, relPath);
      if (content !== null) {
        files.push({ path: relPath, content });
      }
    }
    lanes.push({ lane: entry.ref, files });
  }
  return {
    lanes,
    readContractFile: (relPath) =>
      mergedContentByPath.has(relPath)
        ? mergedContentByPath.get(relPath)
        : readWorktreeFile(ctx, relPath),
  };
}

function cappedSemanticSummaries(warnings) {
  const shown = warnings.slice(0, MAX_SEMANTIC_ERROR_SUMMARIES);
  const joined = shown.map((warning) => warning.summary).join('; ');
  const extra = warnings.length - shown.length;
  return extra > 0 ? `${joined}; ... and ${extra} more` : joined;
}

// Zero-config drift plus declared manifest contracts, run right after all
// refs are merged (batch) or before any per-branch merge (per-branch), and
// always before prepare/commit/tests. Warnings are additive unless
// --fail-on-semantic-mismatch was passed, in which case the run aborts
// through the usual IntegrationError path: the report is written with
// stage "semantic-check" and merged changes stay staged for manual repair
// (no destructive cleanup, matching prepare/commit failures).
async function checkSemanticMismatch(ctx, source) {
  if (ctx.noSemanticCheck) {
    return;
  }
  const contracts = ctx.manifest?.semantic_contracts;
  const hasContracts = Array.isArray(contracts) && contracts.length > 0;
  if (
    typeof ctx.kernel.detectCrossLaneVocabularyDrift !== 'function' ||
    typeof ctx.kernel.evaluateSemanticContracts !== 'function'
  ) {
    if (ctx.failOnSemanticMismatch || hasContracts) {
      throw new IntegrationError(
        'semantic-check',
        1,
        'Semantic check unavailable: loaded kernel does not export detectCrossLaneVocabularyDrift/evaluateSemanticContracts',
        withRemaining(
          ctx,
          'Rebuild @intentmeans/kernel or run from a worktree that contains packages/kernel/src/semantic-mismatch.ts',
        ),
      );
    }
    process.stderr.write(
      'Warning: semantic check unavailable (kernel does not export detectCrossLaneVocabularyDrift); skipping.\n',
    );
    ctx.report.semantic_warnings = [];
    return;
  }
  let inputs;
  let warnings;
  try {
    inputs = await buildSemanticInputs(ctx, source);
    const drift = ctx.kernel.detectCrossLaneVocabularyDrift(inputs.lanes) ?? [];
    const contractWarnings = hasContracts
      ? (ctx.kernel.evaluateSemanticContracts(contracts, inputs.readContractFile) ?? [])
      : [];
    warnings = [...drift, ...contractWarnings];
  } catch (error) {
    if (error instanceof IntegrationError || error instanceof SignalInterrupt) {
      throw error;
    }
    throw new IntegrationError(
      'semantic-check',
      1,
      `Semantic check failed: ${errorMessage(error)}`,
      withRemaining(ctx, 'Check `git status` manually'),
    );
  }
  ctx.report.semantic_warnings = warnings;
  if (warnings.length === 0) {
    return;
  }
  setStage(ctx, 'semantic-check');
  for (const warning of warnings) {
    process.stderr.write(`Warning: semantic mismatch: ${warning.summary}\n`);
  }
  persistSnapshot(ctx);
  if (ctx.failOnSemanticMismatch) {
    const hint =
      source === 'worktree'
        ? 'Merged changes remain staged; fix the semantic mismatch (update the missing counterpart side(s)) and commit manually, or re-run; no commit was made'
        : 'No refs were merged; fix the semantic mismatch (update the missing counterpart side(s)) and re-run';
    throw new IntegrationError(
      'semantic-check',
      1,
      `Semantic check failed (--fail-on-semantic-mismatch): ${cappedSemanticSummaries(warnings)}`,
      withRemaining(ctx, hint),
    );
  }
}

async function runFullTest(ctx) {
  if (!ctx.config.fullTestCommand) {
    process.stderr.write('No full test command configured; skipping full tests.\n');
    ctx.report.tests = null;
    recordEvidenceSummary(ctx, []);
    if (ctx.evidenceTier) {
      persistSnapshot(ctx);
    }
    return;
  }
  setStage(ctx, 'lock');
  persistSnapshot(ctx);
  await acquireLock(ctx, ctx.testLock);
  let result = null;
  let shellError = null;
  try {
    setStage(ctx, 'full-test');
    persistSnapshot(ctx);
    try {
      result = await runShell(ctx, ctx.config.fullTestCommand, 'fullTestMs');
    } catch (error) {
      shellError = error;
    }
  } finally {
    // The lock serializes test *execution* only. Output is fully captured by
    // now, so parsing (custom patterns included) happens after release and
    // can never wedge other integrators waiting on the lock.
    releaseLock(ctx.testLock);
  }
  if (shellError) {
    throw shellError;
  }
  const parsed = ctx.kernel.parseExecutedTestCount(
    result.output,
    ctx.config.testCountPatterns,
    matchCustomPattern,
  );
  ctx.report.tests = {
    detected: parsed.detected,
    count: parsed.count,
    matchedPattern: parsed.matchedPattern,
    evidence: parsed.evidence,
    // Polyglot breakdown, only when the parser produced one.
    ...(parsed.runners
      ? {
          runners: parsed.runners.map((runner) => ({
            matchedPattern: runner.matchedPattern,
            evidence: runner.evidence,
            count: runner.count,
          })),
        }
      : {}),
    command: ctx.config.fullTestCommand,
    exitCode: result.code,
    minTestCount: ctx.config.minTestCount,
  };
  if (parsed.timedOutPatterns && parsed.timedOutPatterns.length > 0) {
    ctx.report.tests.timedOutPatterns = [...parsed.timedOutPatterns];
    for (const pattern of parsed.timedOutPatterns) {
      process.stderr.write(
        `Warning: custom test count pattern(s) timed out and were ignored: ${pattern}\n`,
      );
    }
  }
  recordEvidenceSummary(ctx, [
    {
      id: 'full-test',
      tier: ctx.evidenceTier,
      passed: result.code === 0 && parsed.detected && parsed.count >= ctx.config.minTestCount,
      ...(parsed.evidence === 'test-count' ? { test_count: parsed.count } : {}),
    },
  ]);
  persistSnapshot(ctx);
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

function findManifestPath(ctx, options) {
  if (options.manifest !== null && options.manifest !== undefined) {
    if (path.isAbsolute(options.manifest)) {
      ctx.manifestFilePath = options.manifest;
    } else {
      // A relative --manifest resolves against the repo root when the file
      // is there, otherwise against the caller's working directory.
      const fromRoot = path.resolve(ctx.root ?? process.cwd(), options.manifest);
      ctx.manifestFilePath = existsSync(fromRoot) ? fromRoot : path.resolve(options.manifest);
    }
    if (!existsSync(ctx.manifestFilePath)) {
      throw configFileError(
        `Manifest file not found: ${ctx.manifestFilePath}`,
        'Pass an existing --manifest path or create the file; no changes were made. Remaining refs: none.',
      );
    }
    return;
  }
  const autoPath = path.join(ctx.root, 'intentmeans.json');
  if (existsSync(autoPath)) {
    ctx.manifestFilePath = autoPath;
  }
}

function readManifest(ctx) {
  if (!ctx.manifestFilePath) {
    return null;
  }
  let text;
  try {
    text = readFileSync(ctx.manifestFilePath, 'utf8');
  } catch (error) {
    throw configFileError(
      `Could not read manifest file ${ctx.manifestFilePath}: ${errorMessage(error)}`,
    );
  }
  if (typeof ctx.kernel.loadRepoManifestFromJson !== 'function') {
    throw configFileError(
      'Loaded kernel does not export loadRepoManifestFromJson; rebuild @intentmeans/kernel or run from a worktree that contains packages/kernel/src/repo-manifest.ts',
    );
  }
  try {
    return ctx.kernel.loadRepoManifestFromJson(text);
  } catch (error) {
    throw configFileError(
      `Could not load repo manifest ${ctx.manifestFilePath}: ${errorMessage(error)}`,
    );
  }
}

// Precedence, highest first: explicit CLI flags, then the integration
// config file, then manifest defaults, then built-in defaults. A manifest
// value therefore applies only when the corresponding CLI flag (and the
// config file) did not set one.
function manifestConfigDefaults(manifest) {
  if (!manifest) {
    return {};
  }
  const defaults = {};
  if (manifest.test?.command !== undefined) {
    defaults.fullTestCommand = manifest.test.command;
  }
  if (manifest.test?.min_test_count !== undefined) {
    defaults.minTestCount = manifest.test.min_test_count;
  }
  if (manifest.integration?.commit_prefix !== undefined) {
    defaults.commitMessagePrefix = manifest.integration.commit_prefix;
  }
  if (manifest.integration?.prepare_parallel !== undefined) {
    defaults.prepareParallel = manifest.integration.prepare_parallel;
  }
  return defaults;
}

function mergeConfigOptions(fileConfig, options) {
  const merged = { ...fileConfig };
  for (const { key } of VALUE_OPTIONS.values()) {
    if (
      key === 'repo' ||
      key === 'config' ||
      key === 'manifest' ||
      key === 'evidenceTier' ||
      key === 'entrypoints' ||
      key === 'reachabilityMode'
    ) {
      continue;
    }
    const value = options[key];
    if (value === undefined || value === null) {
      continue;
    }
    merged[key] = Array.isArray(value) ? [...value] : value;
  }
  // Boolean CLI flags are not in VALUE_OPTIONS; prepareParallel only
  // overrides file/manifest values when the flag was actually given.
  if (typeof options.prepareParallel === 'boolean') {
    merged.prepareParallel = options.prepareParallel;
  }
  return merged;
}

// Resolve evidence/reachability settings with CLI-over-manifest precedence.
// CLI entrypoints are validated here (stage "config") rather than at parse
// time so a bad path is reported through the usual config-failure report.
function resolveEvidenceAndReachability(ctx, options) {
  let entrypoints;
  if (options.entrypoints !== undefined && options.entrypoints !== null) {
    entrypoints = options.entrypoints.map((raw) => {
      let entrypoint = typeof raw === 'string' ? raw.trim() : '';
      while (entrypoint.startsWith('./')) {
        entrypoint = entrypoint.slice(2);
      }
      if (entrypoint.length > 1 && entrypoint.endsWith('/')) {
        entrypoint = entrypoint.slice(0, -1);
      }
      const invalid = () =>
        new IntegrationError(
          'config',
          2,
          `Invalid entrypoint "${String(raw)}": entrypoints must be repo-root relative paths without absolute paths, ".." segments, or glob characters (* or ?)`,
          withRemaining(ctx, 'Fix the entrypoint path; no changes were made'),
        );
      if (
        entrypoint === '' ||
        entrypoint.startsWith('/') ||
        path.isAbsolute(entrypoint) ||
        entrypoint.includes('\\') ||
        entrypoint.includes('*') ||
        entrypoint.includes('?') ||
        entrypoint
          .split('/')
          .some((segment) => segment === '' || segment === '.' || segment === '..')
      ) {
        throw invalid();
      }
      return entrypoint;
    });
  } else if (ctx.manifest?.entrypoints) {
    entrypoints = [...ctx.manifest.entrypoints];
  }
  ctx.entrypoints = entrypoints;
  ctx.reachabilityMode = options.reachabilityMode ?? ctx.manifest?.reachability?.mode ?? 'warn';
  ctx.reachabilityIgnorePaths = ctx.manifest?.reachability?.ignore_paths
    ? [...ctx.manifest.reachability.ignore_paths]
    : undefined;
  ctx.evidenceTier = options.evidenceTier ?? ctx.manifest?.test?.evidence_tier ?? undefined;
  if (ctx.reachabilityMode === 'block' && (!entrypoints || entrypoints.length === 0)) {
    throw new IntegrationError(
      'config',
      2,
      'Reachability mode "block" requires at least one entrypoint: configure entrypoints in the manifest or pass --entrypoint',
      withRemaining(ctx, 'Add an entrypoint or use --reachability warn; no changes were made'),
    );
  }
}

function loadConfig(ctx, options) {
  setStage(ctx, 'config');
  findConfigPath(ctx, options);
  findManifestPath(ctx, options);
  ctx.manifest = readManifest(ctx);
  const fileConfig = readFileConfig(ctx);
  if (options.reportPath === undefined && typeof fileConfig.reportPath === 'string') {
    ctx.reportPath = path.resolve(ctx.root, fileConfig.reportPath);
    ctx.explicitReport = true;
  }

  const merged = mergeConfigOptions(
    { ...manifestConfigDefaults(ctx.manifest), ...fileConfig },
    options,
  );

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
  resolveEvidenceAndReachability(ctx, options);

  const defaultLockPath = path.join(ctx.gitCommonDir, LOCK_FILE_NAME);
  const defaultReportPath = path.join(ctx.gitDir, REPORT_FILE_NAME);
  ctx.config = {
    refs: merged.refs.map((value) => value.trim()),
    mode: merged.mode ?? 'batch',
    prepareCommands: Array.isArray(merged.prepareCommands) ? [...merged.prepareCommands] : [],
    prepareParallel: merged.prepareParallel ?? false,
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
  const worktreeLockPath = path.join(ctx.gitDir, WORKTREE_LOCK_FILE_NAME);
  ctx.testLock = createLockHandle(ctx.config.lockPath, 'lock', 1);
  ctx.worktreeLock = createLockHandle(worktreeLockPath, 'preflight', 2);
  if (canonicalPath(ctx.config.lockPath) === canonicalPath(worktreeLockPath)) {
    // The run would wait on (and eventually time out against) its own
    // worktree lock in the full-test phase.
    throw new IntegrationError(
      'config',
      2,
      `Invalid integration config: lockPath ${ctx.config.lockPath} must not equal the worktree lock path ${worktreeLockPath}`,
      withRemaining(ctx, 'Choose a different --lock-path; no changes were made'),
    );
  }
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
  ctx.expectedHead = { sha: baseSha, ref: ctx.branch };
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
    // Hold the per-worktree lock before preflight touches git at all, so a
    // concurrent run in this worktree cannot start changing anything.
    // Dry runs change nothing and skip it. Released in main() after the
    // final report write, not here.
    if (!options.dryRun) {
      await acquireWorktreeLock(ctx);
    }
    await runPreflight(ctx);
    if (!options.dryRun) {
      await detectTrackedReportPath(ctx);
      persistSnapshot(ctx);
    }
    if (options.dryRun) {
      checkSignal();
      ctx.report.status = 'dry-run';
      setStage(ctx, 'done');
      ctx.report.exitCode = 0;
      return 0;
    }
    if (ctx.config.mode === 'per-branch') {
      // Per-branch mode commits each ref as it merges, so cross-lane drift
      // can only be known before the first commit: build the merged view
      // from the refs up front (batch mode checks the real merged worktree
      // inside runBatch instead).
      await checkSemanticMismatch(ctx, 'virtual');
      await runPerBranch(ctx);
    } else {
      await runBatch(ctx);
    }
    await checkCoChangePairs(ctx, options);
    await checkReachability(ctx);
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
      // Only the full-test lock: the worktree lock is released in main()
      // after the final report write.
      releaseLock(ctx.testLock);
    } catch {
      // releaseLock warns on its own failures.
    }
  }
  ctx.report.exitCode = exitCode;
  return exitCode;
}

function reportRelativePath(ctx) {
  if (!ctx.reportPath || !ctx.root) {
    return null;
  }
  const relative = path.relative(canonicalPath(ctx.root), canonicalPath(ctx.reportPath));
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative;
}

// Checked once after preflight: an already tracked report file must not be
// rewritten mid-run, or its changes could leak into the integration commit.
async function detectTrackedReportPath(ctx) {
  ctx.reportRelPath = reportRelativePath(ctx);
  ctx.reportTracked = false;
  if (!ctx.reportRelPath) {
    return;
  }
  const result = await runGit(ctx, [
    'ls-files',
    '--error-unmatch',
    '--',
    `:(literal)${ctx.reportRelPath}`,
  ]);
  checkSignal();
  if (result.code === 0) {
    ctx.reportTracked = true;
    process.stderr.write(
      `Warning: report path ${ctx.reportPath} is already tracked by git; skipping interim report snapshots and writing only the final report.\n`,
    );
  }
}

// A prepare command running `git add -A` stages the untracked report file;
// unstage only that path so it stays untracked (and exempt) for the commit.
async function unstageReportIfStaged(ctx) {
  if (!ctx.reportRelPath || ctx.reportTracked) {
    return;
  }
  const result = await runGit(ctx, [
    'ls-files',
    '--error-unmatch',
    '--',
    `:(literal)${ctx.reportRelPath}`,
  ]);
  checkSignal();
  if (result.code !== 0) {
    return;
  }
  await gitChecked(
    ctx,
    ['rm', '--cached', '-q', '-f', '--', `:(literal)${ctx.reportRelPath}`],
    'Failed to unstage report file after prepare',
    {
      stage: 'prepare',
      hint: withRemaining(ctx, 'Check `git status` manually'),
    },
  );
}

function tryWriteReport(ctx) {
  let tmpPath = null;
  try {
    const target = canonicalPath(ctx.reportPath);
    tmpPath = `${target}.tmp.${process.pid}.${randomUUID()}`;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(ctx.report, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, target);
    return null;
  } catch (error) {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best effort: the tmp file may not have been created.
      }
    }
    return error;
  }
}

// Interim snapshot: refreshed at each stage so a killed run leaves a report
// that says `running` instead of a stale or torn finished result. A failed
// snapshot only warns (once); the final write keeps its strict semantics.
function persistSnapshot(ctx) {
  if (ctx.dryRun || ctx.reportTracked || !ctx.reportPath || ctx.blockedLockOwner) {
    return;
  }
  if (!ctx.worktreeLock?.held) {
    return;
  }
  ctx.report.timings.totalMs = Math.round(
    performance.now() - (ctx.startedPerf ?? performance.now()),
  );
  const error = tryWriteReport(ctx);
  if (error && !ctx.snapshotWarningShown) {
    ctx.snapshotWarningShown = true;
    process.stderr.write(
      `Warning: failed to write interim report snapshot to ${ctx.reportPath}: ${errorMessage(error)}\n`,
    );
  }
}

function createContext(options, kernel, startedAt, startedPerf) {
  // Path/config/lock fields start absent and are filled in as the run proceeds.
  return {
    repoPath: options.repo,
    cwd: process.cwd(),
    explicitReport: options.reportPath !== undefined,
    dryRun: options.dryRun,
    failOnSemanticMismatch: options.failOnSemanticMismatch ?? false,
    noSemanticCheck: options.noSemanticCheck ?? false,
    rawRefs: [],
    currentStage: 'config',
    testLock: null,
    worktreeLock: null,
    blockedLockOwner: null,
    expectedHead: null,
    startedPerf,
    reportRelPath: null,
    reportTracked: false,
    snapshotWarningShown: false,
    manifestFilePath: null,
    manifest: null,
    kernel,
    report: {
      status: 'running',
      exitCode: null,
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
      finishedAt: null,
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

// A run refused by a live worktree lock must not clobber the holder's
// report file (it still prints its own report on stdout).
function shouldSkipReportWriteForLiveLock(ctx) {
  const owner = ctx.blockedLockOwner;
  if (!owner) {
    return false;
  }
  if (!ctx.explicitReport) {
    return true;
  }
  return (
    typeof owner.reportPath === 'string' &&
    owner.reportPath !== '' &&
    Boolean(ctx.reportPath) &&
    canonicalPath(ctx.reportPath) === canonicalPath(owner.reportPath)
  );
}

function finishReportWrite(ctx, exitCode) {
  if (ctx.dryRun && !ctx.explicitReport) {
    return exitCode;
  }
  if (shouldSkipReportWriteForLiveLock(ctx)) {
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
    const ctx = createContext(options, kernel, startedAt, startedPerf);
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
    try {
      let exitCode = await executeIntegration(ctx, options);
      ctx.report.timings.totalMs = Math.round(performance.now() - startedPerf);
      ctx.report.finishedAt = new Date().toISOString();
      ctx.report.exitCode = exitCode;
      exitCode = finishReportWrite(ctx, exitCode);
      printReport(ctx, kernel, options);
      return exitCode;
    } finally {
      // Release the worktree lock only after the final report write above,
      // so a waiting second run cannot have its report clobbered; this
      // finally also covers unexpected throws from execute/report/print.
      releaseLock(ctx.worktreeLock);
    }
  } finally {
    removeSignalHandlers();
  }
}

process.exitCode = await main(process.argv.slice(2));
