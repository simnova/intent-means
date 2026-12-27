import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertRun,
  cleanEnv,
  cleanupTmpRoots,
  createFixture,
  createOneBranch,
  type Fixture,
  gitText,
  headSha,
  lockedTestCommand,
  nodeCommand,
  parseReport,
  type RunResult,
  readRepoFile,
  regenerateCommand,
  runIntegrate,
  type StandardSetup,
  sleep,
  stagedNames,
  startIntegrate,
  testPassCommand,
  waitFor,
  writeNodeScript,
  writeTextFile,
} from './helpers/parallel-integrate-fixture.js';

describe('integrate-parallel CLI: lock and signals', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  it('lock waits for a live holder and reports lockWaitMs', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const lockPath = path.join(fixture.outside, 'live.lock');
    mkdirSync(lockPath, { recursive: true });
    writeTextFile(
      path.join(lockPath, 'owner.json'),
      `${JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
        repo: fixture.repo,
        token: 'live-holder-token',
      })}\n`,
    );
    const handle = startIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      testPassCommand(fixture),
      '--lock-path',
      lockPath,
      '--lock-timeout-ms',
      '10000',
      '--json',
    ]);
    let result: RunResult | undefined;
    try {
      await waitFor(
        () => headSha(fixture.repo) !== beforeSha,
        'integrator commit before lock wait',
        15000,
      );
      // Hold the lock for a polled interval after the commit is observed so
      // the integrator is demonstrably inside its lock wait (a bare fixed
      // sleep races process scheduling under parallel package test load),
      // and prove meanwhile that the live lock is never stolen.
      const commitObservedAt = Date.now();
      while (Date.now() - commitObservedAt < 2000) {
        const owner = JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8')) as {
          token?: string;
        };
        expect(owner.token).toBe('live-holder-token');
        await sleep(100);
      }
      rmSync(lockPath, { recursive: true, force: true });
      result = await handle.done;
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
    if (!result) {
      throw new Error('integrator did not produce a result');
    }
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.timings.lockWaitMs).toBeGreaterThanOrEqual(400);
    expect(report.tests?.count).toBe(3);
  }, 30000);

  it('lock held past the timeout exits 4 and leaves the holder lock untouched', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const lockPath = path.join(fixture.outside, 'held.lock');
    mkdirSync(lockPath, { recursive: true });
    const ownerPath = path.join(lockPath, 'owner.json');
    writeTextFile(
      ownerPath,
      `${JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
        repo: fixture.repo,
        token: 'held-token',
      })}\n`,
    );
    let result: RunResult | undefined;
    try {
      result = await runIntegrate(fixture.repo, [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        testPassCommand(fixture),
        '--lock-path',
        lockPath,
        '--lock-timeout-ms',
        '600',
        '--json',
      ]);
      assertRun(result, 4);
      const report = parseReport(result.stdout);
      expect(report.stage).toBe('lock');
      expect(report.exitCode).toBe(4);
      expect(report.error ?? '').toContain(lockPath);
      expect(gitText(fixture.repo, ['rev-list', '--count', `${beforeSha}..HEAD`])).toBe('1');
      const owner = JSON.parse(readFileSync(ownerPath, 'utf8')) as { token?: string };
      expect(owner.token).toBe('held-token');
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }
  }, 30000);

  it('stale lock from a dead pid is recovered', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', env: cleanEnv() });
    if (typeof dead.pid !== 'number') {
      throw new Error('could not obtain a dead child pid');
    }
    const lockPath = path.join(fixture.outside, 'stale.lock');
    mkdirSync(lockPath, { recursive: true });
    writeTextFile(
      path.join(lockPath, 'owner.json'),
      `${JSON.stringify({
        pid: dead.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
        repo: fixture.repo,
        token: 'stale-token',
      })}\n`,
    );
    const result = await runIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        lockedTestCommand(fixture),
        '--lock-path',
        lockPath,
        '--lock-timeout-ms',
        '5000',
        '--json',
      ],
      { TEST_LOCK_PATH: lockPath },
    );
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('success');
    expect(existsSync(lockPath)).toBe(false);
  }, 30000);

  function backdate(targetPath: string): void {
    const past = new Date(Date.now() - 60000);
    utimesSync(targetPath, past, past);
  }

  it('ownerless lock dir past the grace period is recovered', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = path.join(fixture.outside, 'ownerless.lock');
    mkdirSync(lockPath, { recursive: true });
    backdate(lockPath);
    const result = await runIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        lockedTestCommand(fixture),
        '--lock-path',
        lockPath,
        '--lock-timeout-ms',
        '5000',
        '--json',
      ],
      { TEST_LOCK_PATH: lockPath },
    );
    assertRun(result, 0);
    expect(parseReport(result.stdout).status).toBe('success');
    expect(existsSync(lockPath)).toBe(false);
  }, 30000);

  it('corrupt owner.json past the grace period is recovered', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = path.join(fixture.outside, 'corrupt.lock');
    mkdirSync(lockPath, { recursive: true });
    writeTextFile(path.join(lockPath, 'owner.json'), 'not json{\n');
    backdate(path.join(lockPath, 'owner.json'));
    backdate(lockPath);
    const result = await runIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        lockedTestCommand(fixture),
        '--lock-path',
        lockPath,
        '--lock-timeout-ms',
        '5000',
        '--json',
      ],
      { TEST_LOCK_PATH: lockPath },
    );
    assertRun(result, 0);
    expect(existsSync(lockPath)).toBe(false);
  }, 30000);

  it('orphaned .recover mutex past the grace period no longer blocks stale recovery', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', env: cleanEnv() });
    if (typeof dead.pid !== 'number') {
      throw new Error('could not obtain a dead child pid');
    }
    const lockPath = path.join(fixture.outside, 'orphan-recover.lock');
    mkdirSync(lockPath, { recursive: true });
    writeTextFile(
      path.join(lockPath, 'owner.json'),
      `${JSON.stringify({
        pid: dead.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
        repo: fixture.repo,
        token: 'orphan-token',
      })}\n`,
    );
    const recoverPath = `${lockPath}.recover`;
    mkdirSync(recoverPath, { recursive: true });
    backdate(recoverPath);
    const result = await runIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        lockedTestCommand(fixture),
        '--lock-path',
        lockPath,
        '--lock-timeout-ms',
        '5000',
        '--json',
      ],
      { TEST_LOCK_PATH: lockPath },
    );
    assertRun(result, 0);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(recoverPath)).toBe(false);
  }, 30000);

  it('two integrators in different repos sharing one lock never overlap in tests', async () => {
    const fixtureA = await createFixture();
    const fixtureB = await createFixture();
    const setupA = createOneBranch(fixtureA, 'shared-a');
    const setupB = createOneBranch(fixtureB, 'shared-b');
    const sharedLock = path.join(fixtureA.outside, 'shared.lock');
    const sharedLog = path.join(fixtureA.outside, 'shared-test.log');
    writeTextFile(sharedLog, '');
    const sharedTest = writeNodeScript(
      fixtureA.outside,
      'test-shared.mjs',
      [
        "import { appendFileSync } from 'node:fs';",
        "const log = process.env.SHARED_TEST_LOG ?? '';",
        "appendFileSync(log, 'start ' + String(Date.now()) + '\\n');",
        'await new Promise((resolve) => { setTimeout(resolve, 700); });',
        "appendFileSync(log, 'end ' + String(Date.now()) + '\\n');",
        "console.log('Tests  1 passed (1)');",
        '',
      ].join('\n'),
    );
    const argsFor = (fixture: Fixture, setup: StandardSetup): string[] => [
      '--repo',
      fixture.repo,
      '--refs',
      setup.names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      nodeCommand(sharedTest),
      '--lock-path',
      sharedLock,
      '--lock-timeout-ms',
      '15000',
      '--json',
    ];
    const handleA = startIntegrate(fixtureA.repo, argsFor(fixtureA, setupA), {
      SHARED_TEST_LOG: sharedLog,
    });
    const handleB = startIntegrate(fixtureB.repo, argsFor(fixtureB, setupB), {
      SHARED_TEST_LOG: sharedLog,
    });
    const [resultA, resultB] = await Promise.all([handleA.done, handleB.done]);
    assertRun(resultA, 0);
    assertRun(resultB, 0);
    const lines = readFileSync(sharedLog, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '');
    expect(lines).toHaveLength(4);
    let openStart: number | null = null;
    let intervals = 0;
    for (const line of lines) {
      const [label, stamp] = line.split(' ');
      const at = Number(stamp);
      if (label === 'start') {
        expect(openStart).toBeNull();
        openStart = at;
      } else {
        expect(label).toBe('end');
        expect(openStart).not.toBeNull();
        expect(at).toBeGreaterThanOrEqual(openStart ?? 0);
        openStart = null;
        intervals += 1;
      }
    }
    expect(intervals).toBe(2);
    expect(existsSync(sharedLock)).toBe(false);
  }, 30000);

  it('SIGTERM during the test command exits 143, releases the lock and kills the child', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = path.join(fixture.outside, 'sigterm-test.lock');
    const pidFile = path.join(fixture.outside, 'long-test.pid');
    const longTest = writeNodeScript(
      fixture.outside,
      'test-long.mjs',
      [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.env.LONG_CHILD_PID_FILE ?? '', String(process.pid));",
        "console.log('Tests  1 passed (1)');",
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    const handle = startIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        nodeCommand(longTest),
        '--lock-path',
        lockPath,
        '--json',
      ],
      { LONG_CHILD_PID_FILE: pidFile },
    );
    await waitFor(() => existsSync(pidFile), 'long test child pid file', 15000);
    const childPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    expect(Number.isInteger(childPid)).toBe(true);
    handle.child.kill('SIGTERM');
    const result = await handle.done;
    expect(result.code).toBe(143);
    expect(existsSync(lockPath)).toBe(false);
    await waitFor(
      () => {
        try {
          process.kill(childPid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      },
      'test child process to disappear',
      10000,
    );
  }, 30000);

  it('SIGTERM during batch prepare restores symbolic HEAD and keeps work staged', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const pidFile = path.join(fixture.outside, 'long-prepare.pid');
    const longPrepare = writeNodeScript(
      fixture.outside,
      'prepare-long.mjs',
      [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.env.LONG_PREPARE_PID_FILE ?? '', String(process.pid));",
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    const handle = startIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        nodeCommand(longPrepare),
        '--json',
      ],
      { LONG_PREPARE_PID_FILE: pidFile },
    );
    await waitFor(() => existsSync(pidFile), 'long prepare pid file', 15000);
    handle.child.kill('SIGTERM');
    const result = await handle.done;
    expect(result.code).toBe(143);
    expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
    expect(readRepoFile(fixture.repo, `src/${names[0]}.feature`)).toContain('Feature:');
  }, 30000);
});
