import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/audit-records.test.mjs exercises the audit CLI
// (scripts/audit-records.mjs, `pnpm lan:audit`) against fake coordinators,
// including certificate fingerprint handling and report formatting. The
// kernel vitest config only includes packages/kernel tests, so this wrapper
// runs that suite inside CI; without it, regressions in the audit CLI's
// argument parsing, claim checks, or report output would pass unnoticed.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('scripts/audit-records.test.mjs', () => {
  it('passes', () => {
    const result = spawnSync(process.execPath, ['--test', 'scripts/audit-records.test.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, CI: '1' },
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/fail 0/);
  }, 180_000);
});
