import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/integrate-parallel.test.mjs, scripts/sync-parallel.test.mjs, and
// scripts/parallel-metrics.test.mjs exercise the parallel-worker CLIs
// (scripts/integrate-parallel.mjs, scripts/sync-parallel.mjs, and
// scripts/parallel-metrics.mjs) against temporary git repositories and fake
// coordinators. The kernel vitest config only includes packages/kernel
// tests, so these wrappers run those suites inside CI; without them,
// regressions in publish/status sequencing, evidence recording, or metrics
// aggregation would pass unnoticed.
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

describe('scripts/integrate-parallel.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/integrate-parallel.test.mjs');
  }, 300_000);
});

describe('scripts/sync-parallel.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/sync-parallel.test.mjs');
  }, 300_000);
});

describe('scripts/parallel-metrics.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/parallel-metrics.test.mjs');
  }, 180_000);
});
