import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanEnv } from './helpers/parallel-integrate-fixture';

// Git exports GIT_DIR, GIT_INDEX_FILE and similar to its hooks. Suites that run
// under a pre-commit hook must not let them redirect fixture commands into the
// repository being committed to. The variables here only ever point at a
// disposable repository, so a regression cannot touch a real one.
const kernelRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(kernelRoot, '../..');
const vitestCli = path.join(
  path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
  'vitest.mjs',
);

let base: string;
let outer: string;

function outerGit(...args: string[]): string {
  const result = spawnSync('git', ['-C', outer, ...args], { encoding: 'utf8', env: cleanEnv() });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function outerState() {
  const gitDir = path.join(outer, '.git');
  return {
    head: readFileSync(path.join(gitDir, 'HEAD'), 'utf8'),
    refs: outerGit('for-each-ref'),
    index: readFileSync(path.join(gitDir, 'index')).toString('hex'),
    config: readFileSync(path.join(gitDir, 'config'), 'utf8'),
  };
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'git-fixture-isolation-'));
  outer = path.join(base, 'outer');
  mkdirSync(outer);
  outerGit('init', '-q', '-b', 'main');
  outerGit('config', 'user.name', 'Outer Owner');
  outerGit('config', 'user.email', 'outer@example.invalid');
  writeFileSync(path.join(outer, 'outer.txt'), 'committed\n');
  outerGit('add', '.');
  outerGit('commit', '-q', '-m', 'outer');
  writeFileSync(path.join(outer, 'outer.txt'), 'staged\n');
  outerGit('add', '.');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('Git fixture suites under inherited hook variables', () => {
  it.each([
    {
      suite: 'worktree-cleanup.test.ts',
      cwd: kernelRoot,
      args: [
        vitestCli,
        'run',
        'tests/worktree-cleanup.test.ts',
        '-t',
        'bundles unpushed commits from a detached worktree',
      ],
      passed: /1 passed/,
    },
    {
      suite: 'machine-coord.test.mjs',
      cwd: repoRoot,
      args: [
        '--test',
        '--test-reporter=tap',
        '--test-name-pattern=cleanup is a dry run by default',
        'scripts/machine-coord.test.mjs',
      ],
      passed: /^ *ok \d+ - cleanup is a dry run by default/m,
    },
    {
      suite: 'lan-team-messages.test.mjs',
      cwd: repoRoot,
      args: [
        '--test',
        '--test-reporter=tap',
        '--test-name-pattern=restarts a finished worker in its own session',
        'scripts/lan-team-messages.test.mjs',
      ],
      passed: /^ *ok \d+ - restarts a finished worker in its own session/m,
    },
  ])('$suite passes and leaves the calling repository unchanged', ({ cwd, args, passed }) => {
    const before = outerState();
    const gitDir = path.join(outer, '.git');
    const env = cleanEnv({
      CI: '1',
      NO_COLOR: '1',
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: path.join(gitDir, 'index'),
      GIT_PREFIX: '',
    });
    // Set by the test runner; it makes a nested `node --test` skip its files.
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, args, {
      cwd,
      encoding: 'utf8',
      env,
      timeout: 80_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(outerState(), output).toEqual(before);
    expect(result.status, output).toBe(0);
    expect(output).toMatch(passed);
  });
});
