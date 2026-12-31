import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/lan-coord.test.mjs, scripts/lan-bothy-followups.test.mjs, and
// scripts/lan-client-tasks-stalled.test.mjs exercise the coordination CLIs
// (scripts/lan-coord.mjs, scripts/lan-client.mjs) against a real LAN team
// server. The kernel vitest config only includes packages/kernel tests, so
// these wrappers run those suites inside CI; without them, regressions in
// the coordination flow (claim -> progress -> ack -> handoff, stalled and
// unacked task filters, cursor seeding) would pass unnoticed.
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

describe('scripts/lan-coord.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-coord.test.mjs');
  }, 240_000);
});

describe('scripts/lan-bothy-followups.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-bothy-followups.test.mjs');
  }, 300_000);
});

describe('scripts/lan-client-tasks-stalled.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-client-tasks-stalled.test.mjs');
  }, 120_000);
});

describe('scripts/lan-config.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-config.test.mjs');
  }, 60_000);
});
