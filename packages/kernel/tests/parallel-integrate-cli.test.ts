import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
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
  writeTextFile,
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

  for (const mode of ['batch', 'per-branch'] as const) {
    it(`preflight refuses a detached HEAD in ${mode} mode with exit 2`, async () => {
      const fixture = await createFixture();
      const { names, beforeSha } = createOneBranch(fixture);
      gitText(fixture.repo, ['checkout', '--detach', 'HEAD']);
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
      assertRun(result, 2);
      const report = parseReport(result.stdout);
      expect(report.stage).toBe('preflight');
      expect(report.error ?? '').toContain('detached');
      expect(report.branch ?? null).toBeNull();
      expect(headSha(fixture.repo)).toBe(beforeSha);
      // Still detached at the same sha: no orphaned integration commit.
      expect(gitResult(fixture.repo, ['symbolic-ref', '-q', 'HEAD']).code).not.toBe(0);
      expect(statusPorcelain(fixture.repo)).toBe('');
    }, 30000);
  }

  it('spine file-count evidence satisfies the zero-test guard and is labelled', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const spineTest = writeNodeScript(
      fixture.outside,
      'test-spine.mjs',
      [
        "console.log('unit: mode=full includedFiles=3 selectedTestFiles=3');",
        "console.log('admin-ui: @scope/pkg files=2 ranTestFiles=2 exit=0');",
        "console.log('unit PASS 1.0s');",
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
      regenerateCommand(fixture),
      '--test-cmd',
      nodeCommand(spineTest),
      '--min-tests',
      '5',
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.tests?.count).toBe(5);
    expect(report.tests?.matchedPattern).toBe('spine-files');
    expect(report.tests?.evidence).toBe('file-count');
  }, 30000);

  it('--parallel-prepare runs prepare commands concurrently', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const logPath = path.join(fixture.outside, 'parallel-prepare.log');
    writeTextFile(logPath, '');
    const sleepyPrepare = (label: string, fileName: string): string =>
      writeNodeScript(
        fixture.outside,
        fileName,
        [
          "import { appendFileSync } from 'node:fs';",
          "const log = process.env.PARALLEL_PREPARE_LOG ?? '';",
          `appendFileSync(log, 'start ${label} ' + String(Date.now()) + '\\n');`,
          'await new Promise((resolve) => { setTimeout(resolve, 700); });',
          `appendFileSync(log, 'end ${label} ' + String(Date.now()) + '\\n');`,
          '',
        ].join('\n'),
      );
    const alpha = sleepyPrepare('alpha', 'prepare-alpha.mjs');
    const beta = sleepyPrepare('beta', 'prepare-beta.mjs');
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
        '--prepare',
        nodeCommand(alpha),
        '--prepare',
        nodeCommand(beta),
        '--parallel-prepare',
        '--test-cmd',
        testPassCommand(fixture),
        '--json',
      ],
      { PARALLEL_PREPARE_LOG: logPath },
    );
    assertRun(result, 0);
    expect(parseReport(result.stdout).status).toBe('success');
    const stamps = new Map<string, number>();
    for (const line of readFileSync(logPath, 'utf8').split('\n')) {
      const [phase, label, stamp] = line.split(' ');
      if (phase && label && stamp) {
        stamps.set(`${phase}-${label}`, Number(stamp));
      }
    }
    const alphaStart = stamps.get('start-alpha');
    const alphaEnd = stamps.get('end-alpha');
    const betaStart = stamps.get('start-beta');
    const betaEnd = stamps.get('end-beta');
    expect([alphaStart, alphaEnd, betaStart, betaEnd]).not.toContain(undefined);
    // Serial execution would finish alpha before beta starts; concurrent
    // execution overlaps the two sleep windows.
    expect(alphaStart).toBeLessThan(betaEnd ?? 0);
    expect(betaStart).toBeLessThan(alphaEnd ?? 0);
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

describe('integrate-parallel CLI: custom test count patterns', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  // Passes config validation (no quantified group with a quantified or
  // alternation body) but backtracks polynomially on `1` followed by many
  // `a`s with no trailing `b`.
  const BACKTRACKING_PATTERN = String.raw`^(\d+)a*a*a*a*a*a*b$`;

  async function runWithPatterns(
    scriptName: string,
    scriptBody: string,
    patterns: string[],
  ): Promise<{ result: Awaited<ReturnType<typeof runIntegrate>> }> {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const testScript = writeNodeScript(fixture.outside, scriptName, scriptBody);
    const configPath = path.join(fixture.outside, 'integrate.json');
    writeTextFile(
      configPath,
      `${JSON.stringify({ refs: names, mode: 'batch', testCountPatterns: patterns }, null, 2)}\n`,
    );
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--config',
      configPath,
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      nodeCommand(testScript),
      '--json',
    ]);
    return { result };
  }

  it('times out a polynomially backtracking pattern and fails the zero-test guard naming it', async () => {
    const { result } = await runWithPatterns(
      'test-backtrack.mjs',
      "console.log('1' + 'a'.repeat(5000));\n",
      [BACKTRACKING_PATTERN],
    );
    // Completion itself is the assertion: the run ended through the vm
    // timeout path (timedOutPatterns below), not a tight wall-clock bound,
    // which would flake on a loaded machine.
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('zero-test-guard');
    expect(report.error ?? '').toContain(BACKTRACKING_PATTERN);
    expect(report.tests?.timedOutPatterns).toEqual([BACKTRACKING_PATTERN]);
    expect(result.stderr).toContain(
      `Warning: custom test count pattern(s) timed out and were ignored: ${BACKTRACKING_PATTERN}`,
    );
  }, 30000);

  it('falls through to builtin summaries after a pattern times out', async () => {
    const { result } = await runWithPatterns(
      'test-backtrack-builtin.mjs',
      ["console.log('1' + 'a'.repeat(5000));", "console.log('Tests  3 passed (3)');", ''].join(
        '\n',
      ),
      [BACKTRACKING_PATTERN],
    );
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.tests?.count).toBe(3);
    expect(report.tests?.matchedPattern).toBe('vitest-tests');
    expect(report.tests?.timedOutPatterns).toEqual([BACKTRACKING_PATTERN]);
    expect(result.stderr).toContain(
      `Warning: custom test count pattern(s) timed out and were ignored: ${BACKTRACKING_PATTERN}`,
    );
  }, 30000);

  it('counts a named count group through the vm matcher', async () => {
    const pattern = String.raw`(?<count>\d+) specs`;
    const { result } = await runWithPatterns(
      'test-named-pattern.mjs',
      ["console.log('3 specs');", "console.log('4 specs');", ''].join('\n'),
      [pattern],
    );
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.tests?.count).toBe(7);
    expect(report.tests?.matchedPattern).toBe(pattern);
    expect(report.tests?.timedOutPatterns).toBeUndefined();
  }, 30000);

  it('counts an alternation pattern through the vm matcher', async () => {
    const pattern = String.raw`ran (\d+) specs|(\d+) checks ok`;
    const { result } = await runWithPatterns(
      'test-alternation-pattern.mjs',
      [
        "console.log('ran 2 specs');",
        "console.log('3 checks ok');",
        "console.log('ran 4 specs');",
        '',
      ].join('\n'),
      [pattern],
    );
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.tests?.count).toBe(9);
    expect(report.tests?.matchedPattern).toBe(pattern);
    expect(report.tests?.timedOutPatterns).toBeUndefined();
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

  function setupCustomSquashConflict(
    fixture: Fixture,
    branchContent: string,
    mainContent: string,
    conflictStyle?: string,
  ): void {
    if (conflictStyle !== undefined) {
      gitText(fixture.repo, ['config', 'merge.conflictStyle', conflictStyle]);
    }
    const tip = createBranch(fixture, 'insert-side', {
      'src/registry.ts': branchContent,
    });
    advanceMain(fixture, {
      'src/registry.ts': mainContent,
    });
    const merge = gitResult(fixture.repo, ['merge', '--squash', tip]);
    if (merge.code === 0) {
      throw new Error(`Expected squash merge to conflict, got success: ${merge.stdout}`);
    }
    expect(unmergedNames(fixture.repo)).toContain('src/registry.ts');
  }

  function firstFileReason(stdout: string): unknown {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== 'object' || parsed === null || !('files' in parsed)) {
      return undefined;
    }
    const files: unknown = parsed.files;
    if (!Array.isArray(files)) {
      return undefined;
    }
    const file: unknown = files[0];
    if (typeof file !== 'object' || file === null || !('reason' in file)) {
      return undefined;
    }
    return file.reason;
  }

  async function expectWorkingTreeModified(repo: string, relativePath: string): Promise<void> {
    const before = readFileSync(path.join(repo, relativePath));
    const result = await runScript(COMBINE_SCRIPT, ['--repo', repo, '--json'], repo);
    assertRun(result, 1);
    expect(firstFileReason(result.stdout)).toBe('working-tree-modified');
    expect(readFileSync(path.join(repo, relativePath))).toEqual(before);
    expect(unmergedNames(repo)).toContain(relativePath);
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

  it('refuses to destroy manual working-tree edits to a conflicted file', async () => {
    const fixture = await createFixture();
    setupSquashConflict(fixture, fixture.repo);
    const conflicted = readRepoFile(fixture.repo, 'src/registry.ts');
    writeRepoFile(fixture.repo, 'src/registry.ts', `${conflicted}\n// MANUAL_EDIT_MARKER\n`);
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--json'],
      fixture.repo,
    );
    assertRun(result, 1);
    const summary = JSON.parse(result.stdout) as {
      files: { reason?: string; skipped?: boolean }[];
    };
    expect(summary.files[0]?.reason).toBe('working-tree-modified');
    expect(summary.files[0]?.skipped).toBe(true);
    const content = readRepoFile(fixture.repo, 'src/registry.ts');
    expect(content).toContain('// MANUAL_EDIT_MARKER');
    expect(content).toContain('<<<<<<<');
    expect(unmergedNames(fixture.repo)).toContain('src/registry.ts');
  }, 30000);

  it('refuses a manual edit inside the base section of a diff3 conflict', async () => {
    const fixture = await createFixture();
    setupCustomSquashConflict(
      fixture,
      REGISTRY_BASE.replace('  base: string;', '  beta: string;'),
      REGISTRY_BASE.replace('  base: string;', '  alpha: string;'),
      'diff3',
    );
    const conflicted = readRepoFile(fixture.repo, 'src/registry.ts');
    expect(conflicted).toContain('||||||| ');
    expect(conflicted).toContain('  base: string;');
    const edited = conflicted.replace(
      '\n  base: string;\n=======',
      '\n  baseEdited: string;\n=======',
    );
    expect(edited).not.toBe(conflicted);
    writeRepoFile(fixture.repo, 'src/registry.ts', edited);
    await expectWorkingTreeModified(fixture.repo, 'src/registry.ts');
  }, 30000);

  it('refuses a conflict whose opening marker is broken', async () => {
    const fixture = await createFixture();
    setupSquashConflict(fixture, fixture.repo);
    const conflicted = readRepoFile(fixture.repo, 'src/registry.ts');
    const edited = conflicted.replace(/^<<<<<<<(?: .*)$/m, '<<<<<<<BROKEN');
    expect(edited).not.toBe(conflicted);
    writeRepoFile(fixture.repo, 'src/registry.ts', edited);
    await expectWorkingTreeModified(fixture.repo, 'src/registry.ts');
  }, 30000);

  it('refuses a conflict whose closing marker was removed', async () => {
    const fixture = await createFixture();
    setupSquashConflict(fixture, fixture.repo);
    const conflicted = readRepoFile(fixture.repo, 'src/registry.ts');
    const edited = conflicted.replace(/^>>>>>>>.*\n/m, '');
    expect(edited).not.toBe(conflicted);
    expect(edited).not.toContain('>>>>>>>');
    writeRepoFile(fixture.repo, 'src/registry.ts', edited);
    await expectWorkingTreeModified(fixture.repo, 'src/registry.ts');
  }, 30000);

  it.each(['diff3', 'zdiff3'])(
    'resolves an untouched %s conflict with a shared first inserted line',
    async (conflictStyle) => {
      const fixture = await createFixture();
      setupCustomSquashConflict(
        fixture,
        insertionRegistry('// shared comment\n  alpha: string;'),
        insertionRegistry('// shared comment\n  mainline: string;'),
        conflictStyle,
      );
      if (conflictStyle === 'zdiff3') {
        const conflictedBefore = readRepoFile(fixture.repo, 'src/registry.ts');
        expect(conflictedBefore.indexOf('// shared comment')).toBeLessThan(
          conflictedBefore.indexOf('<<<<<<<'),
        );
      }
      const result = await runScript(
        COMBINE_SCRIPT,
        ['--repo', fixture.repo, '--json'],
        fixture.repo,
      );
      assertRun(result, 0);
      expect(firstFileReason(result.stdout)).not.toBe('working-tree-modified');
      expect(result.stdout).toContain('"sectionsResolved": 1');
      const content = readRepoFile(fixture.repo, 'src/registry.ts');
      expect(content).toContain('mainline: string;');
      expect(content).toContain('alpha: string;');
      expect(content).not.toContain('<<<<<<<');
      expect(unmergedNames(fixture.repo)).toBe('');
    },
    30000,
  );

  it('does not report a CRLF-rewritten untouched conflict as modified', async () => {
    const fixture = await createFixture();
    setupSquashConflict(fixture, fixture.repo);
    const conflicted = readRepoFile(fixture.repo, 'src/registry.ts');
    writeRepoFile(fixture.repo, 'src/registry.ts', conflicted.replace(/\n/g, '\r\n'));
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--json'],
      fixture.repo,
    );
    assertRun(result, 0);
    expect(firstFileReason(result.stdout)).not.toBe('working-tree-modified');
    expect(result.stdout).toContain('"sectionsResolved": 1');
    const content = readRepoFile(fixture.repo, 'src/registry.ts');
    expect(content).toContain('mainline: string;');
    expect(content).toContain('alpha: string;');
    expect(content).not.toContain('<<<<<<<');
    expect(unmergedNames(fixture.repo)).toBe('');
  }, 30000);

  it('replay --out refuses to follow a symlinked directory outside --out', async () => {
    const fixture = await createFixture();
    const branchTip = createBranch(fixture, 'insert-side', {
      'src/registry.ts': insertionRegistry('alpha: string;'),
    });
    const mainTip = advanceMain(fixture, {
      'src/registry.ts': insertionRegistry('mainline: string;'),
    });
    const outDir = path.join(fixture.outside, 'replay-out');
    const victimDir = path.join(fixture.outside, 'victim');
    mkdirSync(outDir, { recursive: true });
    writeTextFile(path.join(victimDir, 'src', 'registry.ts'), 'VICTIM SENTINEL\n');
    symlinkSync(victimDir, path.join(outDir, 'src'), 'dir');
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--replay', mainTip, branchTip, '--out', outDir, '--json'],
      fixture.repo,
    );
    assertRun(result, 2);
    expect(result.stderr).toContain('outside');
    expect(readRepoFile(fixture.outside, 'victim/src/registry.ts')).toBe('VICTIM SENTINEL\n');
  }, 30000);

  it('loads the kernel TypeScript source in a copied tree without a built dist', async () => {
    const fixture = await createFixture();
    const branchTip = createBranch(fixture, 'insert-side', {
      'src/registry.ts': insertionRegistry('alpha: string;'),
    });
    const mainTip = advanceMain(fixture, {
      'src/registry.ts': insertionRegistry('mainline: string;'),
    });
    // Copy only the script and its `packages/kernel/src` fallback tree into a
    // fresh root with no `dist` and no `@intentmeans/kernel` package, so the
    // child process must use loadKernel's source fallback (which imports
    // packages/kernel/src/merge-insertions.ts) instead of the built kernel.
    // The real dist in this repository is neither used nor touched.
    const unbuiltRoot = path.join(fixture.outside, 'unbuilt-kernel');
    const copiedScript = path.join(unbuiltRoot, 'scripts/combine-insertions.mjs');
    mkdirSync(path.dirname(copiedScript), { recursive: true });
    copyFileSync(COMBINE_SCRIPT, copiedScript);
    const repoRoot = path.resolve(path.dirname(COMBINE_SCRIPT), '..');
    cpSync(
      path.join(repoRoot, 'packages/kernel/src'),
      path.join(unbuiltRoot, 'packages/kernel/src'),
      { recursive: true },
    );
    expect(existsSync(path.join(unbuiltRoot, 'packages/kernel/dist'))).toBe(false);
    const result = await runScript(
      copiedScript,
      ['--repo', fixture.repo, '--replay', mainTip, branchTip, '--json'],
      fixture.repo,
    );
    assertRun(result, 0);
    const summary = JSON.parse(result.stdout) as { sectionsResolved: number };
    expect(summary.sectionsResolved).toBeGreaterThanOrEqual(1);
  }, 30000);
});

describe('integrate-parallel CLI: repo manifest (intentmeans.json)', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  function manifestFor(fixture: Fixture, overrides: Record<string, unknown> = {}): object {
    return {
      schema_version: 1,
      project_id: 'prj_cli_manifest',
      repo_slug: 'acme/cli-manifest',
      workflow_mode: 'pr_gated',
      test: { command: testPassCommand(fixture), min_test_count: 3 },
      integration: { commit_prefix: 'feat(manifest):' },
      ...overrides,
    };
  }

  function commitManifest(fixture: Fixture, manifest: object): void {
    advanceMain(fixture, {
      'intentmeans.json': `${JSON.stringify(manifest, null, 2)}\n`,
    });
  }

  it('uses manifest test command, min_test_count and commit prefix when CLI flags are absent', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const manifest = manifestFor(fixture);
    commitManifest(fixture, manifest);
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
    const report = parseReport(result.stdout);
    expect(report.tests?.command).toBe(testPassCommand(fixture));
    expect(report.tests?.minTestCount).toBe(3);
    expect(commitMessage(fixture.repo)).toContain('feat(manifest): combine 1 parallel branch');
    // No co-change pairs declared: the additive field stays absent.
    expect(report.co_change_warnings).toBeUndefined();
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('lets explicit CLI flags override manifest defaults', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const failingTest = writeNodeScript(
      fixture.outside,
      'test-manifest-fail.mjs',
      'process.exit(9);\n',
    );
    commitManifest(
      fixture,
      manifestFor(fixture, {
        test: { command: nodeCommand(failingTest), min_test_count: 99 },
        integration: { commit_prefix: 'feat(manifest):' },
      }),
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
      testPassCommand(fixture),
      '--min-tests',
      '1',
      '--message-prefix',
      'feat(cli):',
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.tests?.command).toBe(testPassCommand(fixture));
    expect(report.tests?.minTestCount).toBe(1);
    expect(commitMessage(fixture.repo)).toContain('feat(cli): combine 1 parallel branch');
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('loads an explicit --manifest path outside the repo', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const manifestPath = path.join(fixture.outside, 'custom-manifest.json');
    writeTextFile(
      manifestPath,
      `${JSON.stringify(
        manifestFor(fixture, { test: { command: testPassCommand(fixture), min_test_count: 2 } }),
        null,
        2,
      )}\n`,
    );
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--manifest',
      manifestPath,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.tests?.command).toBe(testPassCommand(fixture));
    expect(report.tests?.minTestCount).toBe(2);
  }, 30000);

  it('refuses a missing explicit --manifest path at the config stage', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--manifest',
      path.join(fixture.outside, 'missing.json'),
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--json',
    ]);
    assertRun(result, 2);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('config');
    expect(report.error ?? '').toContain('Manifest file not found');
  }, 30000);

  it('refuses an invalid auto-discovered intentmeans.json at the config stage', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    commitManifest(fixture, {
      schema_version: 2,
      project_id: 'p',
      repo_slug: 'a/b',
      workflow_mode: 'pr_gated',
    });
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--json',
    ]);
    assertRun(result, 2);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('config');
    expect(report.error ?? '').toContain('schema_version must be 1');
  }, 30000);

  function coChangeManifest(fixture: Fixture): object {
    return manifestFor(fixture, {
      co_change_pairs: [
        {
          id: 'shared-registry',
          label: 'Shared values and registry',
          left_paths: ['src/shared.ts'],
          right_paths: ['src/registry.ts'],
          rationale: 'Registry changes must accompany shared value changes',
        },
      ],
    });
  }

  it('reports a one-sided co-change pair without failing the integration', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'left-only', {
      'src/shared.ts': 'export const sharedValues = [99];\n',
    });
    commitManifest(fixture, coChangeManifest(fixture));
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      'left-only',
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.co_change_warnings).toHaveLength(1);
    expect(report.co_change_warnings?.[0]).toMatchObject({
      id: 'shared-registry',
      pair_id: 'shared-registry',
      touched_side: 'left',
      missing_side: 'right',
      touched_paths: ['src/shared.ts'],
      expected_counterpart_paths: ['src/registry.ts'],
    });
    expect(result.stderr).toContain('Warning: co-change pair "shared-registry"');
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('fails at the co-change-check stage with --strict-co-change', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'left-only', {
      'src/shared.ts': 'export const sharedValues = [99];\n',
    });
    commitManifest(fixture, coChangeManifest(fixture));
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      'left-only',
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--strict-co-change',
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('co-change-check');
    expect(report.error ?? '').toContain('Co-change check failed');
    expect(report.co_change_warnings).toHaveLength(1);
  }, 30000);

  it('reports an empty co_change_warnings array when both sides changed', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'both-sides', {
      'src/shared.ts': 'export const sharedValues = [99];\n',
      'src/registry.ts': `${REGISTRY_BASE}// touched\n`,
    });
    commitManifest(fixture, coChangeManifest(fixture));
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      'both-sides',
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.co_change_warnings).toEqual([]);
    expect(result.stderr).not.toContain('co-change pair');
  }, 30000);
});

describe('JSON package.json combining through the CLIs', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  const BASE_PACKAGE_JSON = [
    '{',
    '  "name": "fixture-app",',
    '  "scripts": {',
    '    "test": "vitest"',
    '  }',
    '}',
    '',
  ].join('\n');

  function packageJsonWithScript(key: string, value: string): string {
    return [
      '{',
      '  "name": "fixture-app",',
      '  "scripts": {',
      '    "test": "vitest",',
      `    "${key}": "${value}"`,
      '  }',
      '}',
      '',
    ].join('\n');
  }

  function setupPackageJsonSquashConflict(
    fixture: Fixture,
    mainScript: { key: string; value: string },
    branchScript: { key: string; value: string },
  ): void {
    fixture.baseSha = advanceMain(fixture, { 'package.json': BASE_PACKAGE_JSON });
    const tip = createBranch(fixture, 'json-side', {
      'package.json': packageJsonWithScript(branchScript.key, branchScript.value),
    });
    advanceMain(fixture, {
      'package.json': packageJsonWithScript(mainScript.key, mainScript.value),
    });
    const merge = gitResult(fixture.repo, ['merge', '--squash', tip]);
    if (merge.code === 0) {
      throw new Error(`Expected squash merge to conflict, got success: ${merge.stdout}`);
    }
    expect(unmergedNames(fixture.repo)).toContain('package.json');
  }

  it('integrates two branches that each append a different package.json script', async () => {
    const fixture = await createFixture();
    fixture.baseSha = advanceMain(fixture, { 'package.json': BASE_PACKAGE_JSON });
    createBranch(fixture, 'json-alpha', {
      'package.json': packageJsonWithScript('build', 'tsc'),
    });
    createBranch(fixture, 'json-beta', {
      'package.json': packageJsonWithScript('lint', 'eslint'),
    });
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      'json-alpha,json-beta',
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      testPassCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    expect(parseReport(result.stdout).status).toBe('success');
    const integrated: unknown = JSON.parse(readRepoFile(fixture.repo, 'package.json'));
    expect(integrated).toEqual({
      name: 'fixture-app',
      scripts: { test: 'vitest', build: 'tsc', lint: 'eslint' },
    });
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('combine-insertions refuses the same script key added by both sides', async () => {
    const fixture = await createFixture();
    setupPackageJsonSquashConflict(
      fixture,
      { key: 'coverage', value: 'main' },
      { key: 'coverage', value: 'branch' },
    );
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--json'],
      fixture.repo,
    );
    assertRun(result, 1);
    const summary: {
      sectionsLeft: number;
      files: { path: string; sections: { reason: string }[] }[];
    } = JSON.parse(result.stdout);
    expect(summary.sectionsLeft).toBe(1);
    expect(summary.files[0]?.path).toBe('package.json');
    expect(summary.files[0]?.sections[0]?.reason).toBe('conflicting-names');
    expect(readRepoFile(fixture.repo, 'package.json')).toContain('<<<<<<<');
    expect(unmergedNames(fixture.repo)).toContain('package.json');
  }, 30000);

  it('combine-insertions refuses a manual edit inside the conflict markers', async () => {
    const fixture = await createFixture();
    setupPackageJsonSquashConflict(
      fixture,
      { key: 'build', value: 'tsc' },
      { key: 'lint', value: 'eslint' },
    );
    const conflicted = readRepoFile(fixture.repo, 'package.json');
    const edited = conflicted.replace('"build": "tsc"', '"build": "tsc-manual-edit"');
    expect(edited).not.toBe(conflicted);
    writeRepoFile(fixture.repo, 'package.json', edited);
    const editedBytes = readFileSync(path.join(fixture.repo, 'package.json'));
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--json'],
      fixture.repo,
    );
    assertRun(result, 1);
    const summary: { files: { reason?: string }[] } = JSON.parse(result.stdout);
    expect(summary.files[0]?.reason).toBe('working-tree-modified');
    expect(readFileSync(path.join(fixture.repo, 'package.json'))).toEqual(editedBytes);
    expect(unmergedNames(fixture.repo)).toContain('package.json');
  }, 30000);

  it('combine-insertions combines different script keys added by both sides', async () => {
    const fixture = await createFixture();
    setupPackageJsonSquashConflict(
      fixture,
      { key: 'build', value: 'tsc' },
      { key: 'lint', value: 'eslint' },
    );
    const result = await runScript(
      COMBINE_SCRIPT,
      ['--repo', fixture.repo, '--json'],
      fixture.repo,
    );
    assertRun(result, 0);
    const integrated: unknown = JSON.parse(readRepoFile(fixture.repo, 'package.json'));
    expect(integrated).toEqual({
      name: 'fixture-app',
      scripts: { test: 'vitest', build: 'tsc', lint: 'eslint' },
    });
    expect(unmergedNames(fixture.repo)).toBe('');
  }, 30000);
});
