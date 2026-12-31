import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const hook = readFileSync(new URL('../.githooks/pre-commit', import.meta.url), 'utf8');
const rootPackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const pinnedPnpmVersion = rootPackage.packageManager.replace(/^pnpm@/, '').split('+')[0];

function commandExists(command) {
  const result = spawnSync('sh', ['-c', `command -v ${command}`], {
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return result.status === 0;
}

test('mise branch runs pnpm via corepack (avoids mise pnpm shim)', () => {
  assert.match(
    hook,
    /mise exec node@26\.15\.1 -- corepack pnpm/,
    'hook should invoke pnpm through corepack under mise exec',
  );
  assert.doesNotMatch(
    hook,
    /mise exec node@26\.15\.1 -- pnpm\b/,
    'hook must not invoke the pnpm mise shim directly',
  );
});

test('hook keeps gate order unchanged', () => {
  const names = [...hook.matchAll(/run_step "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(names, [
    'lint (biome)',
    'secrets (sonar)',
    'knip',
    'e18e',
    'audit',
    'snyk',
    'typecheck',
    'test',
    'coverage',
    'build',
  ]);
});

test('mise exec corepack pnpm resolves (shim-safe path)', (t) => {
  let mise;
  try {
    mise = execFileSync('sh', ['-c', 'command -v mise'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // no mise on PATH
  }
  if (!mise) {
    t.skip('mise not installed');
    return;
  }
  const out = execFileSync('sh', ['-c', 'mise exec node@26.15.1 -- corepack pnpm --version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  assert.match(out, /^\d+\.\d+\.\d+$/);
});

test('hook shadows nested bare pnpm with the pinned version', () => {
  // Gates spawn bare `pnpm` (turbo package scripts, `pnpm --filter` in the
  // build script, `pnpm audit` via scripts/agent-run.mjs). Those calls must
  // resolve to the pinned pnpm while the gates run under corepack, not to
  // whatever pnpm the ambient PATH serves.
  assert.match(
    hook,
    /NESTED_PNPM="corepack pnpm"/,
    'corepack branch should route nested pnpm calls through corepack',
  );
  assert.match(
    hook,
    /PNPM_SHIM_DIR=\$\(mktemp -d /,
    'hook should create a temporary pnpm shim dir',
  );
  assert.match(
    hook,
    /trap 'rm -rf "\$PNPM_SHIM_DIR"' EXIT/,
    'hook should remove the shim dir when it exits',
  );
  assert.match(
    hook,
    /PATH="\$PNPM_SHIM_DIR:\$PATH"\n\s*export PATH/,
    'hook should export the shim dir first on PATH',
  );
  const pathExport = hook.indexOf('PATH="$PNPM_SHIM_DIR:$PATH"');
  const firstGate = hook.indexOf('run_step "lint (biome)"');
  assert.ok(
    pathExport !== -1 && firstGate !== -1 && pathExport < firstGate,
    'the shim must be on PATH before the first gate runs',
  );
});

test('pinned-pnpm shim keeps nested pnpm on the pinned version', (t) => {
  if (!commandExists('corepack')) {
    t.skip('corepack not found in PATH');
    return;
  }
  // The shim command the hook installs for nested bare `pnpm` calls.
  const nested = hook.match(/NESTED_PNPM="([^"]+)"/);
  assert.ok(nested, 'hook should define NESTED_PNPM');
  assert.equal(nested[1], 'corepack pnpm');

  const proj = mkdtempSync(path.join(tmpdir(), 'im-precommit-'));
  const poisonDir = mkdtempSync(path.join(tmpdir(), 'im-precommit-poison-'));
  const shimDir = mkdtempSync(path.join(tmpdir(), 'im-precommit-shim-'));
  try {
    // A project pinned like this repo whose script calls bare `pnpm`.
    const fixture = {
      name: 'precommit-fixture',
      private: true,
      packageManager: `pnpm@${pinnedPnpmVersion}`,
      scripts: { whoami: 'pnpm --version' },
    };
    writeFileSync(path.join(proj, 'package.json'), `${JSON.stringify(fixture, null, 2)}\n`);

    // A stand-in for the machine's global pnpm 11.x: it refuses to run when
    // corepack pinned another version, exactly like the pnpm that broke
    // commits with "This project is configured to use 10.33.4 of pnpm. Your
    // current pnpm is v11.17.0. Corepack invoked pnpm with this version, and
    // pnpm does not switch versions when running under corepack."
    const poisonScript = [
      '#!/bin/sh',
      'if [ -n "$COREPACK_ROOT" ]; then',
      '  echo "poison pnpm refuses under corepack" >&2',
      '  exit 1',
      'fi',
      'echo "poison pnpm"',
      'exit 0',
      '',
    ].join('\n');
    writeFileSync(path.join(poisonDir, 'pnpm'), poisonScript);
    chmodSync(path.join(poisonDir, 'pnpm'), 0o755);

    // The shim exactly as the hook installs it.
    writeFileSync(path.join(shimDir, 'pnpm'), `#!/bin/sh\nexec ${nested[1]} "$@"\n`);
    chmodSync(path.join(shimDir, 'pnpm'), 0o755);

    // The poison pnpm sits on PATH where the hook found the ambient pnpm.
    const baseEnv = {
      ...process.env,
      PATH: `${poisonDir}:${process.env.PATH || ''}`,
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    };

    // Without the shim, the nested call resolves to the poison pnpm and the
    // pinned run fails — the "==> audit" failure from the bug report.
    const before = spawnSync('corepack', ['pnpm', 'run', 'whoami'], {
      cwd: proj,
      encoding: 'utf8',
      env: baseEnv,
    });
    assert.notEqual(before.status, 0, 'the poison pnpm should break the nested call');
    assert.match(
      `${before.stdout}\n${before.stderr}`,
      /poison pnpm refuses under corepack/,
      'the control run should fail because of the poison pnpm',
    );

    // With the hook's shim first on PATH, the nested call resolves to the
    // pinned pnpm and reports the pinned version.
    const after = spawnSync('corepack', ['pnpm', 'run', 'whoami'], {
      cwd: proj,
      encoding: 'utf8',
      env: { ...baseEnv, PATH: `${shimDir}:${baseEnv.PATH}` },
    });
    assert.equal(after.status, 0, `${after.stdout}\n${after.stderr}`);
    assert.ok(
      (after.stdout || '').includes(pinnedPnpmVersion),
      `nested pnpm should report ${pinnedPnpmVersion}: ${after.stdout}`,
    );
    assert.doesNotMatch(after.stdout, /poison pnpm/, 'the shim should win PATH resolution');
  } finally {
    rmSync(proj, { recursive: true, force: true });
    rmSync(poisonDir, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  }
});

test('without a terminal, a step prints its output only when it fails', () => {
  const start = hook.indexOf('STEP_LOG=');
  const end = hook.indexOf('\n}\n', start) + 3;
  assert.ok(start !== -1 && end > start, 'hook should define STEP_LOG and run_step');
  const run = (steps) =>
    spawnSync('sh', ['-c', `${hook.slice(start, end)}\n${steps}`], { encoding: 'utf8' });

  const passed = run(`run_step "one" sh -c 'echo noise; echo "SKIPPED: no tool"'`);
  assert.equal(passed.status, 0);
  assert.doesNotMatch(passed.stdout, /noise/);
  assert.match(passed.stdout, /SKIPPED: no tool/);

  const failed = run(
    `run_step "two" sh -c 'echo "a.ts:3: wrong"; exit 7'\nrun_step "three" echo later`,
  );
  assert.equal(failed.status, 7);
  assert.match(failed.stdout, /a\.ts:3: wrong/);
  assert.match(failed.stderr, /FAILED: two \(exit 7\)/);
  assert.doesNotMatch(failed.stdout, /three/);

  const long = run(`run_step "four" sh -c 'seq 1 500; exit 1'`);
  const logPath = long.stdout.match(/all of them: (\S+)/)?.[1];
  assert.ok(logPath, 'a long log should be kept and named');
  assert.equal(readFileSync(logPath, 'utf8').trim().split('\n').length, 500);
  rmSync(logPath);
  assert.doesNotMatch(long.stdout, /^300$/m);
  assert.match(long.stdout, /^500$/m);
});

test('tests and the build wait for a heavy-job place', () => {
  assert.match(hook, /^run_step "test" heavy \$PNPM test /m);
  assert.match(hook, /^run_step "build" heavy \$PNPM build$/m);
  assert.ok(
    hook.indexOf('run_step "typecheck"') < hook.indexOf('run_step "test"'),
    'typecheck builds the kernel package that the limiter is part of',
  );
});

test('e18e runs only when a dependency file is staged', () => {
  const start = hook.indexOf('staged() {');
  const end = hook.indexOf('\n', hook.indexOf('DEPENDENCIES=', start));
  const gate = hook.match(/if staged "\$DEPENDENCIES"; then\n {2}run_step "e18e"/);
  assert.ok(start !== -1 && end > start && gate, 'hook should gate e18e on staged files');

  const repo = mkdtempSync(path.join(tmpdir(), 'im-precommit-e18e-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  const runsE18e = () =>
    spawnSync('sh', ['-c', `${hook.slice(start, end)}\nstaged "$DEPENDENCIES"`], {
      cwd: repo,
      env,
    }).status === 0;
  try {
    git('init', '-q');
    writeFileSync(path.join(repo, 'a.ts'), 'export {};\n');
    writeFileSync(path.join(repo, 'my-package.json'), '{}\n');
    git('add', '.');
    assert.equal(runsE18e(), false);

    for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
      writeFileSync(path.join(repo, name), '{}\n');
      git('add', name);
      assert.equal(runsE18e(), true, name);
      git('rm', '-q', '--cached', name);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
