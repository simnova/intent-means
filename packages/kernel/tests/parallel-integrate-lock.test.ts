import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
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
  gitResult,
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
  waitForPidFile,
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
      // Wait for BOTH the commit and the integrator's stderr lock-wait
      // notice: the notice is emitted only once the integrator is provably
      // inside waitForLock, so the hold window below is measured from
      // inside the wait rather than from a ref update that can precede
      // acquireLock() by >1600ms under heavy parallel test load.
      await waitFor(
        () =>
          handle.stderr().includes(`Waiting for test lock at ${lockPath}`) &&
          headSha(fixture.repo) !== beforeSha,
        'integrator commit and lock-wait notice',
        15000,
      );
      // Hold the lock for a polled interval after the wait is observed and
      // prove meanwhile that the live lock is never stolen.
      const waitObservedAt = Date.now();
      while (Date.now() - waitObservedAt < 800) {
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
    expect(result.stderr).toContain(`Waiting for test lock at ${lockPath}`);
    expect(result.stderr.split('Waiting for test lock at ').length - 1).toBe(1);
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

  it('stale-lock recovery refuses to delete a non-lock directory with unrelated files', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const victimPath = path.join(fixture.outside, 'victim.lock');
    mkdirSync(path.join(victimPath, 'keep'), { recursive: true });
    writeTextFile(path.join(victimPath, 'important.txt'), 'do not delete\n');
    writeTextFile(path.join(victimPath, 'keep', 'data.txt'), 'precious\n');
    backdate(path.join(victimPath, 'keep', 'data.txt'));
    backdate(path.join(victimPath, 'keep'));
    backdate(victimPath);
    const result = await runIntegrate(fixture.repo, [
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
      victimPath,
      '--lock-timeout-ms',
      '5000',
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('lock');
    expect(report.error ?? '').toContain('unrecognized');
    expect(report.error ?? '').toContain(victimPath);
    expect(readFileSync(path.join(victimPath, 'important.txt'), 'utf8')).toBe('do not delete\n');
    expect(readFileSync(path.join(victimPath, 'keep', 'data.txt'), 'utf8')).toBe('precious\n');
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

  async function expectProcessGone(childPid: number, description: string): Promise<void> {
    await waitFor(
      () => {
        try {
          process.kill(childPid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      },
      description,
      10000,
    );
  }

  it('SIGTERM during the test command exits 143, releases the lock and kills the child', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = path.join(fixture.outside, 'sigterm-test.lock');
    const pidFile = path.join(fixture.outside, 'long-test.pid');
    const longTest = writeNodeScript(
      fixture.outside,
      'test-long.mjs',
      [
        "import { renameSync, writeFileSync } from 'node:fs';",
        "const pidPath = process.env.LONG_CHILD_PID_FILE ?? '';",
        "const pidTmpPath = pidPath + '.tmp-' + process.pid;",
        'writeFileSync(pidTmpPath, String(process.pid));',
        'renameSync(pidTmpPath, pidPath);',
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
    let childPid: number | undefined;
    try {
      childPid = await waitForPidFile(pidFile, 'long test child pid file', 30000);
      handle.child.kill('SIGTERM');
      const result = await handle.done;
      expect(result.code).toBe(143);
      expect(existsSync(lockPath)).toBe(false);
      await expectProcessGone(childPid, 'test child process to disappear');
    } finally {
      // A failed or timed-out assertion must not strand the long-lived
      // child or the integrator. afterEach cleanup repeats this through
      // the fixture's tracked handles if either is still running.
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // The test child may already have exited.
        }
      }
      try {
        handle.child.kill('SIGTERM');
      } catch {
        // The integrator may already have exited.
      }
    }
  }, 60000);

  it('SIGTERM during batch prepare restores symbolic HEAD and keeps work staged', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const pidFile = path.join(fixture.outside, 'long-prepare.pid');
    const longPrepare = writeNodeScript(
      fixture.outside,
      'prepare-long.mjs',
      [
        "import { renameSync, writeFileSync } from 'node:fs';",
        "const pidPath = process.env.LONG_PREPARE_PID_FILE ?? '';",
        "const pidTmpPath = pidPath + '.tmp-' + process.pid;",
        'writeFileSync(pidTmpPath, String(process.pid));',
        'renameSync(pidTmpPath, pidPath);',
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
    let childPid: number | undefined;
    try {
      childPid = await waitForPidFile(pidFile, 'long prepare pid file', 30000);
      handle.child.kill('SIGTERM');
      const result = await handle.done;
      expect(result.code).toBe(143);
      await expectProcessGone(childPid, 'prepare child process to disappear');
      expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
      expect(headSha(fixture.repo)).toBe(beforeSha);
      expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
      expect(readRepoFile(fixture.repo, `src/${names[0]}.feature`)).toContain('Feature:');
    } finally {
      // A failed or timed-out assertion must not strand the long-lived
      // child or the integrator. afterEach cleanup repeats this through
      // the fixture's tracked handles if either is still running.
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // The prepare child may already have exited.
        }
      }
      try {
        handle.child.kill('SIGTERM');
      } catch {
        // The integrator may already have exited.
      }
    }
  }, 60000);
});

describe('integrate-parallel CLI: worktree lock and HEAD revalidation', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  interface LockOwner {
    pid?: number;
    hostname?: string;
    token?: string;
    reportPath?: string;
  }

  function lockPathFor(gitDir: string): string {
    return path.join(gitDir, 'intent-means-integrate.lock');
  }

  function readLockOwner(lockPath: string): LockOwner {
    return JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8')) as LockOwner;
  }

  function writeLockOwner(lockPath: string, owner: LockOwner): void {
    mkdirSync(lockPath, { recursive: true });
    writeTextFile(path.join(lockPath, 'owner.json'), `${JSON.stringify(owner)}\n`);
  }

  function deadPid(): number {
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', env: cleanEnv() });
    if (typeof dead.pid !== 'number') {
      throw new Error('could not obtain a dead child pid');
    }
    return dead.pid;
  }

  function backdate(targetPath: string): void {
    const past = new Date(Date.now() - 60000);
    utimesSync(targetPath, past, past);
  }

  function repoSnapshot(repo: string): Record<string, string> {
    return {
      head: gitResult(repo, ['rev-parse', 'HEAD']).stdout,
      symbolicHead: gitResult(repo, ['symbolic-ref', '-q', 'HEAD']).stdout,
      writeTree: gitResult(repo, ['write-tree']).stdout,
      diffCached: gitResult(repo, ['diff', '--cached']).stdout,
      status: gitResult(repo, ['status', '--porcelain=v1', '--untracked-files=all']).stdout,
    };
  }

  it('concurrent run in the same worktree fails fast at preflight and touches nothing', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = lockPathFor(fixture.gitDir);
    const reportPath = path.join(fixture.gitDir, 'intentmeans-integrate-report.json');
    const markerFile = path.join(fixture.outside, 'prepare-started.marker');
    const releaseFile = path.join(fixture.outside, 'prepare-release.flag');
    writeTextFile(reportPath, 'sentinel report\n');
    const blockingPrepare = writeNodeScript(
      fixture.outside,
      'prepare-blocking.mjs',
      [
        "import { spawnSync } from 'node:child_process';",
        "import { existsSync, writeFileSync } from 'node:fs';",
        "const marker = process.env.PREPARE_MARKER ?? '';",
        "const release = process.env.PREPARE_RELEASE ?? '';",
        "writeFileSync(marker, 'ready\\n');",
        'while (!existsSync(release)) {',
        '  await new Promise((resolve) => { setTimeout(resolve, 25); });',
        '}',
        "const regenerate = process.env.REGENERATE_SCRIPT ?? '';",
        "if (regenerate !== '') {",
        "  const result = spawnSync(process.execPath, [regenerate], { stdio: 'inherit' });",
        '  if (result.status !== 0) { process.exit(result.status ?? 1); }',
        '}',
        '',
      ].join('\n'),
    );
    const first = startIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        nodeCommand(blockingPrepare),
        '--json',
      ],
      {
        PREPARE_MARKER: markerFile,
        PREPARE_RELEASE: releaseFile,
        REGENERATE_SCRIPT: fixture.prepareScript,
      },
    );
    try {
      await waitFor(() => existsSync(markerFile), 'blocking prepare marker', 15000);
      await waitFor(
        () => existsSync(path.join(lockPath, 'owner.json')),
        'worktree lock owner',
        15000,
      );
      const ownerBefore = readLockOwner(lockPath);
      expect(ownerBefore.pid).toBe(first.child.pid);
      expect(ownerBefore.reportPath).toBe(reportPath);
      // The holder's stage snapshot has already replaced the sentinel report;
      // the blocked second run below must not overwrite that live report.
      const holderReport = readFileSync(reportPath, 'utf8');
      expect(JSON.parse(holderReport).status).toBe('running');
      const before = repoSnapshot(fixture.repo);
      const second = await runIntegrate(fixture.repo, [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--json',
      ]);
      assertRun(second, 2);
      const report = parseReport(second.stdout);
      expect(report.stage).toBe('preflight');
      expect(report.exitCode).toBe(2);
      expect(report.error ?? '').toContain(lockPath);
      expect(report.error ?? '').toContain(`pid ${ownerBefore.pid}`);
      expect(report.error ?? '').toContain(hostname());
      expect(report.recoveryHint ?? '').toContain(lockPath);
      expect(report.recoveryHint ?? '').toContain(`pid ${ownerBefore.pid}`);
      expect(repoSnapshot(fixture.repo)).toEqual(before);
      expect(readLockOwner(lockPath).token).toBe(ownerBefore.token);
      expect(readFileSync(reportPath, 'utf8')).toBe(holderReport);
    } finally {
      writeTextFile(releaseFile, 'release\n');
    }
    const firstResult = await first.done;
    assertRun(firstResult, 0);
    expect(existsSync(lockPath)).toBe(false);
    expect(parseReport(readFileSync(reportPath, 'utf8')).status).toBe('success');
  }, 30000);

  it('stale worktree lock with a dead pid is recovered', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = lockPathFor(fixture.gitDir);
    writeLockOwner(lockPath, {
      pid: deadPid(),
      hostname: hostname(),
      token: 'stale-worktree-token',
      reportPath: path.join(fixture.gitDir, 'intentmeans-integrate-report.json'),
    });
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    expect(parseReport(result.stdout).status).toBe('success');
    expect(existsSync(lockPath)).toBe(false);
  }, 30000);

  it('ownerless worktree lock with backdated mtime is recovered', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = lockPathFor(fixture.gitDir);
    mkdirSync(lockPath, { recursive: true });
    backdate(lockPath);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    expect(parseReport(result.stdout).status).toBe('success');
    expect(existsSync(lockPath)).toBe(false);
  }, 30000);

  it('linked worktrees use different worktree locks', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const linkedRepo = path.join(fixture.outside, 'linked-repo');
    gitText(fixture.repo, ['worktree', 'add', linkedRepo, '-b', 'linked-work', 'main']);
    const linkedGitDir = path.resolve(
      linkedRepo,
      gitText(linkedRepo, ['rev-parse', '--path-format=absolute', '--git-dir']),
    );
    const mainLockPath = lockPathFor(fixture.gitDir);
    writeLockOwner(mainLockPath, {
      pid: process.pid,
      hostname: hostname(),
      token: 'main-worktree-token',
      reportPath: path.join(fixture.gitDir, 'intentmeans-integrate-report.json'),
    });
    try {
      const result = await runIntegrate(linkedRepo, [
        '--repo',
        linkedRepo,
        '--refs',
        names.join(','),
        '--mode',
        'batch',
        '--prepare',
        regenerateCommand(fixture),
        '--json',
      ]);
      assertRun(result, 0);
      expect(gitText(linkedRepo, ['rev-list', '--count', `${beforeSha}..HEAD`])).toBe('1');
      expect(existsSync(lockPathFor(linkedGitDir))).toBe(false);
      expect(readLockOwner(mainLockPath).token).toBe('main-worktree-token');
    } finally {
      rmSync(mainLockPath, { recursive: true, force: true });
    }
  }, 30000);

  for (const mode of ['batch', 'per-branch'] as const) {
    it(`external commit on the branch during prepare aborts at commit in ${mode} mode`, async () => {
      const fixture = await createFixture();
      const { names, beforeSha } = createOneBranch(fixture);
      const externalShaFile = path.join(fixture.outside, `external-${mode}.sha`);
      const externalPrepare = writeNodeScript(
        fixture.outside,
        `prepare-external-${mode}.mjs`,
        [
          "import { spawnSync } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          'function gitText(args) {',
          "  const result = spawnSync('git', args, { encoding: 'utf8' });",
          '  if (result.status !== 0) {',
          "    process.stderr.write(String(result.stderr ?? ''));",
          '    process.exit(1);',
          '  }',
          "  return String(result.stdout ?? '').trim();",
          '}',
          "const base = gitText(['rev-parse', 'HEAD']);",
          "const tree = gitText(['rev-parse', 'HEAD^{tree}']);",
          "const external = gitText(['commit-tree', tree, '-p', base, '-m', 'external commit during prepare']);",
          "gitText(['update-ref', 'refs/heads/main', external]);",
          "writeFileSync(process.env.EXTERNAL_SHA_FILE ?? '', external + '\\n');",
          '',
        ].join('\n'),
      );
      const result = await runIntegrate(
        fixture.repo,
        [
          '--repo',
          fixture.repo,
          '--refs',
          names.join(','),
          '--mode',
          mode,
          '--prepare',
          nodeCommand(externalPrepare),
          '--json',
        ],
        { EXTERNAL_SHA_FILE: externalShaFile },
      );
      assertRun(result, 1);
      const report = parseReport(result.stdout);
      expect(report.stage).toBe('commit');
      expect(report.exitCode).toBe(1);
      expect(report.error ?? '').toMatch(/HEAD changed outside this run/);
      const externalSha = readFileSync(externalShaFile, 'utf8').trim();
      expect(headSha(fixture.repo)).toBe(externalSha);
      expect(gitText(fixture.repo, ['rev-parse', 'refs/heads/main'])).toBe(externalSha);
      expect(gitText(fixture.repo, ['rev-list', '--count', `${beforeSha}..HEAD`])).toBe('1');
      expect(gitText(fixture.repo, ['log', '-1', '--format=%s', 'HEAD'])).toBe(
        'external commit during prepare',
      );
      expect(existsSync(lockPathFor(fixture.gitDir))).toBe(false);
    }, 30000);
  }

  it('branch ref moved during batch staging is caught before prepare', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const realGit =
      (process.env.PATH ?? '')
        .split(path.delimiter)
        .map((entry) => path.join(entry, 'git'))
        .find((candidate) => existsSync(candidate)) ?? 'git';
    const shimDir = path.join(fixture.outside, 'git-shim-branch-move');
    const flagFile = path.join(fixture.outside, 'branch-moved.flag');
    const markerFile = path.join(fixture.outside, 'prepare-ran.marker');
    const shimBody = [
      '#!/usr/bin/env node',
      "import { spawnSync } from 'node:child_process';",
      "import { existsSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "const flag = process.env.GIT_SHIM_FLAG ?? '';",
      "const realGit = process.env.REAL_GIT ?? 'git';",
      "function runReal(realArgs) { return spawnSync(realGit, realArgs, { encoding: 'utf8' }); }",
      "const delegated = spawnSync(realGit, args, { stdio: 'inherit' });",
      'const status = delegated.status ?? 1;',
      "const repoIndex = args.indexOf('-C');",
      "const repo = repoIndex >= 0 ? (args[repoIndex + 1] ?? '') : '';",
      "const isStageUpdate = args.includes('update-ref') && args.includes('--no-deref') && args.includes('HEAD');",
      "if (status === 0 && isStageUpdate && flag !== '' && repo !== '' && !existsSync(flag)) {",
      "  writeFileSync(flag, 'moved\\n');",
      "  const expected = args[args.length - 1] ?? '';",
      "  const tree = String(runReal(['-C', repo, 'rev-parse', expected + '^{tree}']).stdout ?? '').trim();",
      "  const external = String(runReal(['-C', repo, 'commit-tree', tree, '-p', expected, '-m', 'external branch move during staging']).stdout ?? '').trim();",
      "  if (external !== '') { runReal(['-C', repo, 'update-ref', 'refs/heads/main', external]); }",
      '}',
      'process.exit(status);',
      '',
    ].join('\n');
    const shimPath = writeNodeScript(shimDir, 'git', shimBody);
    chmodSync(shimPath, 0o755);
    const markerPrepare = writeNodeScript(
      fixture.outside,
      'prepare-marker.mjs',
      [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.env.PREPARE_MARKER ?? '', 'ran\\n');",
        '',
      ].join('\n'),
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
        nodeCommand(markerPrepare),
        '--json',
      ],
      {
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
        REAL_GIT: realGit,
        GIT_SHIM_FLAG: flagFile,
        PREPARE_MARKER: markerFile,
      },
    );
    assertRun(result, 1);
    expect(existsSync(flagFile)).toBe(true);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('merge');
    expect(report.error ?? '').toMatch(/HEAD changed outside this run/);
    expect(report.error ?? '').toContain(beforeSha);
    expect(existsSync(markerFile)).toBe(false);
    expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(gitText(fixture.repo, ['rev-list', '--count', `${beforeSha}..HEAD`])).toBe('1');
    expect(gitText(fixture.repo, ['log', '-1', '--format=%s', 'HEAD'])).toBe(
      'external branch move during staging',
    );
    expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
    expect(existsSync(lockPathFor(fixture.gitDir))).toBe(false);
  }, 30000);

  it('HEAD switched to another branch during batch staging is left alone', async () => {
    const fixture = await createFixture();
    const { names, tips } = createOneBranch(fixture);
    const realGit =
      (process.env.PATH ?? '')
        .split(path.delimiter)
        .map((entry) => path.join(entry, 'git'))
        .find((candidate) => existsSync(candidate)) ?? 'git';
    const shimDir = path.join(fixture.outside, 'git-shim-switch-head');
    const flagFile = path.join(fixture.outside, 'head-switched.flag');
    const markerFile = path.join(fixture.outside, 'prepare-ran-after-switch.marker');
    const branchName = names[0] ?? 'solo-branch';
    const otherRef = `refs/heads/${branchName}`;
    const shimBody = [
      '#!/usr/bin/env node',
      "import { spawnSync } from 'node:child_process';",
      "import { existsSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "const flag = process.env.GIT_SHIM_FLAG ?? '';",
      "const realGit = process.env.REAL_GIT ?? 'git';",
      "const otherRef = process.env.GIT_SHIM_OTHER_REF ?? '';",
      "function runReal(realArgs) { return spawnSync(realGit, realArgs, { encoding: 'utf8' }); }",
      "const delegated = spawnSync(realGit, args, { stdio: 'inherit' });",
      'const status = delegated.status ?? 1;',
      "const repoIndex = args.indexOf('-C');",
      "const repo = repoIndex >= 0 ? (args[repoIndex + 1] ?? '') : '';",
      "const isStageUpdate = args.includes('update-ref') && args.includes('--no-deref') && args.includes('HEAD');",
      "if (status === 0 && isStageUpdate && flag !== '' && repo !== '' && !existsSync(flag)) {",
      "  writeFileSync(flag, 'switched\\n');",
      "  if (otherRef !== '') { runReal(['-C', repo, 'symbolic-ref', 'HEAD', otherRef]); }",
      '}',
      'process.exit(status);',
      '',
    ].join('\n');
    const shimPath = writeNodeScript(shimDir, 'git', shimBody);
    chmodSync(shimPath, 0o755);
    const markerPrepare = writeNodeScript(
      fixture.outside,
      'prepare-marker-after-switch.mjs',
      [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.env.PREPARE_MARKER ?? '', 'ran\\n');",
        '',
      ].join('\n'),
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
        nodeCommand(markerPrepare),
        '--json',
      ],
      {
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
        REAL_GIT: realGit,
        GIT_SHIM_FLAG: flagFile,
        GIT_SHIM_OTHER_REF: otherRef,
        PREPARE_MARKER: markerFile,
      },
    );
    assertRun(result, 1);
    expect(existsSync(flagFile)).toBe(true);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('merge');
    expect(report.error ?? '').toContain(`HEAD was switched to ${otherRef}`);
    expect(report.error ?? '').toContain('leaving HEAD there');
    expect(report.recoveryHint ?? '').toContain(`HEAD left on ${otherRef}`);
    expect(existsSync(markerFile)).toBe(false);
    expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe(otherRef);
    expect(headSha(fixture.repo)).toBe(tips[branchName]);
    expect(existsSync(lockPathFor(fixture.gitDir))).toBe(false);
  }, 30000);

  it('lockPath equal to the worktree lock path is refused with exit 2', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const lockPath = lockPathFor(fixture.gitDir);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--lock-path',
      lockPath,
      '--json',
    ]);
    assertRun(result, 2);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('config');
    expect(report.exitCode).toBe(2);
    expect(report.error ?? '').toContain(lockPath);
    expect(existsSync(lockPath)).toBe(false);
  }, 30000);

  it('worktree lock is released after a failed run', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const failingPrepare = writeNodeScript(
      fixture.outside,
      'prepare-fail-lock.mjs',
      "process.stderr.write('prepare boom\\n');\nprocess.exit(7);\n",
    );
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      nodeCommand(failingPrepare),
      '--json',
    ]);
    assertRun(result, 1);
    expect(parseReport(result.stdout).stage).toBe('prepare');
    expect(existsSync(lockPathFor(fixture.gitDir))).toBe(false);
  }, 30000);
});
