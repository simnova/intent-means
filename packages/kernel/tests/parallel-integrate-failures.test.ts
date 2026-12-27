import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  advanceMain,
  assertRun,
  cleanupTmpRoots,
  createBranch,
  createFixture,
  createOneBranch,
  gitText,
  headSha,
  nodeCommand,
  parseReport,
  readRepoFile,
  readReportFile,
  regenerateCommand,
  runIntegrate,
  stagedNames,
  startIntegrate,
  statusPorcelain,
  testPassCommand,
  waitFor,
  waitForPidFile,
  writeNodeScript,
  writeTextFile,
} from './helpers/parallel-integrate-fixture.js';

describe('integrate-parallel CLI: failures keep work', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  it('failing prepare exits 1 at stage prepare and keeps the work staged', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const failingPrepare = writeNodeScript(
      fixture.outside,
      'prepare-fail.mjs',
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
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('prepare');
    expect(report.exitCode).toBe(1);
    expect(report.error ?? '').toContain('prepare boom');
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
    expect(readRepoFile(fixture.repo, `src/${names[0]}.feature`)).toContain('Feature:');
  }, 30000);

  it('failed batch HEAD restore is reported, retried by the outer net, and keeps staged work', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const realGit =
      (process.env.PATH ?? '')
        .split(path.delimiter)
        .map((entry) => path.join(entry, 'git'))
        .find((candidate) => existsSync(candidate)) ?? 'git';
    const shimDir = path.join(fixture.outside, 'git-shim');
    const shimBody = [
      '#!/usr/bin/env node',
      "import { spawnSync } from 'node:child_process';",
      "import { existsSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "const isRestore = args.includes('symbolic-ref') && args.includes('HEAD') &&",
      "  args.includes('refs/heads/main') && !args.includes('-q');",
      "const flag = process.env.GIT_SHIM_FLAG ?? '';",
      "if (isRestore && flag !== '' && !existsSync(flag)) {",
      "  writeFileSync(flag, 'failed-once\\n');",
      "  process.stderr.write('shim: simulated symbolic-ref restore failure\\n');",
      '  process.exit(1);',
      '}',
      "const result = spawnSync(process.env.REAL_GIT ?? 'git', args, { stdio: 'inherit' });",
      'process.exit(result.status ?? 1);',
      '',
    ].join('\n');
    const shimPath = writeNodeScript(shimDir, 'git', shimBody);
    chmodSync(shimPath, 0o755);
    const flagFile = path.join(fixture.outside, 'git-shim-failed.flag');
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
        '--json',
      ],
      {
        PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
        REAL_GIT: realGit,
        GIT_SHIM_FLAG: flagFile,
      },
    );
    assertRun(result, 1);
    expect(existsSync(flagFile)).toBe(true);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('failed');
    expect(report.error ?? '').toContain('Failed to restore HEAD');
    // The outer retry restored HEAD (second shim call delegates), the branch
    // never moved, and the staged batch work survived.
    expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
  }, 30000);

  for (const mode of ['batch', 'per-branch'] as const) {
    it(`failing hook in ${mode} mode exits 1 at stage commit with no new commit`, async () => {
      const fixture = await createFixture();
      const { names, beforeSha } = createOneBranch(fixture);
      writeTextFile(fixture.hookFailFlag, 'fail\n');
      const result = await runIntegrate(fixture.repo, [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        mode,
        '--prepare',
        regenerateCommand(fixture),
        '--json',
      ]);
      assertRun(result, 1);
      const report = parseReport(result.stdout);
      expect(report.stage).toBe('commit');
      expect(report.exitCode).toBe(1);
      expect(headSha(fixture.repo)).toBe(beforeSha);
      expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
      expect(readRepoFile(fixture.repo, `src/${names[0]}.feature`)).toContain('Feature:');
    }, 30000);
  }

  it('prepare leaving an untracked non-ignored file exits 1 at stage prepare', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const strayPrepare = writeNodeScript(
      fixture.outside,
      'prepare-stray.mjs',
      [
        "import { writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "writeFileSync(path.join(process.cwd(), 'stray.txt'), 'stray\\n');",
        '',
      ].join('\n'),
    );
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      nodeCommand(strayPrepare),
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('prepare');
    expect(report.error ?? '').toContain('stray.txt');
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(existsSync(path.join(fixture.repo, 'stray.txt'))).toBe(true);
    expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
  }, 30000);

  it('failing test command exits 1 at stage full-test, keeps commits and releases the lock', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const lockPath = path.join(fixture.outside, 'full-test-fail.lock');
    const failingTest = writeNodeScript(
      fixture.outside,
      'test-fail.mjs',
      "console.log('Tests  3 passed (3)');\nprocess.stderr.write('one test failed\\n');\nprocess.exit(1);\n",
    );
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
      nodeCommand(failingTest),
      '--lock-path',
      lockPath,
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('full-test');
    expect(report.tests?.exitCode).toBe(1);
    expect(report.tests?.count).toBe(3);
    expect(gitText(fixture.repo, ['rev-list', '--count', `${beforeSha}..HEAD`])).toBe('1');
    expect(existsSync(lockPath)).toBe(false);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  const zeroCases: { name: string; body: string; minTests: number; expectedDetected: boolean }[] = [
    {
      name: 'exit-0 command printing nothing',
      body: '',
      minTests: 1,
      expectedDetected: false,
    },
    {
      name: 'exit-0 command printing 0 passed',
      body: "console.log('0 passed');\n",
      minTests: 1,
      expectedDetected: true,
    },
    {
      name: 'exit-0 command printing fewer than --min-tests',
      body: "console.log('Tests  2 passed (2)');\n",
      minTests: 5,
      expectedDetected: true,
    },
  ];
  for (const zeroCase of zeroCases) {
    it(`zero-test guard: ${zeroCase.name}`, async () => {
      const fixture = await createFixture();
      const { names, beforeSha } = createOneBranch(fixture);
      const lockPath = path.join(fixture.outside, 'zero.lock');
      const testScript = writeNodeScript(fixture.outside, 'test-zero.mjs', zeroCase.body);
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
        nodeCommand(testScript),
        '--lock-path',
        lockPath,
        '--min-tests',
        String(zeroCase.minTests),
        '--json',
      ]);
      assertRun(result, 1);
      const report = parseReport(result.stdout);
      expect(report.stage).toBe('zero-test-guard');
      expect(report.exitCode).toBe(1);
      expect(report.tests?.detected).toBe(zeroCase.expectedDetected);
      expect(report.tests?.exitCode).toBe(0);
      expect(report.tests?.minTestCount).toBe(zeroCase.minTests);
      expect(gitText(fixture.repo, ['rev-list', '--count', `${beforeSha}..HEAD`])).toBe('1');
      expect(existsSync(lockPath)).toBe(false);
    }, 30000);
  }
});

describe('integrate-parallel CLI: atomic report writes and stage snapshots', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  function copyThenRegenerateScript(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    fromPath: string,
    toPath: string,
    name: string,
  ): string {
    return writeNodeScript(
      fixture.outside,
      name,
      [
        "import { spawnSync } from 'node:child_process';",
        "import { copyFileSync } from 'node:fs';",
        `copyFileSync(${JSON.stringify(fromPath)}, ${JSON.stringify(toPath)});`,
        `const result = spawnSync(process.execPath, [${JSON.stringify(fixture.prepareScript)}], { stdio: 'inherit' });`,
        'if (result.status !== 0) { process.exit(result.status ?? 1); }',
        '',
      ].join('\n'),
    );
  }

  it('success writes the final report atomically into its own directory', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportDir = path.join(fixture.outside, 'reports');
    const reportPath = path.join(reportDir, 'report.json');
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
      testPassCommand(fixture),
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(result, 0);
    const fileReport = readReportFile(reportPath);
    expect(fileReport).toEqual(parseReport(result.stdout));
    expect(fileReport.status).toBe('success');
    expect(readdirSync(reportDir)).toEqual(['report.json']);
  }, 30000);

  it('failing prepare still writes the report with no tmp files left', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportDir = path.join(fixture.outside, 'reports-failing-prepare');
    const reportPath = path.join(reportDir, 'report.json');
    const failingPrepare = writeNodeScript(
      fixture.outside,
      'prepare-fail-report.mjs',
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
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(result, 1);
    const fileReport = readReportFile(reportPath);
    expect(fileReport.status).toBe('failed');
    expect(fileReport.stage).toBe('prepare');
    expect(readdirSync(reportDir)).toEqual(['report.json']);
  }, 30000);

  it('snapshots during prepare and the test command show running progress', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportPath = path.join(fixture.outside, 'snapshot-report', 'report.json');
    const prepareCopy = path.join(fixture.outside, 'prepare-snapshot.json');
    const testCopy = path.join(fixture.outside, 'test-snapshot.json');
    const prepareScript = copyThenRegenerateScript(
      fixture,
      reportPath,
      prepareCopy,
      'prepare-copy-snapshot.mjs',
    );
    const testScript = writeNodeScript(
      fixture.outside,
      'test-copy-snapshot.mjs',
      [
        "import { copyFileSync } from 'node:fs';",
        `copyFileSync(${JSON.stringify(reportPath)}, ${JSON.stringify(testCopy)});`,
        "console.log('Tests  3 passed (3)');",
        '',
      ].join('\n'),
    );
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      nodeCommand(prepareScript),
      '--test-cmd',
      nodeCommand(testScript),
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(result, 0);
    const prepareSnapshot = readReportFile(prepareCopy);
    expect(prepareSnapshot.status).toBe('running');
    expect(prepareSnapshot.stage).toBe('prepare');
    expect(prepareSnapshot.exitCode).toBeNull();
    expect(prepareSnapshot.finishedAt).toBeNull();
    expect(prepareSnapshot.refs[0]?.status).toBe('merged');
    const testSnapshot = readReportFile(testCopy);
    expect(testSnapshot.status).toBe('running');
    expect(testSnapshot.stage).toBe('full-test');
    expect(testSnapshot.exitCode).toBeNull();
    expect(testSnapshot.refs[0]?.commit).toBe(headSha(fixture.repo));
    expect(testSnapshot.refs[0]?.commit).toBe(parseReport(result.stdout).refs[0]?.commit);
  }, 30000);

  it('SIGKILL during prepare leaves a valid running report on disk', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportPath = path.join(fixture.outside, 'killed-report', 'report.json');
    const pidFile = path.join(fixture.outside, 'killed-prepare.pid');
    const longPrepare = writeNodeScript(
      fixture.outside,
      'prepare-long-killed.mjs',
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
        '--report',
        reportPath,
        '--json',
      ],
      { LONG_PREPARE_PID_FILE: pidFile },
    );
    let childPid: number | undefined;
    try {
      childPid = await waitForPidFile(pidFile, 'long prepare pid file', 30000);
      handle.child.kill('SIGKILL');
      const result = await handle.done;
      expect(result.signal).toBe('SIGKILL');
      const snapshot = readReportFile(reportPath);
      expect(snapshot.status).toBe('running');
      expect(snapshot.stage).toBe('prepare');
      expect(snapshot.exitCode).toBeNull();
      expect(snapshot.finishedAt).toBeNull();
    } finally {
      try {
        handle.child.kill('SIGKILL');
      } catch {
        // The integrator may already have exited.
      }
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // The prepare child may already have exited.
        }
      }
    }
  }, 30000);

  it('snapshot during the pre-commit hook shows stage commit', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportPath = path.join(fixture.outside, 'commit-snapshot', 'report.json');
    const commitCopy = path.join(fixture.outside, 'commit-snapshot-copy.json');
    const hooksDir = path.join(fixture.outside, 'commit-hooks');
    const hookPath = writeNodeScript(
      hooksDir,
      'pre-commit',
      [
        '#!/usr/bin/env node',
        "import { copyFileSync, existsSync } from 'node:fs';",
        `const reportPath = ${JSON.stringify(reportPath)};`,
        `const copyPath = ${JSON.stringify(commitCopy)};`,
        'if (existsSync(reportPath)) {',
        '  copyFileSync(reportPath, copyPath);',
        '}',
        '',
      ].join('\n'),
    );
    chmodSync(hookPath, 0o755);
    gitText(fixture.repo, ['config', 'core.hooksPath', hooksDir]);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(result, 0);
    const commitSnapshot = readReportFile(commitCopy);
    expect(commitSnapshot.stage).toBe('commit');
    expect(commitSnapshot.status).toBe('running');
  }, 30000);

  it('a prior successful report is replaced once a new run starts', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportPath = path.join(fixture.outside, 'replaced-report', 'report.json');
    const first = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(first, 0);
    expect(readReportFile(reportPath).status).toBe('success');

    createBranch(fixture, 'second-branch', {
      'src/second-branch.feature': 'Feature: second-branch\n',
    });
    const markerFile = path.join(fixture.outside, 'second-prepare.marker');
    const releaseFile = path.join(fixture.outside, 'second-prepare-release.flag');
    const blockingPrepare = writeNodeScript(
      fixture.outside,
      'prepare-blocking-second.mjs',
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
    const second = startIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        'second-branch',
        '--mode',
        'batch',
        '--prepare',
        nodeCommand(blockingPrepare),
        '--report',
        reportPath,
        '--json',
      ],
      {
        PREPARE_MARKER: markerFile,
        PREPARE_RELEASE: releaseFile,
        REGENERATE_SCRIPT: fixture.prepareScript,
      },
    );
    try {
      await waitFor(() => existsSync(markerFile), 'second blocking prepare marker', 15000);
      const midRun = readReportFile(reportPath);
      expect(midRun.status).toBe('running');
      expect(midRun.exitCode).toBeNull();
    } finally {
      writeTextFile(releaseFile, 'release\n');
    }
    const secondResult = await second.done;
    assertRun(secondResult, 0);
    expect(readReportFile(reportPath).status).toBe('success');
  }, 30000);

  it('in-tree report staged by git add -A in prepare does not enter the commit', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportRel = 'integrate-report.json';
    const reportPath = path.join(fixture.repo, reportRel);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      `${regenerateCommand(fixture)} && git add -A`,
      '--test-cmd',
      testPassCommand(fixture),
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(result, 0);
    const committed = gitText(fixture.repo, ['show', '--name-only', '--format=', 'HEAD'])
      .split('\n')
      .filter(Boolean);
    expect(committed).not.toContain(reportRel);
    expect(statusPorcelain(fixture.repo)).toContain(reportRel);
    expect(readReportFile(reportPath).status).toBe('success');
  }, 30000);

  it('failed prepare that stages the in-tree report unstages it before failing', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportRel = 'integrate-report.json';
    const reportPath = path.join(fixture.repo, reportRel);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      'git add -A && exit 1',
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('prepare');
    expect(report.exitCode).toBe(1);
    expect(stagedNames(fixture.repo)).not.toContain(reportRel);
    expect(stagedNames(fixture.repo)).toContain(`src/${names[0]}.feature`);
  }, 30000);

  it('tracked in-tree report skips interim snapshots and only the final write lands', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const reportRel = 'integrate-report.json';
    const reportPath = path.join(fixture.repo, reportRel);
    const sentinel = '{"status":"success"}\n';
    advanceMain(fixture, { [reportRel]: sentinel });
    const prepareCopy = path.join(fixture.outside, 'tracked-prepare-copy.json');
    const prepareScript = copyThenRegenerateScript(
      fixture,
      reportPath,
      prepareCopy,
      'prepare-copy-tracked.mjs',
    );
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      nodeCommand(prepareScript),
      '--test-cmd',
      testPassCommand(fixture),
      '--report',
      reportPath,
      '--json',
    ]);
    assertRun(result, 0);
    expect(result.stderr).toContain('already tracked');
    expect(readFileSync(prepareCopy, 'utf8')).toBe(sentinel);
    const committed = gitText(fixture.repo, ['show', '--name-only', '--format=', 'HEAD'])
      .split('\n')
      .filter(Boolean);
    expect(committed).not.toContain(reportRel);
    expect(readReportFile(reportPath).status).toBe('success');
  }, 30000);

  it('report path that is a directory exits 1 and leaves no tmp file', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const targetDir = path.join(fixture.outside, 'report-is-a-directory');
    mkdirSync(targetDir, { recursive: true });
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
      testPassCommand(fixture),
      '--report',
      targetDir,
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('failed');
    expect(report.exitCode).toBe(1);
    expect(report.error ?? '').toContain('Failed to write report file');
    expect(readdirSync(path.dirname(targetDir)).filter((name) => name.includes('.tmp.'))).toEqual(
      [],
    );
    expect(readdirSync(targetDir)).toEqual([]);
  }, 30000);
});
