import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/precommit-hook.test.mjs asserts .githooks/pre-commit runs every
// gate through the packageManager-pinned pnpm and keeps nested bare `pnpm`
// calls (turbo package scripts, `pnpm --filter`, the audit step) on that
// pinned version. scripts/snyk-code.test.mjs covers how reviewed Snyk findings
// are matched. The architecture vitest config only includes this package's
// tests, so this wrapper runs those suites inside CI; without it, regressions
// would pass unnoticed.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe.each(['precommit-hook', 'snyk-code'])('scripts/%s.test.mjs', (name) => {
  it('passes', () => {
    const result = spawnSync(process.execPath, ['--test', `scripts/${name}.test.mjs`], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, CI: '1' },
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/fail 0/);
  }, 120_000);
});
