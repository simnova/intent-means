import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  advanceMain,
  assertRun,
  COMBINE_SCRIPT,
  cleanupTmpRoots,
  commitMessage,
  createBranch,
  createFixture,
  createOneBranch,
  type Fixture,
  gitResult,
  gitText,
  headSha,
  insertionRegistry,
  nodeCommand,
  parentCount,
  parseReport,
  REGISTRY_BASE,
  readRepoFile,
  regenerateCommand,
  runIntegrate,
  runScript,
  statusPorcelain,
  testPassCommand,
  trailersIn,
  unmergedNames,
  writeNodeScript,
  writeRepoFile,
} from './helpers/parallel-integrate-fixture.js';

describe('integrate-parallel CLI: preflight and options', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  it('preflight refuses a dirty tree with exit 2 and changes nothing', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    writeRepoFile(fixture.repo, 'src/registry.ts', `${REGISTRY_BASE}// dirty\n`);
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
    assertRun(result, 2);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('preflight');
    expect(report.error ?? '').toContain('not clean');
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(readRepoFile(fixture.repo, 'src/registry.ts')).toContain('// dirty');
  }, 30000);

  it('preflight refuses an unknown ref with exit 2 and changes nothing', async () => {
    const fixture = await createFixture();
    const { beforeSha } = createOneBranch(fixture);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      'no-such-branch',
      '--mode',
      'batch',
      '--json',
    ]);
    assertRun(result, 2);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('preflight');
    expect(report.error ?? '').toContain('no-such-branch');
    expect(report.refs[0]?.status).toBe('failed');
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('refuses to run with HUSKY=0 in the environment', async () => {
    const fixture = await createFixture();
    const { names, beforeSha } = createOneBranch(fixture);
    const result = await runIntegrate(
      fixture.repo,
      ['--repo', fixture.repo, '--refs', names.join(','), '--mode', 'batch', '--json'],
      { HUSKY: '0' },
    );
    assertRun(result, 2);
    expect(result.stderr).toContain('HUSKY=0');
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('--dry-run validates and resolves refs but changes nothing', async () => {
    const fixture = await createFixture();
    const { names, tips, beforeSha } = createOneBranch(fixture);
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
      '--dry-run',
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('dry-run');
    expect(report.exitCode).toBe(0);
    expect(report.baseSha).toBe(beforeSha);
    expect(report.headSha).toBe(beforeSha);
    expect(report.refs[0]?.sha).toBe(tips[names[0] ?? '']);
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(statusPorcelain(fixture.repo)).toBe('');
    expect(gitText(fixture.repo, ['symbolic-ref', '-q', 'HEAD'])).toBe('refs/heads/main');
    expect(existsSync(path.join(fixture.gitDir, 'intentmeans-integrate-report.json'))).toBe(false);
  }, 30000);

  it('auto-loads the config file and lets CLI flags override it', async () => {
    const fixture = await createFixture();
    const name = 'config-branch';
    const tip = createBranch(fixture, name, {
      [`src/${name}.feature`]: `Feature: ${name}\n`,
    });
    const failingPrepare = writeNodeScript(
      fixture.outside,
      'prepare-config-fail.mjs',
      "process.stderr.write('config prepare must be overridden\\n');\nprocess.exit(9);\n",
    );
    const config = {
      refs: [name],
      mode: 'per-branch',
      prepareCommands: [nodeCommand(failingPrepare)],
      fullTestCommand: testPassCommand(fixture),
      minTestCount: 1,
    };
    advanceMain(fixture, {
      '.intentmeans/integrate.json': `${JSON.stringify(config, null, 2)}\n`,
    });
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.mode).toBe('batch');
    expect(report.refs).toHaveLength(1);
    expect(report.refs[0]?.sha).toBe(tip);
    expect(report.tests?.count).toBe(3);
    expect(parentCount(fixture.repo)).toBe(1);
    expect(trailersIn(commitMessage(fixture.repo))).toEqual([`Integrated-Ref: ${name} ${tip}`]);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('--help exits 0 and an unknown flag exits 2', async () => {
    const fixture = await createFixture();
    const help = await runIntegrate(fixture.repo, ['--help']);
    assertRun(help, 0);
    expect(help.stdout).toContain('Usage:');
    expect(help.stdout).toContain('--refs');
    const unknown = await runIntegrate(fixture.repo, ['--bogus-flag']);
    assertRun(unknown, 2);
    expect(unknown.stderr).toContain('Unknown option');
  }, 30000);
});

describe('combine-insertions CLI directly', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  function setupSquashConflict(fixture: Fixture, repo: string): void {
    const tip = createBranch(fixture, 'insert-side', {
      'src/registry.ts': insertionRegistry('alpha: string;'),
    });
    advanceMain(fixture, {
      'src/registry.ts': insertionRegistry('mainline: string;'),
    });
    const merge = gitResult(repo, ['merge', '--squash', tip]);
    if (merge.code === 0) {
      throw new Error(`Expected squash merge to conflict, got success: ${merge.stdout}`);
    }
    expect(unmergedNames(repo)).toContain('src/registry.ts');
  }

  it('resolves a conflicted --squash merge', async () => {
    const fixture = await createFixture();
    setupSquashConflict(fixture, fixture.repo);
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--json'],
      fixture.repo,
    );
    assertRun(result, 0);
    const summary = JSON.parse(result.stdout) as { sectionsResolved: number };
    expect(summary.sectionsResolved).toBeGreaterThanOrEqual(1);
    const content = readRepoFile(fixture.repo, 'src/registry.ts');
    expect(content).toContain('mainline: string;');
    expect(content).toContain('alpha: string;');
    expect(content).not.toContain('<<<<<<<');
    expect(unmergedNames(fixture.repo)).toBe('');
  }, 30000);

  it('exits 2 in a clean repo with no merge in progress', async () => {
    const fixture = await createFixture();
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--json'],
      fixture.repo,
    );
    assertRun(result, 2);
    expect(result.stderr).toContain('Not in the middle of a conflicted merge');
  }, 30000);

  it('resolves a conflicted --squash merge in a linked git worktree', async () => {
    const fixture = await createFixture();
    const tip = createBranch(fixture, 'insert-side', {
      'src/registry.ts': insertionRegistry('alpha: string;'),
    });
    advanceMain(fixture, {
      'src/registry.ts': insertionRegistry('mainline: string;'),
    });
    const linked = path.join(fixture.outside, 'linked');
    gitText(fixture.repo, ['worktree', 'add', linked, '-b', 'linked-main', 'HEAD']);
    const merge = gitResult(linked, ['merge', '--squash', tip]);
    if (merge.code === 0) {
      throw new Error(`Expected linked squash merge to conflict: ${merge.stdout}`);
    }
    expect(unmergedNames(linked)).toContain('src/registry.ts');
    const result = await runScript(COMBINE_SCRIPT, ['--repo', linked, '--json'], linked);
    assertRun(result, 0);
    const content = readRepoFile(linked, 'src/registry.ts');
    expect(content).toContain('mainline: string;');
    expect(content).toContain('alpha: string;');
    expect(content).not.toContain('<<<<<<<');
    expect(unmergedNames(linked)).toBe('');
  }, 30000);
});
