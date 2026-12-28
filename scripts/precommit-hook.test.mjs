import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const hook = readFileSync(new URL('../.githooks/pre-commit', import.meta.url), 'utf8');

test('mise branch runs pnpm via corepack (avoids mise pnpm shim)', () => {
  assert.match(
    hook,
    /mise exec node@26\.15\.1 -- corepack pnpm/,
    'hook should invoke pnpm through corepack under mise exec',
  );
  assert.doesNotMatch(
    hook,
    /mise exec node@26\.15\.1 -- pnpm\b/,
    'hook must not invoke the pnpm mise shim directly',
  );
});

test('hook keeps gate order unchanged', () => {
  const names = [...hook.matchAll(/run_step "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(names, ['lint (biome)', 'knip', 'e18e', 'audit', 'typecheck', 'test', 'build']);
});

test('mise exec corepack pnpm resolves (shim-safe path)', (t) => {
  let mise;
  try {
    mise = execFileSync('sh', ['-c', 'command -v mise'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // no mise on PATH
  }
  if (!mise) {
    t.skip('mise not installed');
    return;
  }
  const out = execFileSync('sh', ['-c', 'mise exec node@26.15.1 -- corepack pnpm --version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  assert.match(out, /^\d+\.\d+\.\d+$/);
});
