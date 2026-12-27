import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  advanceMain,
  assertRun,
  assertTimings,
  cleanupTmpRoots,
  commitMessage,
  countLines,
  createBranch,
  createFixture,
  createStandardBranches,
  gitText,
  headSha,
  insertionRegistry,
  lockedTestCommand,
  parentCount,
  parseReport,
  parseTrailersWithGit,
  readRepoFile,
  readReportFile,
  regenerateCommand,
  registryWithMode,
  runIntegrate,
  sharedContent,
  stagedNames,
  statusPorcelain,
  testPassCommand,
  trailersIn,
  unmergedNames,
} from './helpers/parallel-integrate-fixture.js';

describe('integrate-parallel CLI: modes and conflicts', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  it('batch integrates three branches with one commit, one hook/prepare run and trailers', async () => {
    const fixture = await createFixture();
    const { names, tips, beforeSha } = createStandardBranches(fixture);
    const lockPath = path.join(fixture.outside, 'batch.lock');
    const marker = path.join(fixture.outside, 'lock-was-held.txt');
    const hookBefore = countLines(fixture.hookLog);
    const prepareBefore = countLines(fixture.prepareLog);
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
        '--json',
      ],
      { TEST_LOCK_PATH: lockPath, TEST_LOCK_MARKER: marker },
    );
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    const afterSha = headSha(fixture.repo);
    expect(report.status).toBe('success');
    expect(report.exitCode).toBe(0);
    expect(report.stage).toBe('done');
    expect(report.mode).toBe('batch');
    expect(report.repo).toBe(fixture.repo);
    expect(report.baseSha).toBe(beforeSha);
    expect(report.headSha).toBe(afterSha);
    expect(report.refs).toHaveLength(3);
    for (const ref of report.refs) {
      expect(ref.sha).toBe(tips[ref.ref]);
      expect(ref.commit).toBe(afterSha);
      expect(ref.status).toBe('merged');
    }
    assertTimings(report);
    expect(report.tests?.count).toBe(3);
    expect(report.tests?.detected).toBe(true);
    expect(report.tests?.exitCode).toBe(0);
    expect(report.conflictedFiles).toEqual([]);
    expect(report.error).toBeNull();

    expect(gitText(fixture.repo, ['rev-list', '--count', `${beforeSha}..HEAD`])).toBe('1');
    expect(parentCount(fixture.repo)).toBe(1);
    expect(countLines(fixture.hookLog) - hookBefore).toBe(1);
    expect(countLines(fixture.prepareLog) - prepareBefore).toBe(1);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);

    const message = commitMessage(fixture.repo);
    expect(trailersIn(message)).toEqual(
      names.map((name) => `Integrated-Ref: ${name} ${tips[name]}`),
    );
    expect(parseTrailersWithGit(message)).toEqual(trailersIn(message));

    for (const name of names) {
      expect(readRepoFile(fixture.repo, `src/${name}.feature`)).toContain(`Feature: ${name}`);
    }
    const shared = readRepoFile(fixture.repo, 'src/shared.ts');
    expect(shared).toContain("'branch-0'");
    expect(shared).toContain("'branch-7'");
    expect(shared).toContain("'branch-14'");
    expect(gitText(fixture.repo, ['ls-files', 'generated'])).toBe('');
    const generated = readRepoFile(fixture.repo, 'generated/registry.txt');
    for (const name of names) {
      expect(generated).toContain(`src/${name}.feature`);
    }
    expect(generated).toContain('src/base.feature');

    expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(statusPorcelain(fixture.repo)).toBe('');

    const fileReport = readReportFile(
      path.join(fixture.gitDir, 'intentmeans-integrate-report.json'),
    );
    expect(fileReport.status).toBe('success');
    expect(fileReport.headSha).toBe(afterSha);
    expect(fileReport.refs.map((ref) => ref.sha)).toEqual(names.map((name) => tips[name]));
    expect(fileReport.tests?.count).toBe(3);
    assertTimings(fileReport);
  }, 30000);

  it('per-branch integrates three branches as three merge commits', async () => {
    const fixture = await createFixture();
    const { names, tips, beforeSha } = createStandardBranches(fixture);
    const lockPath = path.join(fixture.outside, 'per-branch.lock');
    const hookBefore = countLines(fixture.hookLog);
    const prepareBefore = countLines(fixture.prepareLog);
    const result = await runIntegrate(
      fixture.repo,
      [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        'per-branch',
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        lockedTestCommand(fixture),
        '--lock-path',
        lockPath,
        '--json',
      ],
      { TEST_LOCK_PATH: lockPath },
    );
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('success');
    expect(report.mode).toBe('per-branch');
    assertTimings(report);
    expect(
      gitText(fixture.repo, ['rev-list', '--count', '--first-parent', `${beforeSha}..HEAD`]),
    ).toBe('3');
    expect(countLines(fixture.hookLog) - hookBefore).toBe(3);
    expect(countLines(fixture.prepareLog) - prepareBefore).toBe(3);
    expect(existsSync(lockPath)).toBe(false);

    const mergeCommits = gitText(fixture.repo, [
      'rev-list',
      '--reverse',
      '--first-parent',
      `${beforeSha}..HEAD`,
    ]).split('\n');
    expect(mergeCommits).toHaveLength(3);
    mergeCommits.forEach((commitSha, index) => {
      const name = names[index] ?? '';
      expect(parentCount(fixture.repo, commitSha)).toBe(2);
      const message = commitMessage(fixture.repo, commitSha);
      expect(trailersIn(message)).toEqual([`Integrated-Ref: ${name} ${tips[name]}`]);
      expect(report.refs[index]?.commit).toBe(commitSha);
      expect(report.refs[index]?.status).toBe('merged');
      expect(report.refs[index]?.sha).toBe(tips[name]);
    });
    const shared = readRepoFile(fixture.repo, 'src/shared.ts');
    expect(shared).toContain("'branch-0'");
    expect(shared).toContain("'branch-7'");
    expect(shared).toContain("'branch-14'");
    expect(statusPorcelain(fixture.repo)).toBe('');
    expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
  }, 30000);

  for (const mode of ['batch', 'per-branch'] as const) {
    it(`auto-combines independent insertions at the same point in ${mode} mode`, async () => {
      const fixture = await createFixture();
      const members: Record<string, string> = {
        'insert-alpha': 'alpha: string;',
        'insert-beta': 'beta: number;',
        'insert-gamma': 'gamma: boolean;',
      };
      const names = Object.keys(members);
      for (const name of names) {
        createBranch(fixture, name, {
          'src/registry.ts': insertionRegistry(members[name] ?? ''),
        });
      }
      const beforeSha = advanceMain(fixture, {
        'src/advance.ts': 'export const advanced = true;\n',
      });
      void beforeSha;
      const result = await runIntegrate(fixture.repo, [
        '--repo',
        fixture.repo,
        '--refs',
        names.join(','),
        '--mode',
        mode,
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        testPassCommand(fixture),
        '--json',
      ]);
      assertRun(result, 0);
      const report = parseReport(result.stdout);
      expect(report.refs.some((ref) => ref.status === 'combined')).toBe(true);
      const content = gitText(fixture.repo, ['show', 'HEAD:src/registry.ts']);
      for (const member of Object.values(members)) {
        expect(content).toContain(member);
      }
      expect(content).not.toContain('<<<<<<<');
      expect(statusPorcelain(fixture.repo)).toBe('');
    }, 30000);
  }

  for (const mode of ['batch', 'per-branch'] as const) {
    it(`unresolvable same-line conflict in ${mode} mode exits 3 and keeps earlier work`, async () => {
      const fixture = await createFixture();
      createBranch(fixture, 'good-one', {
        'src/good.ts': 'export const good = true;\n',
      });
      createBranch(fixture, 'change-a', {
        'src/registry.ts': registryWithMode('a'),
      });
      createBranch(fixture, 'change-b', {
        'src/registry.ts': registryWithMode('b'),
      });
      const beforeSha = advanceMain(fixture, {
        'src/advance.ts': 'export const advanced = true;\n',
      });
      const result = await runIntegrate(fixture.repo, [
        '--repo',
        fixture.repo,
        '--refs',
        'good-one,change-a,change-b',
        '--mode',
        mode,
        '--prepare',
        regenerateCommand(fixture),
        '--test-cmd',
        testPassCommand(fixture),
        '--json',
      ]);
      assertRun(result, 3);
      const report = parseReport(result.stdout);
      expect(report.status).toBe('failed');
      expect(report.exitCode).toBe(3);
      expect(report.stage).toBe('combine');
      expect(report.conflictedFiles).toContain('src/registry.ts');
      expect(report.refs.find((ref) => ref.ref === 'change-b')?.status).toBe('failed');
      expect(readRepoFile(fixture.repo, 'src/registry.ts')).toContain('<<<<<<<');
      expect(unmergedNames(fixture.repo)).toContain('src/registry.ts');
      expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
      expect(readRepoFile(fixture.repo, 'src/good.ts')).toContain('export const good');
      if (mode === 'batch') {
        expect(headSha(fixture.repo)).toBe(beforeSha);
        expect(stagedNames(fixture.repo)).toContain('src/good.ts');
      } else {
        expect(gitText(fixture.repo, ['show', 'HEAD:src/good.ts'])).toContain('export const good');
      }
    }, 30000);
  }

  it('batch keeps ancestry for stacked refs that edit the same line', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'stack-one', { 'src/shared.ts': sharedContent({ 3: 'one' }) });
    const second = createBranch(
      { ...fixture, baseSha: gitText(fixture.repo, ['rev-parse', 'stack-one']) },
      'stack-two',
      { 'src/shared.ts': sharedContent({ 3: 'two' }) },
    );
    const before = advanceMain(fixture, { 'src/advance.ts': 'export const advanced = true;\n' });

    const result = await runIntegrate(fixture.repo, [
      '--refs=stack-one,stack-two',
      `--prepare=${regenerateCommand(fixture)}`,
      '--json',
    ]);

    assertRun(result, 0);
    expect(parseReport(result.stdout).refs.map((ref) => ref.sha)).toContain(second);
    expect(readRepoFile(fixture.repo, 'src/shared.ts')).toBe(sharedContent({ 3: 'two' }));
    expect(gitText(fixture.repo, ['rev-list', '--count', `${before}..HEAD`])).toBe('1');
  }, 30000);
});
