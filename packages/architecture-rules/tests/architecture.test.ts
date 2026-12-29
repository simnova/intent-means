import fs from 'node:fs';
import path from 'node:path';
import { projectFiles } from 'archunit';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const CONFIG_PACKAGES = new Set(['@intentmeans/config-typescript', '@intentmeans/config-rolldown']);

function listDirs(base: string): string[] {
  if (!fs.existsSync(base)) return [];
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name);
}

const packageNames = listDirs(path.join(ROOT, 'packages')).filter(
  (name) =>
    name !== 'config-typescript' && name !== 'config-rolldown' && name !== 'architecture-rules',
);
const appNames = listDirs(path.join(ROOT, 'apps'));

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', '.next', '.turbo', '.git', 'coverage'].includes(entry.name))
        continue;
      out.push(...walk(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

const EXT = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'];
const isTestFile = (file: string) =>
  file.includes('/tests/') || /\.test\.[tj]sx?$/.test(file) || /\.spec\.[tj]sx?$/.test(file);

function workspaceRoot(file: string): string | null {
  const packagesMatch = file.match(/^(.*\/packages\/[^/]+)/);
  if (packagesMatch?.[1]) return packagesMatch[1]!;
  const appsMatch = file.match(/^(.*\/apps\/[^/]+)/);
  if (appsMatch?.[1]) return appsMatch[1]!;
  if (file.startsWith(path.join(ROOT, 'src') + path.sep) || file === path.join(ROOT, 'src')) {
    return path.join(ROOT, 'src');
  }
  return null;
}

function parseSpecifiers(content: string): { spec: string; clause: string | null }[] {
  const out: { spec: string; clause: string | null }[] = [];
  for (const m of content.matchAll(
    /(import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g,
  )) {
    out.push({ spec: m[4]!, clause: m[3]! });
  }
  for (const m of content.matchAll(/(?:import|export)\s+['"]([^'"]+)['"]/g)) {
    out.push({ spec: m[1]!, clause: null });
  }
  for (const m of content.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    out.push({ spec: m[1]!, clause: null });
  }
  for (const m of content.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    out.push({ spec: m[1]!, clause: null });
  }
  return out;
}

function parseSymbols(clause: string | null): string[] | 'ALL' {
  if (clause === null) return 'ALL';
  const trimmed = clause.trim();
  if (/^\*\s+as\b/.test(trimmed)) return 'ALL';
  if (!trimmed.includes('{')) return [];
  const brace = trimmed.match(/\{([^}]*)\}/);
  if (!brace?.[1]) return [];
  return brace[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/^type\s+/, '').trim())
    .map((s) => {
      const parts = s.split(/\s+as\s+/);
      return parts.length > 1 ? parts[1]!.trim() : parts[0]!.trim();
    })
    .filter(Boolean);
}

function pkgFromSpec(spec: string): string | null {
  const m = spec.match(/^@intentmeans\/([^/]+)/);
  if (!m?.[1]) return null;
  return m[1]!;
}

// Collect public exported symbols from entrypoints.
const entrypoints: string[] = [];
for (const name of packageNames) {
  const ep = path.join(ROOT, 'packages', name, 'src', 'index.ts');
  if (fs.existsSync(ep)) entrypoints.push(ep);
}
const apiEntry = path.join(ROOT, 'apps', 'api', 'src', 'index.ts');
if (fs.existsSync(apiEntry)) entrypoints.push(apiEntry);

function collectExportedSymbols(file: string): string[] {
  const content = fs.readFileSync(file, 'utf8');
  const symbols = new Set<string>();
  for (const m of content.matchAll(
    /export\s+(?:type\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+(\w+)/g,
  )) {
    if (m[1]) symbols.add(m[1]);
  }
  for (const m of content.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of (m[1] ?? '').split(',')) {
      const s = part.trim();
      if (!s) continue;
      const cleaned = s.replace(/^type\s+/, '').trim();
      const parts = cleaned.split(/\s+as\s+/);
      const name = parts.length > 1 ? parts[1]?.trim() : parts[0]?.trim();
      if (name) symbols.add(name);
    }
  }
  return [...symbols];
}

const packageExportedSymbols: Record<string, string[]> = {};
for (const ep of entrypoints) {
  // map entrypoint to package name
  let pkgName: string | null = null;
  const pm = ep.match(/\/packages\/([^/]+)\/src\/index\.ts$/);
  if (pm) pkgName = `@intentmeans/${pm[1]}`;
  const am = ep.match(/\/apps\/api\/src\/index\.ts$/);
  if (am) pkgName = '@intentmeans/api';
  if (!pkgName) continue;
  packageExportedSymbols[pkgName] = collectExportedSymbols(ep);
}

const packageNamesFull = Object.keys(packageExportedSymbols);

// Collect non-test and test files.
const nonTestFiles: string[] = [];
for (const dir of [path.join(ROOT, 'src'), path.join(ROOT, 'scripts')]) {
  nonTestFiles.push(...walk(dir, EXT));
}
for (const name of packageNames) {
  nonTestFiles.push(...walk(path.join(ROOT, 'packages', name, 'src'), EXT));
}
for (const name of appNames) {
  nonTestFiles.push(...walk(path.join(ROOT, 'apps', name, 'src'), EXT));
}
const filteredNonTest = nonTestFiles.filter((f) => !isTestFile(f));

const testFiles: string[] = [];
for (const name of packageNames) {
  testFiles.push(...walk(path.join(ROOT, 'packages', name, 'tests'), EXT));
}
for (const name of appNames) {
  testFiles.push(...walk(path.join(ROOT, 'apps', name, 'tests'), EXT));
}

describe('Architecture rules', () => {
  it('A: no test-only public exports', () => {
    const nonTestConsumers: Record<string, Set<string>> = {};
    const testConsumers: Record<string, Set<string>> = {};
    for (const pkg of packageNamesFull) {
      nonTestConsumers[pkg] = new Set();
      testConsumers[pkg] = new Set();
    }

    function record(file: string, isTest: boolean) {
      const content = fs.readFileSync(file, 'utf8');
      for (const { spec, clause } of parseSpecifiers(content)) {
        const short = pkgFromSpec(spec);
        if (!short) continue;
        const pkg = `@intentmeans/${short}`;
        if (!(pkg in packageExportedSymbols)) continue;
        if (CONFIG_PACKAGES.has(pkg)) continue;
        const syms = parseSymbols(clause);
        const target = (isTest ? testConsumers[pkg] : nonTestConsumers[pkg])!;
        if (syms === 'ALL') {
          for (const s of packageExportedSymbols[pkg] ?? []) target.add(s);
        } else {
          for (const s of syms) target.add(s);
        }
      }
    }

    for (const f of filteredNonTest) record(f, false);
    for (const f of testFiles) record(f, true);

    const violations: string[] = [];
    for (const pkg of packageNamesFull) {
      for (const sym of packageExportedSymbols[pkg] ?? []) {
        if (
          (testConsumers[pkg]?.has(sym) ?? false) &&
          !(nonTestConsumers[pkg]?.has(sym) ?? false)
        ) {
          violations.push(`${pkg}: ${sym} is imported by tests but has no non-test consumer`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('B: no direct cross-package code references', () => {
    const allFiles = [...filteredNonTest, ...testFiles, ...walk(path.join(ROOT, 'src'), EXT)];
    // ensure uniqueness
    const unique = [...new Set(allFiles)];
    const violations: string[] = [];
    for (const file of unique) {
      const content = fs.readFileSync(file, 'utf8');
      for (const { spec } of parseSpecifiers(content)) {
        // relative
        if (spec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), spec);
          const fileRoot = workspaceRoot(file);
          const resolvedRoot = workspaceRoot(resolved);
          if (fileRoot && resolvedRoot && fileRoot !== resolvedRoot) {
            violations.push(`${file}: relative import crosses workspace boundary -> ${spec}`);
          }
        }
        // deep package internal
        const m = spec.match(/^@intentmeans\/([^/]+)(\/.*)?$/);
        if (m) {
          const pkg = `@intentmeans/${m[1]}`;
          if (CONFIG_PACKAGES.has(pkg)) continue;
          const sub = m[2] || '';
          if (
            sub === '/src' ||
            sub.startsWith('/src/') ||
            sub === '/dist' ||
            sub.startsWith('/dist/')
          ) {
            violations.push(`${file}: deep package-internal specifier -> ${spec}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('C: tests do not import internal ../src files', () => {
    const violations: string[] = [];
    // ci-health-concurrency.test.ts must call applyDefaultBranchCiEvent with a
    // deliberately stale repo row; the public webhook handler always reloads
    // the row, so the stale-row race cannot be reproduced through it.
    const allowedInternalImports = new Set([
      path.join(ROOT, 'packages/engine/tests/ci-health-concurrency.test.ts'),
    ]);
    for (const file of testFiles) {
      if (allowedInternalImports.has(file)) {
        continue;
      }
      const content = fs.readFileSync(file, 'utf8');
      for (const { spec } of parseSpecifiers(content)) {
        if (!spec.startsWith('.')) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        // internal if resolves into a src directory of a workspace package/app
        if (
          /\/packages\/[^/]+\/src(\/|$)/.test(resolved) ||
          /\/apps\/[^/]+\/src(\/|$)/.test(resolved)
        ) {
          // only flag if the test belongs to same package (internal)
          violations.push(`${file}: imports internal src file -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('C: no circular dependencies (archunit)', async () => {
    const tsconfigs = [
      path.join(ROOT, 'tsconfig.json'),
      ...packageNames.map((n) => path.join(ROOT, 'packages', n, 'tsconfig.json')),
      ...appNames.map((n) => path.join(ROOT, 'apps', n, 'tsconfig.json')),
    ];
    const violations: unknown[] = [];
    for (const tsconfig of tsconfigs) {
      if (!fs.existsSync(tsconfig)) continue;
      const pf = projectFiles(tsconfig);
      const v = await pf.inPath('**/*').should().haveNoCycles().check();
      violations.push(...v);
    }
    expect(violations).toHaveLength(0);
  });
});
