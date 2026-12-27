import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertRun,
  cleanupTmpRoots,
  createFixture,
  createOneBranch,
  gitText,
  headSha,
  nodeCommand,
  parseReport,
  readRepoFile,
  regenerateCommand,
  runIntegrate,
  stagedNames,
  statusPorcelain,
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
