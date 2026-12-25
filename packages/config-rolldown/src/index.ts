import { readFileSync } from 'node:fs';
import type { RolldownOptions } from 'rolldown';

export interface CreatePackageRolldownConfigOptions {
  /**
   * Entry module(s). Defaults to `src/index.ts`.
   */
  input?: string | string[] | Record<string, string>;
  /**
   * Alias for `input`.
   */
  entries?: string | string[] | Record<string, string>;
  /**
   * Alias for `input`.
   */
  entry?: string | string[] | Record<string, string>;
  /**
   * Override the package.json used to determine external dependencies.
   * Defaults to `package.json` in the current working directory.
   */
  packageJson?: {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createPackageRolldownConfig(
  options: CreatePackageRolldownConfigOptions = {},
): RolldownOptions {
  const input = options.input ?? options.entries ?? options.entry ?? 'src/index.ts';

  let packageJson = options.packageJson;
  if (!packageJson) {
    packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
  }

  const externalDeps = [
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.peerDependencies ?? {}),
  ];

  const external: (string | RegExp)[] = [/^node:/, /^@intentmeans\//];
  for (const dep of externalDeps) {
    external.push(new RegExp(`^${escapeRegExp(dep)}(/.*)?$`));
  }

  return {
    platform: 'node',
    treeshake: true,
    input,
    output: {
      dir: 'dist',
      format: 'esm',
      sourcemap: true,
      cleanDir: true,
    },
    external,
  };
}
