import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/mcp-stdio.test.mjs spawns the stdio bridge from scripts/mcp-stdio.mjs
// against a local HTTP server. The kernel vitest config only includes
// packages/kernel tests, so this wrapper runs that suite inside CI; without
// it, regressions in the bridge's error handling would pass unnoticed.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function runScriptSuite(script: string) {
  const result = spawnSync(process.execPath, ['--test', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, CI: '1' },
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  expect(result.status, output).toBe(0);
  expect(output).toMatch(/fail 0/);
}

describe('scripts/mcp-stdio.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/mcp-stdio.test.mjs');
  }, 120_000);
});
