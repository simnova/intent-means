import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// scripts/lan-dm.test.mjs covers persistent agent identities and private DMs
// (scripts/lan-agent-dm.mjs). The kernel vitest config only includes
// packages/kernel tests, so this wrapper runs that suite inside CI.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('scripts/lan-dm*.test.mjs (agent identities, private DMs, launcher/inbox/context integration)', () => {
  it('passes', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--test',
        'scripts/lan-dm.test.mjs',
        'scripts/lan-dm-integration.test.mjs',
        'scripts/lan-dm-context.test.mjs',
      ],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, CI: '1' },
      },
    );
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/fail 0/);
  }, 120_000);
});
