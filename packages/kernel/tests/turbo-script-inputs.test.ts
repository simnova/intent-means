import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Kernel tests spawn root scripts/ files (for example scripts/lan-cli-ergonomics.test.mjs),
// and those scripts import or spawn other scripts/ files (for example scripts/lan-client.mjs).
// Turbo only hashes files listed for @intentmeans/kernel#test, so any root script the
// kernel suite executes must be declared there or edits to it replay a stale cache hit.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const scriptsDir = path.join(repoRoot, 'scripts');

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

function referencedScripts(text: string, scriptNames: readonly string[]): string[] {
  return scriptNames.filter((name) => text.includes(name));
}

describe('turbo inputs for @intentmeans/kernel#test', () => {
  it('declares every root scripts/*.mjs executed by the kernel tests, including transitive script dependencies', () => {
    const scriptNames = readdirSync(scriptsDir).filter((name) => name.endsWith('.mjs'));
    const kernelTestFiles = [
      ...listFiles(path.join(repoRoot, 'packages/kernel/tests')),
      ...listFiles(path.join(repoRoot, 'packages/kernel/src')).filter((file) =>
        file.endsWith('.test.ts'),
      ),
    ].filter((file) => /\.tsx?$/.test(file));

    const pending: string[] = [];
    for (const file of kernelTestFiles) {
      pending.push(...referencedScripts(readFileSync(file, 'utf8'), scriptNames));
    }
    const closure = new Set<string>();
    while (pending.length > 0) {
      const name = pending.pop() as string;
      if (closure.has(name)) continue;
      closure.add(name);
      pending.push(
        ...referencedScripts(readFileSync(path.join(scriptsDir, name), 'utf8'), scriptNames),
      );
    }
    expect(closure.size).toBeGreaterThan(0);

    const turbo = JSON.parse(readFileSync(path.join(repoRoot, 'turbo.json'), 'utf8')) as {
      globalDependencies?: string[];
      tasks?: Record<string, { inputs?: string[] }>;
    };
    const declared = new Set(
      [
        ...(turbo.tasks?.['@intentmeans/kernel#test']?.inputs ?? []),
        ...(turbo.globalDependencies ?? []),
      ]
        .map((input) => input.replace(/^\$TURBO_ROOT\$\//, ''))
        .filter((input) => input.startsWith('scripts/'))
        .map((input) => input.slice('scripts/'.length)),
    );
    const missing = [...closure].filter((name) => !declared.has(name)).sort();
    expect(
      missing,
      `Add these to turbo.json tasks["@intentmeans/kernel#test"].inputs: ${missing.join(', ')}`,
    ).toEqual([]);
  });
});
