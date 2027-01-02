import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/lan-mission.test.mjs, scripts/lan-model.test.mjs, and
// scripts/lan-team.test.mjs spawn the LAN server from scripts/lan-server.mjs.
// scripts/lan-join-config.test.mjs uses a local stub HTTP server instead.
// The kernel vitest config only includes packages/kernel tests, so these
// wrappers run those suites inside CI; without them, server-side changes in
// scripts/lan-mission.mjs (for example the UNKNOWN_INTENT task-create
// validation) broke the suites silently.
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

describe('scripts/lan-mission.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-mission.test.mjs');
  }, 300_000);
});

describe('scripts/lan-model.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-model.test.mjs');
  }, 240_000);
});

describe('scripts/lan-join-config.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-join-config.test.mjs');
  }, 300_000);
});

describe('scripts/lan-team.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-team.test.mjs');
  }, 300_000);
});

describe('scripts/lan-plan-task.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-plan-task.test.mjs');
  }, 120_000);
});

describe('scripts/lan-team-messages.test.mjs', () => {
  it('passes', () => {
    runScriptSuite('scripts/lan-team-messages.test.mjs');
  }, 120_000);
});
