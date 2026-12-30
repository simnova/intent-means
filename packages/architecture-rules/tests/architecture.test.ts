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
  file.includes('/tests/') ||
  /\.test\.[cm]?[tj]sx?$/.test(file) ||
  /\.spec\.[cm]?[tj]sx?$/.test(file);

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
      return parts[0]!.trim();
    })
    .filter(Boolean);
}

// Collect public exported symbols from entrypoints.
const entrypoints: string[] = [];
for (const name of packageNames) {
  const ep = path.join(ROOT, 'packages', name, 'src', 'index.ts');
  if (fs.existsSync(ep)) entrypoints.push(ep);
}
for (const name of appNames) {
  const ep = path.join(ROOT, 'apps', name, 'src', 'index.ts');
  if (fs.existsSync(ep)) entrypoints.push(ep);
}

function collectExportedSymbols(file: string): string[] {
  const content = fs.readFileSync(file, 'utf8');
  const symbols = new Set<string>();
  for (const m of content.matchAll(
    /export\s+(?:type\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+(\w+)/g,
  )) {
    if (m[1]) symbols.add(m[1]);
  }
  for (const m of content.matchAll(/export\s*(?:type\s*)?\{([^}]*)\}/g)) {
    for (const part of (m[1] ?? '').split(',')) {
      const s = part.trim();
      if (!s) continue;
      const cleaned = s.replace(/^type\s+/, '').trim();
      const parts = cleaned.split(/\s+as\s+/);
      const name = parts.length > 1 ? parts[1]?.trim() : parts[0]?.trim();
      if (name) symbols.add(name);
    }
  }
  for (const m of content.matchAll(/export\s+\*\s+from\s+['"](\.[^'"]+)['"]/g)) {
    const target = path.resolve(path.dirname(file), m[1]!.replace(/\.js$/, '.ts'));
    for (const name of collectExportedSymbols(target)) symbols.add(name);
  }
  return [...symbols];
}

const packageExportedSymbols: Record<string, string[]> = {};
for (const ep of entrypoints) {
  // map entrypoint to package name
  let pkgName: string | null = null;
  const pm = ep.match(/\/packages\/([^/]+)\/src\/index\.ts$/);
  if (pm) pkgName = `@intentmeans/${pm[1]}`;
  const am = ep.match(/\/apps\/([^/]+)\/src\/index\.ts$/);
  if (am) pkgName = `@intentmeans/${am[1]}`;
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

// Tests can also sit beside the source they cover, or beside a script.
const testFiles: string[] = nonTestFiles.filter(isTestFile);
for (const name of packageNames) {
  testFiles.push(...walk(path.join(ROOT, 'packages', name, 'tests'), EXT));
}
for (const name of appNames) {
  testFiles.push(...walk(path.join(ROOT, 'apps', name, 'tests'), EXT));
}

// Tests of helpers the package does not export. Only ever remove entries.
const INTERNAL_TESTS = new Set([
  'apps/admin/tests/admin-projects-validation.test.ts',
  'packages/kernel/src/lan-coordination.test.ts',
  'packages/kernel/src/merge-insertions-exports.test.ts',
  'packages/kernel/src/merge-insertions-go.test.ts',
  'packages/kernel/src/static-dependencies.test.ts',
]);

/** Some test fixtures hold import statements as text; those name files that do not exist. */
const isFixtureText = (file: string, resolved: string) =>
  isTestFile(file) &&
  !['', '.ts', '.tsx'].some((ext) =>
    fs.existsSync(ext === '' ? resolved : resolved.replace(/\.js$/, '') + ext),
  );

const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join('/');

function stripComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

/**
 * Names of `pkg`'s exports that `content` uses. A static import names them. A file that loads the
 * whole package (`import()`, `import * as`, or a path to its build) uses the exports it mentions.
 */
function usedExports(content: string, pkg: string): Set<string> {
  const used = new Set<string>();
  let whole = false;
  for (const { spec, clause } of parseSpecifiers(content)) {
    if (spec !== pkg) continue;
    const syms = parseSymbols(clause);
    if (syms === 'ALL') whole = true;
    else for (const s of syms) used.add(s);
  }
  const dir = pkg.replace('@intentmeans/', '');
  const byPath = new RegExp(
    `packages/${dir}/(?:dist|src)/|'packages',\\s*'${dir}',\\s*'(?:dist|src)'`,
  );
  if (whole || byPath.test(content)) {
    const words = new Set(stripComments(content).match(/[\w$]+/g) ?? []);
    for (const name of packageExportedSymbols[pkg] ?? []) if (words.has(name)) used.add(name);
  }
  return used;
}

/** Nothing imports an app: a browser loads it through the script its index.html names. */
function exportsLoadedByPage(appRoot: string): string[] {
  const page = path.join(appRoot, 'index.html');
  if (!fs.existsSync(page)) return [];
  return [...fs.readFileSync(page, 'utf8').matchAll(/<script[^>]*\ssrc="\/([^"]+)"/g)].flatMap(
    (m) => collectExportedSymbols(path.join(appRoot, m[1]!)),
  );
}

describe('Architecture rules', () => {
  it('A: every public export is used by non-test code outside its package, or loaded by its page', () => {
    const violations: string[] = [];
    for (const pkg of packageNamesFull) {
      const own = entrypoints.find((ep) =>
        ep.includes(`/${pkg.replace('@intentmeans/', '')}/src/`),
      );
      const ownRoot = own ? workspaceRoot(own) : null;
      const used = new Set(ownRoot === null ? [] : exportsLoadedByPage(ownRoot));
      for (const file of filteredNonTest) {
        if (ownRoot !== null && workspaceRoot(file) === ownRoot) continue;
        for (const name of usedExports(fs.readFileSync(file, 'utf8'), pkg)) used.add(name);
      }
      for (const name of packageExportedSymbols[pkg] ?? []) {
        if (!used.has(name))
          violations.push(`${pkg}: ${name} is exported but only its own package or tests use it`);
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
          if (
            fileRoot &&
            resolvedRoot &&
            fileRoot !== resolvedRoot &&
            !isFixtureText(file, resolved)
          ) {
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

  it('C: tests do not import internal src files', () => {
    const importing = new Set<string>();
    for (const file of testFiles) {
      for (const { spec } of parseSpecifiers(fs.readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        const inSource = /\/(?:packages|apps)\/[^/]+\/src(\/|$)/.test(resolved);
        if (inSource && !isFixtureText(file, resolved)) importing.add(relative(file));
      }
    }
    expect([...importing].sort()).toEqual([...INTERNAL_TESTS].sort());
  });

  it('D: the root package.json links code packages, so an edit re-runs only what it affects', () => {
    const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    // Turborepo makes a `workspace:` dependency of the root an input of every task in the repo.
    // `link:` resolves the same way without that.
    const listed = Object.entries({ ...root.dependencies, ...root.devDependencies });
    const inputs = listed.filter(
      ([name, version]) => packageNamesFull.includes(name) && !version.startsWith('link:'),
    );
    expect(inputs).toEqual([]);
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
