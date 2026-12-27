import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'integrate-parallel.mjs',
);
const tmpRoots = new Set();

after(async () => {
  const roots = [...tmpRoots];
  tmpRoots.clear();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

function cleanEnv(extra = {}) {
  const env = {};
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
  return { ...env, ...extra };
}

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: cleanEnv(),
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (${String(result.status)}): ${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  }
  return (result.stdout ?? '').trim();
}

function writeRepoFile(repo, relativePath, content) {
  const target = path.join(repo, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

function writeTextFile(target, content) {
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

function runCli(repo, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: repo,
      env: cleanEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function parseReport(stdout) {
  const start = stdout.indexOf('{');
  assert.notEqual(start, -1, `expected a JSON report on stdout, got:\n${stdout}`);
  return JSON.parse(stdout.slice(start));
}

function unreachableFiles(report) {
  return (report.reachability?.unreachable_files ?? []).map((finding) =>
    typeof finding === 'string' ? finding : finding.file,
  );
}

function testLogLines(fixture) {
  if (!existsSync(fixture.testLog)) {
    return 0;
  }
  return readFileSync(fixture.testLog, 'utf8').split('\n').filter(Boolean).length;
}

function nodeCommand(scriptPath) {
  return `'${process.execPath}' '${scriptPath}'`;
}

function baseManifest(overrides = {}) {
  return {
    schema_version: 1,
    project_id: 'prj_demo',
    repo_slug: 'acme/demo',
    workflow_mode: 'pr_gated',
    ...overrides,
  };
}

const FEATURE_CONTENT = 'export const feature = true;\n';
const MAIN_WIRED_CONTENT =
  "import { feature } from './feature.ts';\nexport const main = feature;\n";

async function createFixture(options = {}) {
  const created = await mkdtemp(path.join(tmpdir(), 'intentmeans-reachability-'));
  const tmpRoot = realpathSync(created);
  tmpRoots.add(tmpRoot);
  const repo = path.join(tmpRoot, 'repo');
  const outside = path.join(tmpRoot, 'outside');
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside, { recursive: true });

  const testLog = path.join(outside, 'test.log');
  const passScript = path.join(outside, 'test-pass.mjs');
  const failScript = path.join(outside, 'test-fail.mjs');
  writeTextFile(
    passScript,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(testLog)}, 'ran\\n');\nconsole.log('Tests  3 passed (3)');\n`,
  );
  writeTextFile(
    failScript,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(testLog)}, 'ran\\n');\nconsole.log('Tests  3 passed (3)');\nprocess.exit(1);\n`,
  );
  const testCommand = nodeCommand(passScript);
  const failCommand = nodeCommand(failScript);

  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'IntentMeans Test']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);

  writeRepoFile(repo, 'src/main.ts', 'export const main = true;\n');
  writeRepoFile(
    repo,
    'src/second.ts',
    "import { feature } from './feature.ts';\nexport const second = feature;\n",
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);

  if (options.manifest) {
    const manifest =
      typeof options.manifest === 'function'
        ? options.manifest({ testCommand, failCommand })
        : options.manifest;
    writeRepoFile(repo, 'intentmeans.json', `${JSON.stringify(manifest, null, 2)}\n`);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'manifest']);
  }

  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const gitDir = path.resolve(
    repo,
    git(repo, ['rev-parse', '--path-format=absolute', '--git-dir']),
  );
  return {
    tmpRoot,
    repo,
    outside,
    testLog,
    passScript,
    failScript,
    testCommand,
    failCommand,
    baseSha,
    gitDir,
  };
}

function createBranch(fixture, name, files) {
  git(fixture.repo, ['checkout', 'main']);
  git(fixture.repo, ['checkout', '-b', name, fixture.baseSha]);
  for (const [relativePath, content] of Object.entries(files)) {
    writeRepoFile(fixture.repo, relativePath, content);
  }
  git(fixture.repo, ['add', '-A']);
  git(fixture.repo, ['commit', '-m', `branch ${name}`]);
  const sha = git(fixture.repo, ['rev-parse', 'HEAD']);
  git(fixture.repo, ['checkout', 'main']);
  return sha;
}

// Suite-level concurrency: each test owns its repo, and the CLI runs are
// child processes, so a few at a time keeps the suite quick.
describe('integrate-parallel evidence and reachability', { concurrency: 4 }, () => {
  test('backwards compatibility: no new keys or warnings without the new flags or fields', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.status, 'success');
    assert.equal(Object.hasOwn(report, 'evidence'), false);
    assert.equal(Object.hasOwn(report, 'reachability'), false);
    assert.equal(result.stderr.includes('Warning: reachability'), false, result.stderr);
    assert.equal(result.stderr.includes('only unit-level evidence'), false, result.stderr);
  });

  test('warn mode reports an unwired lane file and still runs the full test', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/main.ts',
      '--reachability',
      'warn',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.reachability?.checked, true);
    assert.ok(unreachableFiles(report).includes('src/feature.ts'));
    assert.ok(
      result.stderr.includes(
        'Warning: reachability: src/feature.ts is not reachable from any entrypoint (src/main.ts); it may never run in the live application',
      ),
      result.stderr,
    );
    assert.equal(testLogLines(fixture), 1);
  });

  test('block mode (batch) exits 1 at reachability-check and does not run the test command', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/main.ts',
      '--reachability',
      'block',
    ]);
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.stage, 'reachability-check');
    assert.equal(report.status, 'failed');
    assert.ok(unreachableFiles(report).includes('src/feature.ts'));
    assert.ok(
      (report.recoveryHint ?? '').includes('stay on the branch'),
      report.recoveryHint ?? '',
    );
    assert.ok((report.recoveryHint ?? '').includes('reachability.ignore_paths'));
    assert.equal(testLogLines(fixture), 0);
    const reportFile = JSON.parse(
      readFileSync(path.join(fixture.gitDir, 'intentmeans-integrate-report.json'), 'utf8'),
    );
    assert.equal(reportFile.stage, 'reachability-check');
    assert.ok(unreachableFiles(reportFile).includes('src/feature.ts'));
  });

  test('block mode (per-branch) exits 1 at reachability-check and does not run the test command', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--mode',
      'per-branch',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/main.ts',
      '--reachability',
      'block',
    ]);
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.stage, 'reachability-check');
    assert.ok(unreachableFiles(report).includes('src/feature.ts'));
    assert.equal(testLogLines(fixture), 0);
  });

  test('a lane that wires the file to the entrypoint passes block mode', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-wired', {
      'src/feature.ts': FEATURE_CONTENT,
      'src/main.ts': MAIN_WIRED_CONTENT,
    });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-wired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/main.ts',
      '--reachability',
      'block',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.reachability?.checked, true);
    assert.deepEqual(unreachableFiles(report), []);
    assert.equal(testLogLines(fixture), 1);
  });

  test('two lanes pass block in per-branch mode when combined (one adds, the other wires)', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-add', { 'src/feature.ts': FEATURE_CONTENT });
    createBranch(fixture, 'feat-wire', { 'src/main.ts': MAIN_WIRED_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--mode',
      'per-branch',
      '--refs',
      'feat-add,feat-wire',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/main.ts',
      '--reachability',
      'block',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.reachability?.checked, true);
    assert.deepEqual(unreachableFiles(report), []);
    assert.equal(testLogLines(fixture), 1);
  });

  test('manifest defaults supply entrypoints, block mode and the evidence tier', async () => {
    const manifest = ({ testCommand }) =>
      baseManifest({
        test: { command: testCommand, evidence_tier: 'integration' },
        entrypoints: ['src/main.ts'],
        reachability: { mode: 'block' },
      });

    const unwired = await createFixture({ manifest });
    createBranch(unwired, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const blocked = await runCli(unwired.repo, ['--json', '--refs', 'feat-unwired']);
    assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
    const blockedReport = parseReport(blocked.stdout);
    assert.equal(blockedReport.stage, 'reachability-check');
    assert.ok(unreachableFiles(blockedReport).includes('src/feature.ts'));
    assert.equal(testLogLines(unwired), 0);

    const wired = await createFixture({ manifest });
    createBranch(wired, 'feat-wired', {
      'src/feature.ts': FEATURE_CONTENT,
      'src/main.ts': MAIN_WIRED_CONTENT,
    });
    const passed = await runCli(wired.repo, ['--json', '--refs', 'feat-wired']);
    assert.equal(passed.code, 0, `${passed.stdout}\n${passed.stderr}`);
    const passedReport = parseReport(passed.stdout);
    assert.equal(passedReport.reachability?.checked, true);
    assert.deepEqual(unreachableFiles(passedReport), []);
    assert.equal(passedReport.evidence?.highest_tier, 'integration');
    assert.equal(passed.stderr.includes('only unit-level evidence'), false, passed.stderr);
  });

  test('CLI overrides manifest entrypoints, mode and evidence tier (including = forms)', async () => {
    const fixture = await createFixture({
      manifest: ({ testCommand }) =>
        baseManifest({
          test: { command: testCommand, evidence_tier: 'unit' },
          entrypoints: ['src/missing.ts'],
          reachability: { mode: 'block' },
        }),
    });
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs=feat-unwired',
      '--entrypoint=src/main.ts',
      '--reachability=warn',
      '--evidence-tier=integration',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.ok(unreachableFiles(report).includes('src/feature.ts'));
    assert.equal(result.stderr.includes('src/missing.ts'), false, result.stderr);
    assert.equal(report.evidence?.highest_tier, 'integration');
    assert.equal(report.evidence?.tiers_run?.[0]?.tier, 'integration');
    assert.equal(result.stderr.includes('only unit-level evidence'), false, result.stderr);
  });

  test('repeated --entrypoint flags append, strip ./ and check every entrypoint', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      './src/main.ts',
      '--entrypoint',
      'src/second.ts',
      '--reachability',
      'block',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.deepEqual([...(report.reachability?.entrypoints_checked ?? [])].sort(), [
      'src/main.ts',
      'src/second.ts',
    ]);
    assert.deepEqual(unreachableFiles(report), []);
  });

  test('manifest reachability.ignore_paths is honoured even with a CLI entrypoint', async () => {
    const fixture = await createFixture({
      manifest: ({ testCommand }) =>
        baseManifest({
          test: { command: testCommand },
          entrypoints: ['src/main.ts'],
          reachability: { mode: 'block', ignore_paths: ['src/feature.ts'] },
        }),
    });
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--entrypoint',
      'src/main.ts',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.reachability?.checked, true);
    assert.deepEqual(unreachableFiles(report), []);
    assert.equal(testLogLines(fixture), 1);
  });

  test('missing entrypoint warns in warn mode and the run continues', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/missing.ts',
      '--reachability',
      'warn',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(Object.hasOwn(report, 'reachability'), true);
    assert.ok(result.stderr.includes('src/missing.ts'), result.stderr);
    assert.ok(result.stderr.includes('does not exist'), result.stderr);
    assert.equal(testLogLines(fixture), 1);
  });

  test('missing entrypoint fails in block mode at reachability-check', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/missing.ts',
      '--reachability',
      'block',
    ]);
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.stage, 'reachability-check');
    assert.ok(result.stderr.includes('src/missing.ts'), result.stderr);
    assert.ok(result.stderr.includes('does not exist'), result.stderr);
    assert.equal(testLogLines(fixture), 0);
  });

  test('block mode without entrypoints from any source is a config error (exit 2)', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--reachability',
      'block',
    ]);
    assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.stage, 'config');
    assert.ok((report.error ?? '').includes('entrypoint'), report.error ?? '');
    assert.equal(testLogLines(fixture), 0);
  });

  test('invalid evidence-tier and reachability values are usage errors (exit 2)', async () => {
    const fixture = await createFixture();
    const cases = [
      ['--evidence-tier', 'bogus'],
      ['--evidence-tier=smoke'],
      ['--reachability', 'bogus'],
      ['--reachability=deny'],
    ];
    for (const extra of cases) {
      const result = await runCli(fixture.repo, ['--refs', 'whatever', ...extra]);
      assert.equal(result.code, 2, `${extra.join(' ')}: ${result.stdout}\n${result.stderr}`);
      assert.ok(result.stderr.includes('Invalid value'), result.stderr);
    }
  });

  test('bad CLI entrypoint paths are config errors (exit 2)', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const cases = [
      ['--entrypoint', '/absolute/main.ts'],
      ['--entrypoint', '../outside.ts'],
      ['--entrypoint', 'src/*.ts'],
      ['--entrypoint', 'src/main?.ts'],
      ['--entrypoint=../outside.ts'],
    ];
    for (const extra of cases) {
      const result = await runCli(fixture.repo, [
        '--json',
        '--refs',
        'feat-unwired',
        '--test-cmd',
        fixture.testCommand,
        '--reachability',
        'warn',
        ...extra,
      ]);
      assert.equal(result.code, 2, `${extra.join(' ')}: ${result.stdout}\n${result.stderr}`);
      const report = parseReport(result.stdout);
      assert.equal(report.stage, 'config');
      assert.ok(
        `${result.stdout}\n${result.stderr}`.includes('entrypoint'),
        result.stdout + result.stderr,
      );
    }
    assert.equal(testLogLines(fixture), 0);
  });

  test('unit evidence tier warns that unit tests do not prove live wiring', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--evidence-tier',
      'unit',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.evidence?.highest_tier, 'unit');
    assert.equal(report.evidence?.unit_only_warning, true);
    assert.deepEqual(report.evidence?.tiers_run, [
      { id: 'full-test', tier: 'unit', passed: true, test_count: 3 },
    ]);
    assert.ok(result.stderr.includes('Warning: only unit-level evidence ran;'), result.stderr);
    assert.ok(
      result.stderr.includes('unit tests do not prove the change is wired into a live entrypoint'),
      result.stderr,
    );
  });

  test('integration evidence tier does not print the unit-only warning', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.testCommand,
      '--evidence-tier',
      'integration',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.evidence?.highest_tier, 'integration');
    assert.equal(report.evidence?.unit_only_warning, false);
    assert.equal(result.stderr.includes('only unit-level evidence'), false, result.stderr);
  });

  test('failing tests record evidence with highest_tier none', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--test-cmd',
      fixture.failCommand,
      '--evidence-tier',
      'integration',
    ]);
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.stage, 'full-test');
    assert.equal(report.evidence?.highest_tier, 'none');
    assert.equal(report.evidence?.tiers_run?.[0]?.passed, false);
    assert.equal(report.evidence?.tiers_run?.[0]?.tier, 'integration');
    assert.equal(report.evidence?.tiers_run?.[0]?.test_count, 3);
  });

  test('no test command records an empty evidence summary (highest_tier none)', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-unwired', { 'src/feature.ts': FEATURE_CONTENT });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-unwired',
      '--evidence-tier',
      'unit',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const report = parseReport(result.stdout);
    assert.equal(report.tests, null);
    assert.equal(report.evidence?.highest_tier, 'none');
    assert.deepEqual(report.evidence?.tiers_run, []);
    assert.equal(report.evidence?.unit_only_warning, false);
  });

  test('the report file in the git dir contains evidence and reachability fields', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'feat-wired', {
      'src/feature.ts': FEATURE_CONTENT,
      'src/main.ts': MAIN_WIRED_CONTENT,
    });
    const result = await runCli(fixture.repo, [
      '--json',
      '--refs',
      'feat-wired',
      '--test-cmd',
      fixture.testCommand,
      '--entrypoint',
      'src/main.ts',
      '--reachability',
      'block',
      '--evidence-tier',
      'integration',
    ]);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const reportFilePath = path.join(fixture.gitDir, 'intentmeans-integrate-report.json');
    assert.ok(existsSync(reportFilePath), reportFilePath);
    const reportFile = JSON.parse(readFileSync(reportFilePath, 'utf8'));
    assert.equal(reportFile.evidence?.highest_tier, 'integration');
    assert.equal(reportFile.reachability?.checked, true);
    assert.deepEqual(unreachableFiles(reportFile), []);
    assert.ok(
      (reportFile.reachability?.entrypoints_checked ?? []).includes('src/main.ts'),
      JSON.stringify(reportFile.reachability),
    );
  });
});
