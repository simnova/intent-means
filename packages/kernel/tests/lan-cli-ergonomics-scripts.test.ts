import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('scripts/lan-cli-ergonomics.test.mjs', () => {
  it('passes', () => {
    const result = spawnSync(process.execPath, ['--test', 'scripts/lan-cli-ergonomics.test.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, CI: '1' },
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/fail 0/);
  }, 120_000);
});
