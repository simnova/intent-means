import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/machine-coord.test.mjs exercises the worker-machine coordinator CLI
// (scripts/machine-coord.mjs: run/quiesce/status/cleanup/protect/snippet)
// against temporary git worktrees. The kernel vitest config only includes
// packages/kernel tests, so this wrapper runs that suite inside CI; without
// it, regressions in worktree cleanup, protection, or snippet emission would
// pass unnoticed.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('scripts/machine-coord.test.mjs', () => {
  it('passes', () => {
    const result = spawnSync(process.execPath, ['--test', 'scripts/machine-coord.test.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, CI: '1' },
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/fail 0/);
  }, 300_000);
});
