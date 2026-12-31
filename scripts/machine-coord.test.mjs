import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(scriptsDir);
const script = path.join(scriptsDir, 'machine-coord.mjs');
const tempRoots = [];

function makeTempRoot(prefix = 'machine-coord-test-') {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

after(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// Never let ambient IntentMeans/OpenClinXR slot or lock-root environment
// leak into these tests: every invocation gets an isolated lock root. Git
// variables inherited from a hook would redirect fixture commands into the
// repository being committed to, so drop those too.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('GIT_') ||
      key === 'INTENTMEANS_LOCK_ROOT' ||
      key === 'INTENTMEANS_PROTECTED_WORKTREES_FILE' ||
      key === 'OPENCLINXR_LOCK_ROOT' ||
      key === 'INTENTMEANS_QUIESCE_HELD' ||
      key === 'OPENCLINXR_HEAVY_SLOT_HELD' ||
      key.startsWith('INTENTMEANS_SLOT') ||
      key.startsWith('OPENCLINXR_SLOT') ||
      key.startsWith('INTENTMEANS_SLOTS_') ||
      key.startsWith('OPENCLINXR_SLOTS_')
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

function runScript(args, options = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
    timeout: options.timeout ?? 30_000,
    env: cleanEnv(options.env),
  });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

function runOk(args, options = {}) {
  const result = runScript(args, options);
  assert.equal(
    result.code,
    0,
    `expected success for machine-coord ${args.join(' ')}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

function runJson(args, options = {}) {
  const separator = args.indexOf('--');
  const withJson =
    separator === -1
      ? [...args, '--json']
      : [...args.slice(0, separator), '--json', ...args.slice(separator)];
  const result = runOk(withJson, options);
  return JSON.parse(result.stdout);
}

function spawnScriptAsync(args) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: repoRoot,
    env: cleanEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, result, stdout: () => stdout, stderr: () => stderr };
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate, description) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(10);
  }
  assert.fail(`timed out waiting for ${description}`);
}

function appendScript(logFile, startLabel, endLabel, holdMs) {
  return [
    "const fs = require('node:fs');",
    `const log = ${JSON.stringify(logFile)};`,
    `fs.appendFileSync(log, ${JSON.stringify(`${startLabel}\n`)});`,
    `setTimeout(() => { fs.appendFileSync(log, ${JSON.stringify(`${endLabel}\n`)}); }, ${holdMs});`,
  ].join('');
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...cleanEnv(),
      GIT_AUTHOR_NAME: 'Machine Coord Test',
      GIT_AUTHOR_EMAIL: 'machine-coord@example.invalid',
      GIT_COMMITTER_NAME: 'Machine Coord Test',
      GIT_COMMITTER_EMAIL: 'machine-coord@example.invalid',
    },
  });
}

function normalizeTmpPath(input) {
  return input.startsWith('/private/') ? input.slice('/private'.length) : input;
}

function entryNamed(report, name) {
  const entries = report.results ?? report.entries ?? [];
  const found = entries.find((entry) => path.basename(entry.path) === name);
  assert.ok(
    found,
    `expected a cleanup entry for ${name}; saw ${entries.map((entry) => entry.path).join(', ')}`,
  );
  return found;
}

describe('machine-coord CLI', () => {
  test('status --json reports an isolated lock root, pools, and capacity', () => {
    const base = makeTempRoot();
    const locks = path.join(base, 'locks');
    const status = runJson(['status', '--lock-root', locks]);
    assert.equal(status.root, locks);
    assert.equal(status.interopOpenClinXR, true);
    assert.equal(status.quiesce, null);
    const heavy = status.pools.find((pool) => pool.pool === 'heavy');
    assert.deepEqual(
      { size: heavy.size, active: heavy.active, waiting: heavy.waiting },
      { size: 2, active: 0, waiting: 0 },
    );
    const browser = status.pools.find((pool) => pool.pool === 'browser-capture');
    assert.equal(browser.size, 1);
    assert.equal(status.capacity.quiesced, false);
    assert.equal(status.capacity.activeSlots, 0);
    assert.ok(status.capacity.cpuCount >= 1);
    assert.ok(status.capacity.totalMemMb > 0);
    assert.ok(status.capacity.pools.some((pool) => pool.pool === 'heavy'));

    const human = runOk(['status', '--lock-root', locks, '--no-openclinxr-interop']);
    assert.match(human.stdout, /quiesce: none/);
    assert.match(human.stdout, /heavy: size=2 active=0 waiting=0/);
  });

  test('run --pool heavy propagates the child exit code and slot env', () => {
    const base = makeTempRoot();
    const locks = path.join(base, 'locks');

    const human = runOk([
      'run',
      '--pool',
      'heavy',
      '--label',
      'e2e-hello',
      '--lock-root',
      locks,
      '--',
      process.execPath,
      '-e',
      "process.stdout.write('hello-run\\n')",
    ]);
    assert.equal(human.stdout, 'hello-run\n');

    const json = runJson([
      'run',
      '--pool',
      'heavy',
      '--label',
      'e2e-env',
      '--lock-root',
      locks,
      '--',
      process.execPath,
      '-e',
      "process.stdout.write([process.env.INTENTMEANS_SLOT_HELD_HEAVY, process.env.OPENCLINXR_HEAVY_SLOT_HELD].join('|'))",
    ]);
    assert.equal(json.ok, true);
    assert.equal(json.pool, 'heavy');
    assert.equal(json.label, 'e2e-env');
    assert.equal(json.exitCode, 0);
    assert.equal(json.stdout, '1|1');
    assert.equal(json.quiesced, false);

    const failed = runScript([
      'run',
      '--pool',
      'heavy',
      '--lock-root',
      locks,
      '--',
      process.execPath,
      '-e',
      'process.exit(3)',
    ]);
    assert.equal(failed.code, 3, `stdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`);

    const after = runJson(['status', '--lock-root', locks]);
    assert.equal(after.capacity.activeSlots, 0);
  });

  test('run serializes concurrent contenders on a size-1 pool and times out cleanly', async () => {
    const base = makeTempRoot();
    const locks = path.join(base, 'locks');
    const logFile = path.join(base, 'order.log');

    // A contender that cannot get the only browser-capture slot within
    // --timeout-ms fails with a JSON error and never runs its command.
    const holder = spawnScriptAsync([
      'run',
      '--pool',
      'browser-capture',
      '--label',
      'holder',
      '--lock-root',
      locks,
      '--',
      process.execPath,
      '-e',
      appendScript(logFile, 'start:holder', 'end:holder', 1200),
    ]);
    await waitFor(
      () => existsSync(logFile) && readFileSync(logFile, 'utf8').includes('start:holder'),
      'holder to start',
    );
    const timedOut = runScript([
      'run',
      '--pool',
      'browser-capture',
      '--label',
      'blocked',
      '--timeout-ms',
      '150',
      '--lock-root',
      locks,
      '--json',
      '--',
      process.execPath,
      '-e',
      appendScript(logFile, 'start:blocked', 'end:blocked', 1),
    ]);
    assert.equal(timedOut.code, 1, `stdout:\n${timedOut.stdout}\nstderr:\n${timedOut.stderr}`);
    const timeoutError = JSON.parse(timedOut.stdout);
    assert.equal(timeoutError.ok, false);
    assert.equal(timeoutError.pool, 'browser-capture');
    assert.equal(timeoutError.timeoutMs, 150);
    assert.ok(timeoutError.waitedMs >= 150);
    assert.equal((await holder.result).code, 0);
    assert.doesNotMatch(readFileSync(logFile, 'utf8'), /blocked/);

    // Two concurrent runs are serialized FIFO: the second command body
    // only starts after the first one has fully ended.
    rmSync(logFile, { force: true });
    const first = spawnScriptAsync([
      'run',
      '--pool',
      'browser-capture',
      '--label',
      'first',
      '--lock-root',
      locks,
      '--',
      process.execPath,
      '-e',
      appendScript(logFile, 'start:first', 'end:first', 250),
    ]);
    await waitFor(
      () => existsSync(logFile) && readFileSync(logFile, 'utf8').includes('start:first'),
      'first to start',
    );
    const second = spawnScriptAsync([
      'run',
      '--pool',
      'browser-capture',
      '--label',
      'second',
      '--timeout-ms',
      '10000',
      '--lock-root',
      locks,
      '--json',
      '--',
      process.execPath,
      '-e',
      appendScript(logFile, 'start:second', 'end:second', 1),
    ]);
    assert.equal((await first.result).code, 0);
    assert.equal((await second.result).code, 0);
    assert.equal(JSON.parse(second.stdout()).exitCode, 0);
    const lines = readFileSync(logFile, 'utf8').trim().split('\n');
    assert.deepEqual(lines, ['start:first', 'end:first', 'start:second', 'end:second']);
  });

  test('quiesce --json runs in the still state and drains running jobs first', async () => {
    const base = makeTempRoot();
    const locks = path.join(base, 'locks');

    const basic = runJson([
      'quiesce',
      '--label',
      'e2e-quiesce',
      '--drain-timeout-ms',
      '5000',
      '--lock-root',
      locks,
      '--',
      process.execPath,
      '-e',
      "process.stdout.write(process.env.INTENTMEANS_QUIESCE_HELD ? 'present' : 'missing')",
    ]);
    assert.equal(basic.ok, true);
    assert.equal(basic.label, 'e2e-quiesce');
    assert.equal(basic.quiesced, true);
    assert.equal(basic.exitCode, 0);
    assert.equal(basic.stdout, 'present');
    assert.ok(basic.pools.includes('heavy'));
    assert.ok(basic.pools.includes('browser-capture'));

    const afterBasic = runJson(['status', '--lock-root', locks]);
    assert.equal(afterBasic.quiesce, null);
    assert.equal(afterBasic.capacity.activeSlots, 0);

    // A running job must finish before the quiesced command starts.
    const logFile = path.join(base, 'quiesce-order.log');
    const running = spawnScriptAsync([
      'run',
      '--pool',
      'browser-capture',
      '--label',
      'drain-me',
      '--lock-root',
      locks,
      '--',
      process.execPath,
      '-e',
      appendScript(logFile, 'start:job', 'end:job', 300),
    ]);
    await waitFor(
      () => existsSync(logFile) && readFileSync(logFile, 'utf8').includes('start:job'),
      'job to start',
    );
    const quiesceScript = [
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(logFile)}, 'quiesce-child\\n');`,
    ].join('');
    const quiesced = spawnScriptAsync([
      'quiesce',
      '--label',
      'e2e-drain',
      '--drain-timeout-ms',
      '10000',
      '--lock-root',
      locks,
      '--json',
      '--',
      process.execPath,
      '-e',
      quiesceScript,
    ]);
    assert.equal((await running.result).code, 0);
    assert.equal((await quiesced.result).code, 0);
    assert.equal(JSON.parse(quiesced.stdout()).exitCode, 0);
    const lines = readFileSync(logFile, 'utf8').trim().split('\n');
    assert.deepEqual(lines, ['start:job', 'end:job', 'quiesce-child']);
  });

  test('cleanup is a dry run by default and --apply removes only after a verified backup', () => {
    const base = makeTempRoot();
    const main = path.join(base, 'main');
    const remote = path.join(base, 'remote.git');
    const managed = path.join(base, 'managed');
    const backups = path.join(base, 'backups');
    const locks = path.join(base, 'locks');
    mkdirSync(main, { recursive: true });
    mkdirSync(managed, { recursive: true });
    git(main, ['init', '-b', 'main']);
    git(main, ['config', 'user.email', 'machine-coord@example.invalid']);
    git(main, ['config', 'user.name', 'Machine Coord Test']);
    writeFileSync(path.join(main, '.gitignore'), '*.glb\nnode_modules/\n', 'utf8');
    writeFileSync(path.join(main, 'a.txt'), 'a-one\n', 'utf8');
    writeFileSync(path.join(main, 'b.txt'), 'b-one\n', 'utf8');
    git(main, ['add', '.']);
    git(main, ['commit', '-m', 'initial']);
    git(base, ['init', '--bare', remote]);
    git(main, ['remote', 'add', 'origin', remote]);
    git(main, ['push', '-u', 'origin', 'main']);

    const worktree = path.join(managed, 'dirty-wt');
    git(main, ['worktree', 'add', '-b', 'feature-e2e', worktree, 'HEAD']);
    writeFileSync(path.join(worktree, 'feature.txt'), 'feature commit\n', 'utf8');
    git(worktree, ['add', 'feature.txt']);
    git(worktree, ['commit', '-m', 'feature work']);
    writeFileSync(path.join(worktree, 'a.txt'), 'a-staged\n', 'utf8');
    git(worktree, ['add', 'a.txt']);
    writeFileSync(path.join(worktree, 'b.txt'), 'b-unstaged\n', 'utf8');
    const glbBytes = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x00, 0x01, 0x02, 0x03, 0xff]);
    mkdirSync(path.join(worktree, 'assets'), { recursive: true });
    writeFileSync(path.join(worktree, 'assets', 'model.glb'), glbBytes);
    mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
    writeFileSync(path.join(worktree, 'node_modules', 'cache.txt'), '12345', 'utf8');

    const cleanupArgs = [
      'cleanup',
      '--root',
      managed,
      '--protect',
      path.join(base, 'never-a'),
      path.join(base, 'never-b'),
      '--protected-file',
      path.join(base, 'protected-worktrees.json'),
      '--backup-root',
      backups,
      '--min-age-hours',
      '0',
      '--lock-root',
      locks,
    ];

    const dry = runJson(cleanupArgs);
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.managedRoots, [managed]);
    const dryEntry = entryNamed(dry, 'dirty-wt');
    assert.equal(normalizeTmpPath(dryEntry.path).endsWith('/dirty-wt'), true);
    assert.equal(dryEntry.classification, 'removable-after-backup');
    assert.equal(dryEntry.removed, false);
    assert.notEqual(dryEntry.backupVerified, true);
    assert.equal(existsSync(worktree), true);
    assert.equal(existsSync(backups), false);

    const applied = runJson([...cleanupArgs, '--apply']);
    assert.equal(applied.dryRun, false);
    const entry = entryNamed(applied, 'dirty-wt');
    assert.equal(entry.classification, 'removable-after-backup');
    assert.equal(entry.backupVerified, true);
    assert.equal(entry.removed, true);
    assert.equal(entry.removedCount ?? applied.removedCount, 1);
    assert.equal(existsSync(worktree), false);
    assert.ok(typeof entry.backupPath === 'string' && entry.backupPath.length > 0);

    const backupDir = entry.backupPath;
    assert.equal(existsSync(path.join(backupDir, 'repo.bundle')), true);
    assert.equal(existsSync(path.join(backupDir, 'manifest.json')), true);
    const patch = readFileSync(path.join(backupDir, 'uncommitted.patch'), 'utf8');
    assert.match(patch, /a-staged/);
    assert.match(patch, /b-unstaged/);
    const preserved = readFileSync(path.join(backupDir, 'preserved', 'assets', 'model.glb'));
    assert.equal(preserved.equals(glbBytes), true);
    const manifest = JSON.parse(readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
    assert.ok(manifest.files.length >= 3);
    assert.ok(manifest.files.some((file) => file.path === 'repo.bundle'));
    assert.ok(manifest.files.some((file) => file.path === 'preserved/assets/model.glb'));
  });

  test('protect add/list/remove persistently protects a worktree from cleanup', () => {
    const base = makeTempRoot();
    const main = path.join(base, 'main');
    const remote = path.join(base, 'remote.git');
    const managed = path.join(base, 'managed');
    const backups = path.join(base, 'backups');
    const locks = path.join(base, 'locks');
    const protectedFile = path.join(base, 'protected-worktrees.json');
    mkdirSync(main, { recursive: true });
    mkdirSync(managed, { recursive: true });
    git(main, ['init', '-b', 'main']);
    git(main, ['config', 'user.email', 'machine-coord@example.invalid']);
    git(main, ['config', 'user.name', 'Machine Coord Test']);
    writeFileSync(path.join(main, 'a.txt'), 'a-one\n', 'utf8');
    git(main, ['add', '.']);
    git(main, ['commit', '-m', 'initial']);
    git(base, ['init', '--bare', remote]);
    git(main, ['remote', 'add', 'origin', remote]);
    git(main, ['push', '-u', 'origin', 'main']);

    const keep = path.join(managed, 'keep-wt');
    git(main, ['worktree', 'add', '--detach', keep, 'HEAD']);
    const removable = path.join(managed, 'remove-wt');
    git(main, ['worktree', 'add', '--detach', removable, 'HEAD']);

    const added = runJson(['protect', 'add', keep, '--protected-file', protectedFile]);
    assert.equal(added.ok, true);
    assert.equal(added.action, 'add');
    assert.ok(
      added.paths.map((entry) => normalizeTmpPath(entry)).includes(normalizeTmpPath(keep)),
      `expected protected paths to include ${keep}; saw ${added.paths.join(', ')}`,
    );
    assert.equal(existsSync(protectedFile), true);

    const listed = runJson(['protect', 'list', '--protected-file', protectedFile]);
    assert.equal(listed.ok, true);
    assert.equal(listed.action, 'list');
    assert.ok(
      listed.paths.map((entry) => normalizeTmpPath(entry)).includes(normalizeTmpPath(keep)),
    );

    const humanList = runOk(['protect', 'list', '--protected-file', protectedFile]);
    assert.match(humanList.stdout, /keep-wt/);

    const cleanupArgs = [
      'cleanup',
      '--root',
      managed,
      '--protected-file',
      protectedFile,
      '--backup-root',
      backups,
      '--min-age-hours',
      '0',
      '--lock-root',
      locks,
    ];
    const dry = runJson(cleanupArgs);
    assert.equal(entryNamed(dry, 'keep-wt').classification, 'skip-protected');

    const applied = runJson([...cleanupArgs, '--apply']);
    assert.equal(entryNamed(applied, 'keep-wt').classification, 'skip-protected');
    assert.equal(entryNamed(applied, 'keep-wt').removed, false);
    assert.equal(existsSync(keep), true);
    assert.equal(entryNamed(applied, 'remove-wt').removed, true);
    assert.equal(existsSync(removable), false);

    const removed = runJson(['protect', 'remove', keep, '--protected-file', protectedFile]);
    assert.equal(removed.ok, true);
    assert.equal(removed.action, 'remove');
    assert.deepEqual(removed.paths, []);

    const listedAfterRemove = runJson(['protect', 'list', '--protected-file', protectedFile]);
    assert.deepEqual(listedAfterRemove.paths, []);

    const appliedAfterRemove = runJson([...cleanupArgs, '--apply']);
    assert.equal(entryNamed(appliedAfterRemove, 'keep-wt').removed, true);
    assert.equal(existsSync(keep), false);
  });

  test('snippet prints per-agent sections, validates --agent, and writes no global config', () => {
    const home = makeTempRoot('machine-coord-home-');
    const all = runOk(['snippet'], { env: { HOME: home } });
    for (const header of ['## Claude', '## Antigravity', '## Codex', '## OpenCode']) {
      assert.match(all.stdout, new RegExp(header.replace('##', '##')));
    }
    assert.match(all.stdout, /machine-coord\.mjs run --pool heavy/);
    assert.match(all.stdout, /machine-coord\.mjs quiesce/);
    assert.match(all.stdout, /machine-coord\.mjs status --json/);
    assert.match(all.stdout, /never modifies global agent configuration/);
    assert.deepEqual(readdirSync(home), []);

    const claudeOnly = runOk(['snippet', '--agent', 'claude'], { env: { HOME: home } });
    assert.match(claudeOnly.stdout, /## Claude/);
    assert.doesNotMatch(claudeOnly.stdout, /## Antigravity/);
    assert.doesNotMatch(claudeOnly.stdout, /## Codex/);
    assert.doesNotMatch(claudeOnly.stdout, /## OpenCode/);
    assert.deepEqual(readdirSync(home), []);

    const invalid = runScript(['snippet', '--agent', 'bogus']);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /Invalid --agent/);
  });
});
