import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { summarizeIntegrationReport } from '@intentmeans/kernel';
import { expect } from 'vitest';

export type IntegrationReport = Parameters<typeof summarizeIntegrationReport>[0];

const helpersDir = path.dirname(fileURLToPath(import.meta.url));
const repoRootFromHelper = path.resolve(helpersDir, '../../../..');

const INTEGRATE_SCRIPT = path.join(repoRootFromHelper, 'scripts/integrate-parallel.mjs');
export const COMBINE_SCRIPT = path.join(repoRootFromHelper, 'scripts/combine-insertions.mjs');

export const REGISTRY_BASE = [
  'export interface Registry {',
  '  base: string;',
  '}',
  "export const modeValue = 'base';",
  '',
].join('\n');

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

interface SpawnHandle {
  child: ChildProcess;
  done: Promise<RunResult>;
  stderr: () => string;
}

export interface Fixture {
  tmpRoot: string;
  repo: string;
  outside: string;
  hookLog: string;
  prepareLog: string;
  hookFailFlag: string;
  prepareScript: string;
  passTestScript: string;
  lockedTestScript: string;
  gitDir: string;
  baseSha: string;
}

const tmpRoots = new Set<string>();

// Every integrate-parallel child started through startIntegrate, until it
// exits. A test that times out or fails mid-assertion abandons its handle
// without awaiting it; cleanupTmpRoots uses this set to terminate the
// survivor (whose own signal handling also reaches the prepare/test
// grandchildren it spawned) instead of leaking it into later tests.
const activeIntegrateHandles = new Set<SpawnHandle>();

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (key.startsWith('GIT_') || key.startsWith('HUSKY')) {
      continue;
    }
    env[key] = value;
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  for (const [key, value] of Object.entries(extra)) {
    env[key] = value;
  }
  return env;
}

function spawnCapture(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): SpawnHandle {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? cleanEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<RunResult>((resolve) => {
    child.on('error', (error) => {
      stderr += `${error.message}\n`;
    });
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done, stderr: () => stderr };
}

function runCapture(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<RunResult> {
  return spawnCapture(command, args, options).done;
}

export function startIntegrate(
  repo: string,
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): SpawnHandle {
  const handle = spawnCapture(process.execPath, [INTEGRATE_SCRIPT, ...args], {
    cwd: repo,
    env: cleanEnv(extraEnv),
  });
  activeIntegrateHandles.add(handle);
  const cleanup = (): void => {
    activeIntegrateHandles.delete(handle);
  };
  void handle.done.then(cleanup, cleanup);
  return handle;
}

export function runIntegrate(
  repo: string,
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): Promise<RunResult> {
  return startIntegrate(repo, args, extraEnv).done;
}

export function runScript(
  scriptPath: string,
  args: readonly string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<RunResult> {
  return runCapture(process.execPath, [scriptPath, ...args], {
    cwd,
    env: cleanEnv(extraEnv),
  });
}

function syncResult(
  command: string,
  args: readonly string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv(),
  });
  if (result.error) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function commandText(command: string, args: readonly string[], cwd: string): string {
  const result = syncResult(command, args, cwd);
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${String(result.status)}): ${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout;
}

export function gitText(repo: string, args: readonly string[]): string {
  return commandText('git', ['-C', repo, ...args], repo).trim();
}

export function gitResult(
  repo: string,
  args: readonly string[],
): { code: number | null; stdout: string; stderr: string } {
  const result = syncResult('git', ['-C', repo, ...args], repo);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 10000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(50);
  }
  if (await predicate()) {
    return;
  }
  throw new Error(`Timed out waiting for ${description}`);
}

// Poll until the pid file parses as a valid positive integer. Observing the
// file with existsSync alone can fire before the writer's bytes are
// readable (or mid-write for a non-atomic writer), yielding an empty or
// torn read and a NaN pid; well-behaved writers also write-then-rename.
export async function waitForPidFile(
  pidFile: string,
  description: string,
  timeoutMs = 30000,
): Promise<number> {
  let pid = 0;
  await waitFor(
    () => {
      try {
        const text = readFileSync(pidFile, 'utf8').trim();
        const parsed = /^\d+$/.test(text) ? Number.parseInt(text, 10) : Number.NaN;
        if (Number.isInteger(parsed) && parsed > 0) {
          pid = parsed;
          return true;
        }
      } catch {
        // The pid file has not been created yet.
      }
      return false;
    },
    description,
    timeoutMs,
  );
  return pid;
}

export function writeTextFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

export function writeRepoFile(repo: string, relativePath: string, content: string): void {
  writeTextFile(path.join(repo, relativePath), content);
}

export function readRepoFile(repo: string, relativePath: string): string {
  return readFileSync(path.join(repo, relativePath), 'utf8');
}

export function writeNodeScript(dir: string, name: string, body: string): string {
  const scriptPath = path.join(dir, name);
  writeTextFile(scriptPath, body);
  return scriptPath;
}

export function nodeCommand(scriptPath: string): string {
  return `'${process.execPath}' '${scriptPath}'`;
}

export function countLines(filePath: string): number {
  if (!existsSync(filePath)) {
    return 0;
  }
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '').length;
}

export function parseReport(stdout: string): IntegrationReport {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf('{');
  if (start < 0) {
    throw new Error(`Expected a JSON report on stdout, got: ${stdout}`);
  }
  return JSON.parse(trimmed.slice(start)) as IntegrationReport;
}

export function readReportFile(reportPath: string): IntegrationReport {
  return JSON.parse(readFileSync(reportPath, 'utf8')) as IntegrationReport;
}

function signalIntegrateChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (typeof child.pid === 'number') {
    try {
      // The child's process group first when it leads one. Its prepare/test
      // grandchildren run in their own groups, though, and are reached by
      // the integrator's own signal handling rather than from here.
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Not a group leader (the usual case here) or the group is gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The child may already have exited.
  }
}

function isIntegrateChildRunning(handle: SpawnHandle): boolean {
  return handle.child.exitCode === null && handle.child.signalCode === null;
}

async function terminateIntegrateHandle(handle: SpawnHandle): Promise<void> {
  if (!isIntegrateChildRunning(handle)) {
    return;
  }
  // SIGTERM first: the integrator forwards it to its active prepare/test
  // process groups, restores repository state, and exits 143. SIGKILL is
  // only the fallback for an integrator that ignores the interrupt.
  signalIntegrateChild(handle.child, 'SIGTERM');
  const exited = await Promise.race([handle.done.then(() => true), sleep(5000).then(() => false)]);
  if (exited || !isIntegrateChildRunning(handle)) {
    return;
  }
  signalIntegrateChild(handle.child, 'SIGKILL');
  await Promise.race([handle.done, sleep(5000)]);
}

export async function cleanupTmpRoots(): Promise<void> {
  // Terminate any integrate child a timed-out or failed test left running
  // before deleting its tmp root out from under it.
  const handles = [...activeIntegrateHandles];
  activeIntegrateHandles.clear();
  await Promise.all(handles.map((handle) => terminateIntegrateHandle(handle)));
  const roots = [...tmpRoots];
  tmpRoots.clear();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
}

export function sharedContent(overrides: Record<number, string> = {}): string {
  const lines: string[] = [];
  for (let index = 0; index < 18; index += 1) {
    lines.push(`  '${overrides[index] ?? `value-${index}`}',`);
  }
  return `export const sharedValues = [\n${lines.join('\n')}\n];\n`;
}

function hookScriptBody(hookLog: string, hookFailFlag: string): string {
  const lines = [
    '#!/usr/bin/env node',
    "import { spawnSync } from 'node:child_process';",
    "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(hookLog)}, new Date().toISOString() + '\\n');`,
    `if (existsSync(${JSON.stringify(hookFailFlag)})) {`,
    "  process.stderr.write('pre-commit hook failed (fail flag present)\\n');",
    '  process.exit(1);',
    '}',
    "const ls = spawnSync('git', ['ls-files', '--cached', '-z'], { encoding: 'utf8' });",
    'if (ls.status !== 0) {',
    "  process.stderr.write('hook could not list index: ' + (ls.stderr ?? '') + '\\n');",
    '  process.exit(1);',
    '}',
    "const expected = String(ls.stdout ?? '')",
    "  .split('\\0')",
    '  .filter(Boolean)',
    "  .filter((name) => name.startsWith('src/') && name.endsWith('.feature'))",
    '  .sort();',
    "if (!existsSync('generated/registry.txt')) {",
    "  process.stderr.write('generated/registry.txt is missing\\n');",
    '  process.exit(1);',
    '}',
    "const actual = readFileSync('generated/registry.txt', 'utf8')",
    "  .split('\\n')",
    '  .map((line) => line.trim())',
    '  .filter(Boolean)',
    '  .sort();',
    "if (actual.join('\\n') !== expected.join('\\n')) {",
    "  process.stderr.write('generated/registry.txt is stale\\n');",
    "  process.stderr.write('expected:\\n' + expected.join('\\n') + '\\n');",
    "  process.stderr.write('actual:\\n' + actual.join('\\n') + '\\n');",
    '  process.exit(1);',
    '}',
  ];
  return `${lines.join('\n')}\n`;
}

function prepareScriptBody(prepareLog: string): string {
  const lines = [
    "import { spawnSync } from 'node:child_process';",
    "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    `appendFileSync(${JSON.stringify(prepareLog)}, new Date().toISOString() + '\\n');`,
    "const ls = spawnSync('git', ['ls-files', '--cached', '-z'], { encoding: 'utf8' });",
    'if (ls.status !== 0) {',
    "  process.stderr.write('prepare could not list index: ' + (ls.stderr ?? '') + '\\n');",
    '  process.exit(1);',
    '}',
    "const files = String(ls.stdout ?? '')",
    "  .split('\\0')",
    '  .filter(Boolean)',
    "  .filter((name) => name.startsWith('src/') && name.endsWith('.feature'))",
    '  .sort();',
    "mkdirSync(path.join(process.cwd(), 'generated'), { recursive: true });",
    'writeFileSync(',
    "  path.join(process.cwd(), 'generated', 'registry.txt'),",
    "  files.length > 0 ? files.join('\\n') + '\\n' : '',",
    ');',
    'process.exit(0);',
  ];
  return `${lines.join('\n')}\n`;
}

function passTestScriptBody(): string {
  return `${["console.log('Tests  3 passed (3)');"].join('\n')}\n`;
}

function lockedTestScriptBody(): string {
  const lines = [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "const lockPath = process.env.TEST_LOCK_PATH ?? '';",
    "const marker = process.env.TEST_LOCK_MARKER ?? '';",
    "const ownerPath = lockPath === '' ? '' : path.join(lockPath, 'owner.json');",
    "if (ownerPath === '' || !existsSync(ownerPath)) {",
    "  console.log('Tests  3 passed (3)');",
    "  process.stderr.write('lock owner.json missing during test run\\n');",
    '  process.exit(3);',
    '}',
    "if (marker !== '') {",
    "  writeFileSync(marker, 'owner-present\\n');",
    '}',
    "console.log('Tests  3 passed (3)');",
  ];
  return `${lines.join('\n')}\n`;
}

function runPrepareScript(fixture: Fixture): void {
  commandText(process.execPath, [fixture.prepareScript], fixture.repo);
}

export async function createFixture(): Promise<Fixture> {
  const created = await mkdtemp(path.join(tmpdir(), 'intentmeans-parallel-'));
  const tmpRoot = realpathSync(created);
  tmpRoots.add(tmpRoot);
  const repo = path.join(tmpRoot, 'repo');
  const outside = path.join(tmpRoot, 'outside');
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside, { recursive: true });

  const hookLog = path.join(outside, 'hook.log');
  const prepareLog = path.join(outside, 'prepare.log');
  const hookFailFlag = path.join(outside, 'hook-fail.flag');
  const prepareScript = writeNodeScript(outside, 'prepare.mjs', prepareScriptBody(prepareLog));
  const passTestScript = writeNodeScript(outside, 'test-pass.mjs', passTestScriptBody());
  const lockedTestScript = writeNodeScript(outside, 'test-locked.mjs', lockedTestScriptBody());

  gitText(repo, ['init', '-b', 'main']);
  gitText(repo, ['config', 'user.name', 'IntentMeans Test']);
  gitText(repo, ['config', 'user.email', 'test@example.invalid']);
  gitText(repo, ['config', 'commit.gpgsign', 'false']);

  writeRepoFile(repo, 'src/registry.ts', REGISTRY_BASE);
  writeRepoFile(repo, 'src/shared.ts', sharedContent());
  writeRepoFile(repo, 'src/base.feature', 'Feature: base\n');
  writeRepoFile(repo, '.gitignore', 'generated/\n');
  gitText(repo, ['add', '-A']);
  gitText(repo, ['commit', '-m', 'base']);

  writeRepoFile(repo, '.githooks/pre-commit', hookScriptBody(hookLog, hookFailFlag));
  chmodSync(path.join(repo, '.githooks/pre-commit'), 0o755);
  gitText(repo, ['config', 'core.hooksPath', '.githooks']);
  runPrepareScript({
    tmpRoot,
    repo,
    outside,
    hookLog,
    prepareLog,
    hookFailFlag,
    prepareScript,
    passTestScript,
    lockedTestScript,
    gitDir: '',
    baseSha: '',
  });
  gitText(repo, ['add', '.githooks/pre-commit']);
  gitText(repo, ['commit', '-m', 'add generated registry hook']);

  const baseSha = gitText(repo, ['rev-parse', 'HEAD']);
  const gitDir = path.resolve(
    repo,
    gitText(repo, ['rev-parse', '--path-format=absolute', '--git-dir']),
  );
  return {
    tmpRoot,
    repo,
    outside,
    hookLog,
    prepareLog,
    hookFailFlag,
    prepareScript,
    passTestScript,
    lockedTestScript,
    gitDir,
    baseSha,
  };
}

export function createBranch(
  fixture: Fixture,
  name: string,
  files: Record<string, string>,
  removals: string[] = [],
): string {
  gitText(fixture.repo, ['checkout', 'main']);
  gitText(fixture.repo, ['checkout', '-b', name, fixture.baseSha]);
  for (const [relativePath, content] of Object.entries(files)) {
    writeRepoFile(fixture.repo, relativePath, content);
  }
  for (const relativePath of removals) {
    rmSync(path.join(fixture.repo, relativePath), { force: true });
  }
  gitText(fixture.repo, ['add', '-A']);
  runPrepareScript(fixture);
  gitText(fixture.repo, ['commit', '-m', `branch ${name}`]);
  const sha = gitText(fixture.repo, ['rev-parse', 'HEAD']);
  gitText(fixture.repo, ['checkout', 'main']);
  return sha;
}

export function advanceMain(
  fixture: Fixture,
  files: Record<string, string>,
  message = 'advance main',
): string {
  gitText(fixture.repo, ['checkout', 'main']);
  for (const [relativePath, content] of Object.entries(files)) {
    writeRepoFile(fixture.repo, relativePath, content);
  }
  gitText(fixture.repo, ['add', '-A']);
  runPrepareScript(fixture);
  gitText(fixture.repo, ['commit', '-m', message]);
  return gitText(fixture.repo, ['rev-parse', 'HEAD']);
}

export function assertRun(result: RunResult, expectedCode: number): void {
  if (result.code !== expectedCode) {
    throw new Error(
      `Expected exit ${expectedCode}, got ${String(result.code)} (signal ${String(result.signal)})\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
    );
  }
}

export function assertTimings(report: IntegrationReport): void {
  for (const value of Object.values(report.timings)) {
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
}

export function headSha(repo: string): string {
  return gitText(repo, ['rev-parse', 'HEAD']);
}

export function parentCount(repo: string, ref = 'HEAD'): number {
  const line = gitText(repo, ['rev-list', '--parents', '-n', '1', ref]);
  return line === '' ? 0 : line.split(/\s+/).length - 1;
}

export function commitMessage(repo: string, ref = 'HEAD'): string {
  return gitText(repo, ['log', '-1', '--format=%B', ref]);
}

export function statusPorcelain(repo: string): string {
  return gitText(repo, ['status', '--porcelain=v1', '--untracked-files=all']);
}

export function stagedNames(repo: string): string[] {
  const text = gitText(repo, ['diff', '--cached', '--name-only']);
  return text === '' ? [] : text.split('\n').filter(Boolean);
}

export function unmergedNames(repo: string): string {
  return gitText(repo, ['ls-files', '-u']);
}

export function testPassCommand(fixture: Fixture): string {
  return nodeCommand(fixture.passTestScript);
}

export function lockedTestCommand(fixture: Fixture): string {
  return nodeCommand(fixture.lockedTestScript);
}

export function regenerateCommand(fixture: Fixture): string {
  return nodeCommand(fixture.prepareScript);
}

export interface StandardSetup {
  names: string[];
  tips: Record<string, string>;
  beforeSha: string;
}

export function createStandardBranches(fixture: Fixture): StandardSetup {
  const specs: { name: string; index: number }[] = [
    { name: 'feat-one', index: 0 },
    { name: 'feat-two', index: 7 },
    { name: 'feat-three', index: 14 },
  ];
  const tips: Record<string, string> = {};
  for (const spec of specs) {
    tips[spec.name] = createBranch(fixture, spec.name, {
      [`src/${spec.name}.feature`]: `Feature: ${spec.name}\n`,
      'src/shared.ts': sharedContent({ [spec.index]: `branch-${spec.index}` }),
    });
  }
  const beforeSha = advanceMain(fixture, {
    'src/advance.ts': 'export const advanced = true;\n',
  });
  return { names: specs.map((spec) => spec.name), tips, beforeSha };
}

export function createOneBranch(fixture: Fixture, name = 'solo-branch'): StandardSetup {
  const tips: Record<string, string> = {
    [name]: createBranch(fixture, name, {
      [`src/${name}.feature`]: `Feature: ${name}\n`,
      'src/shared.ts': sharedContent({ 3: 'solo-value' }),
    }),
  };
  const beforeSha = advanceMain(fixture, {
    'src/advance.ts': 'export const advanced = true;\n',
  });
  return { names: [name], tips, beforeSha };
}

export function insertionRegistry(member: string): string {
  return [
    'export interface Registry {',
    '  base: string;',
    `  ${member}`,
    '}',
    "export const modeValue = 'base';",
    '',
  ].join('\n');
}

export function registryWithMode(value: string): string {
  return REGISTRY_BASE.replace("'base'", `'${value}'`);
}

export function trailersIn(message: string): string[] {
  return message
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('Integrated-Ref:'));
}

const GIT_BIN =
  ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git', '/bin/git'].find((candidate) =>
    existsSync(candidate),
  ) ?? '/usr/bin/git';

export function parseTrailersWithGit(message: string): string[] {
  const result = spawnSync(GIT_BIN, ['interpret-trailers', '--parse'], {
    input: message,
    encoding: 'utf8',
    env: cleanEnv(),
  });
  if (result.status !== 0) {
    throw new Error(`git interpret-trailers failed: ${result.stderr}`);
  }
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}
