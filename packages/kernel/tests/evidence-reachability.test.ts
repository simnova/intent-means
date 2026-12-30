import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { analyzeReachability, summarizeEvidenceTiers } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';

const tempRoots: string[] = [];

function writeRepoFile(root: string, rel: string, content: string): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'evidence-reachability-'));
  tempRoots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    writeRepoFile(root, rel, content);
  }
  return root;
}

/** Which of `candidates` a file with this content makes reachable. */
function reached(file: string, content: string, candidates: string[], goModule?: string): string[] {
  const repoRoot = makeRepo({
    ...Object.fromEntries(
      candidates.map((candidate) => [candidate, candidate.endsWith('.go') ? 'package x\n' : '']),
    ),
    ...(goModule === undefined ? {} : { 'go.mod': `module ${goModule}\n` }),
    [file]: content,
  });
  const result = analyzeReachability({ repoRoot, entrypoints: [file], changedFiles: [] });
  return result.reachable_files.filter((entry) => entry !== file);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

describe('summarizeEvidenceTiers', () => {
  it('reports none for no runs and for failed or zero-count runs', () => {
    expect(summarizeEvidenceTiers([])).toEqual({
      highest_tier: 'none',
      tiers_run: [],
      unit_only_warning: false,
    });
    const summary = summarizeEvidenceTiers([
      { id: 'u', tier: 'unit', passed: false, test_count: 4 },
      { id: 'e', tier: 'e2e', passed: true, test_count: 0 },
    ]);
    expect(summary.highest_tier).toBe('none');
    expect(summary.unit_only_warning).toBe(false);
  });

  it('warns exactly when the highest passed tier is unit', () => {
    const summary = summarizeEvidenceTiers([
      { id: 'e', tier: 'e2e', passed: false, test_count: 9 },
      { id: 'u', tier: 'unit', passed: true, test_count: 3 },
    ]);
    expect(summary.highest_tier).toBe('unit');
    expect(summary.unit_only_warning).toBe(true);
  });

  it('counts an undefined test_count and picks the highest rank', () => {
    const runs = [
      { id: 'u', tier: 'unit', passed: true, test_count: 1 },
      { id: 'i', tier: 'integration', passed: true },
      { id: 'e', tier: 'e2e', passed: true, test_count: 2 },
    ] as const;
    const summary = summarizeEvidenceTiers(runs);
    expect(summary.highest_tier).toBe('e2e');
    expect(summary.unit_only_warning).toBe(false);
    expect(summary.tiers_run).toEqual([...runs]);
    expect(summary.tiers_run).not.toBe(runs);
    expect(summarizeEvidenceTiers(runs.slice(0, 2)).highest_tier).toBe('integration');
  });
});

describe('files that never count as product code', () => {
  /** Whether a changed file nothing uses is left out of the report. */
  function isIgnored(rel: string): boolean {
    const file = rel.replaceAll('\\', '/').replace(/^\.\//, '');
    const result = analyzeReachability({
      repoRoot: makeRepo({ 'entry.ts': 'export {};\n', [file]: '' }),
      entrypoints: ['entry.ts'],
      changedFiles: [rel],
    });
    expect([
      ...result.ignored_files,
      ...result.unreachable_files.map((entry) => entry.file),
    ]).toEqual([file]);
    return result.ignored_files.length === 1;
  }

  it('matches test files and non-runtime segments by segment, not substring', () => {
    const truthy = [
      'src/foo.test.ts',
      'src/foo.spec.tsx',
      'pkg/main_test.go',
      'pkg/test_thing.py',
      'pkg/thing_test.py',
      'pkg/conftest.py',
      'src/__tests__/x.ts',
      'tests/x.ts',
      'src/test/x.ts',
      'src/fixtures/x.ts',
      'src/__fixtures__/x.ts',
      'docs/guide.md',
      'scripts/run.ts',
      'README.md',
      'notes.mdx',
      'data.json',
      'src/types.d.ts',
      'src/types.d.mts',
      'src/types.d.cts',
      './src/foo.test.ts',
      'src\\foo.test.ts',
    ];
    for (const rel of truthy) {
      expect(isIgnored(rel), rel).toBe(true);
    }
    const falsy = [
      'src/contest/x.ts',
      'src/latest.ts',
      'src/docsify.ts',
      'src/testament.ts',
      'src/feature.ts',
      'src/foo.test-helper.ts',
      'main.go',
      'pkg/feature.py',
    ];
    for (const rel of falsy) {
      expect(isIgnored(rel), rel).toBe(false);
    }
  });
});

describe('JavaScript imports', () => {
  it('extracts every static form in source order, de-duplicated', () => {
    const content = [
      "import def from './a.js';",
      'import { x as y } from "./b";',
      "import type { T } from './c.ts';",
      "import './side.js';",
      "export * from './re.js';",
      "export { q } from './named.js';",
      "const dyn = import('./dyn.js');",
      'const dyn2 = import(`./dyn2.js`);',
      "const req = require('./req.js');",
      "const url = new URL('./asset.js', import.meta.url);",
      'export const local = 1;',
      "import def2 from './a.js';",
    ].join('\n');
    const wanted = [
      'src/a.js',
      'src/asset.js',
      'src/b.js',
      'src/c.ts',
      'src/dyn.js',
      'src/dyn2.js',
      'src/named.js',
      'src/re.js',
      'src/req.js',
      'src/side.js',
    ];
    expect(reached('src/main.ts', content, [...wanted, 'src/unused.js'])).toEqual(wanted);
  });

  it('handles multi-line imports and export-star-as', () => {
    const content = [
      'import {',
      '  alpha,',
      '  beta,',
      "} from './multi.js';",
      "export * as ns from './ns.js';",
      "import type Foo from './foo.js';",
    ].join('\n');
    const wanted = ['src/foo.js', 'src/multi.js', 'src/ns.js'];
    expect(reached('src/main.tsx', content, wanted)).toEqual(wanted);
  });

  it('ignores comments, strings, templates and regex contents, but not substitution code', () => {
    const content = [
      "// import './commented.js';",
      "/* import './blocked.js'; */",
      'const s = "import x from \'./instring.js\'";',
      'const t = \'import y from "./instring2.js"\';',
      "const tpl = `text import './intemplate.js' $" + "{import('./inside-subst.js')}`;",
      "const re = /'/;",
      "import './after-regex.js';",
      'const re2 = /a\\/\\/b"; still regex?;',
      'const division = alpha / beta / gamma;',
      "import './after-division.js';",
    ].join('\n');
    const wanted = ['src/after-division.js', 'src/after-regex.js', 'src/inside-subst.js'];
    expect(
      reached('src/main.ts', content, [
        ...wanted,
        'src/commented.js',
        'src/blocked.js',
        'src/instring.js',
        'src/instring2.js',
        'src/intemplate.js',
      ]),
    ).toEqual(wanted);
  });

  it('does not let a JSX apostrophe swallow later lines', () => {
    const content = [
      "export const el = <p>Don't miss this</p>;",
      "import './after-jsx.js';",
      "export const other = <span>It's fine</span>;",
      "import './later.js';",
    ].join('\n');
    const wanted = ['src/after-jsx.js', 'src/later.js'];
    expect(reached('src/view.tsx', content, wanted)).toEqual(wanted);
  });

  it('returns nothing for unsupported extensions', () => {
    expect(reached('data.json', '{"import":"./x.js"}', ['x.js'])).toEqual([]);
    expect(reached('notes.md', "import './x.js'", ['x.js'])).toEqual([]);
  });
});

describe('Go imports', () => {
  it('extracts single, aliased and grouped imports, ignoring literals and comments', () => {
    const content = [
      'package main',
      '',
      'import "example.com/foo"',
      'import alias "example.com/bar"',
      'import (',
      '\t_ "example.com/blank"',
      '\t. "example.com/dot"',
      '\t"example.com/grouped"',
      '\t// import "example.com/commented"',
      ')',
      '/* import "example.com/blocked" */',
      'const s = "import \\"example.com/instring\\""',
      'const raw = `import "example.com/inraw"`',
      "const r = '\"'",
    ].join('\n');
    const wanted = ['bar/x.go', 'blank/x.go', 'dot/x.go', 'foo/x.go', 'grouped/x.go'];
    expect(
      reached(
        'main.go',
        content,
        [...wanted, 'commented/x.go', 'blocked/x.go', 'instring/x.go', 'inraw/x.go'],
        'example.com',
      ),
    ).toEqual(wanted);
  });
});

describe('Python imports', () => {
  it('extracts plain and from imports with the documented shapes', () => {
    const content = [
      'import a.b as c, d',
      'from pkg.mod import name',
      'from . import foo',
      'from ..a import b',
      'from x import *',
      'import osx; import sysx',
    ].join('\n');
    const wanted = [
      'a/b.py',
      'd.py',
      'osx.py',
      'pkg/a/b.py',
      'pkg/mod.py',
      'pkg/sub/foo.py',
      'sysx.py',
      'x.py',
    ];
    expect(reached('pkg/sub/main.py', content, [...wanted, 'c.py'])).toEqual(wanted);
  });

  it('allows indentation, semicolons, backslash continuation and parenthesised lists', () => {
    const content = [
      'if True:',
      '    import indented.mod',
      'from y import (',
      '    one,',
      '    two as alias,  # trailing comment',
      ')',
      'import first, \\',
      '    second',
      'from z import \\',
      '    thing',
    ].join('\n');
    const wanted = [
      'first.py',
      'indented/mod.py',
      'second.py',
      'y/one.py',
      'y/two.py',
      'z/thing.py',
    ];
    expect(reached('pkg/mod.py', content, [...wanted, 'alias.py'])).toEqual(wanted);
  });

  it('ignores comments and string or docstring contents', () => {
    const content = [
      '# import fakecomment',
      '"""import fakemod',
      'from alsobad import thing',
      '"""',
      'value = "from fakestring import nope"',
      "other = 'import singlequoted'",
      'import real',
    ].join('\n');
    const wanted = ['real.py'];
    expect(
      reached('mod.py', content, [
        ...wanted,
        'fakecomment.py',
        'fakemod.py',
        'alsobad.py',
        'fakestring.py',
        'singlequoted.py',
      ]),
    ).toEqual(wanted);
  });
});

describe('analyzeReachability: JavaScript wiring', () => {
  it('reports a feature imported only by its unit test as unreachable, then reachable once wired', () => {
    const root = makeRepo({
      'src/main.ts': 'export const main = 1;\n',
      'src/feature.ts': 'export const FEATURE = 1;\n',
      'src/feature.test.ts': "import { FEATURE } from './feature.js';\nexport { FEATURE };\n",
    });
    const before = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: ['src/feature.ts', 'src/feature.test.ts'],
    });
    expect(before.checked).toBe(true);
    expect(before.reachable_files).toEqual(['src/main.ts']);
    expect(before.unreachable_files).toEqual([
      {
        file: 'src/feature.ts',
        reason: 'unreachable_from_entrypoints',
        entrypoints_checked: ['src/main.ts'],
      },
    ]);
    expect(before.ignored_files).toEqual(['src/feature.test.ts']);

    writeRepoFile(root, 'src/main.ts', "import './feature.js';\nexport const main = 1;\n");
    const after = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: ['src/feature.ts', 'src/feature.test.ts'],
    });
    expect(after.reachable_files).toEqual(['src/feature.ts', 'src/main.ts']);
    expect(after.unreachable_files).toEqual([]);
  });

  it('keeps commented-out wiring unreachable', () => {
    const root = makeRepo({
      'src/main.ts': "// import './feature.js';\n/* import './also.js'; */\nexport const m = 1;\n",
      'src/feature.ts': 'export const f = 1;\n',
      'src/also.ts': 'export const a = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: ['src/feature.ts', 'src/also.ts'],
    });
    expect(result.reachable_files).toEqual(['src/main.ts']);
    expect(result.unreachable_files.map((finding) => finding.file)).toEqual([
      'src/also.ts',
      'src/feature.ts',
    ]);
  });

  it('resolves .js to .ts, extensionless dotted names, index files, cycles and assets', () => {
    const root = makeRepo({
      'src/main.ts': [
        "import './feature.js';",
        "import './foo.service';",
        "import './sub/index.js';",
        "const dyn = import('./dyn.js');",
        "const asset = new URL('./asset.txt', import.meta.url);",
        'export { dyn, asset };',
      ].join('\n'),
      'src/feature.ts': "import './main.js';\nexport const f = 1;\n",
      'src/foo.service.ts': 'export const s = 1;\n',
      'src/sub/index.ts': 'export const i = 1;\n',
      'src/dyn.ts': 'export const d = 1;\n',
      'src/asset.txt': 'hello\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['./src/main.ts', 'src\\main.ts'],
      changedFiles: ['src/feature.ts', 'src/asset.txt', 'src/dyn.ts'],
    });
    expect(result.entrypoints_checked).toEqual(['src/main.ts']);
    expect(result.reachable_files).toEqual([
      'src/asset.txt',
      'src/dyn.ts',
      'src/feature.ts',
      'src/foo.service.ts',
      'src/main.ts',
      'src/sub/index.ts',
    ]);
    expect(result.unreachable_files).toEqual([]);
    expect(result.ignored_files).toEqual([]);
  });

  it('honours maxDepth', () => {
    const root = makeRepo({
      'src/main.ts': "import './a.js';\n",
      'src/a.ts': "import './b.js';\n",
      'src/b.ts': "import './c.js';\n",
      'src/c.ts': 'export const c = 1;\n',
    });
    const shallow = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: ['src/b.ts', 'src/c.ts'],
      maxDepth: 1,
    });
    expect(shallow.reachable_files).toEqual(['src/a.ts', 'src/main.ts']);
    expect(shallow.unreachable_files.map((finding) => finding.file)).toEqual([
      'src/b.ts',
      'src/c.ts',
    ]);
    const none = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: ['src/a.ts'],
      maxDepth: 0,
    });
    expect(none.reachable_files).toEqual(['src/main.ts']);
  });

  it('seeds a directory entrypoint from index files and treats scripts/ entrypoints as entrypoints', () => {
    const root = makeRepo({
      'src/index.ts': "import './feature.js';\n",
      'src/feature.ts': 'export const f = 1;\n',
      'scripts/run.ts': "import '../src/feature.js';\n",
    });
    const fromDir = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src'],
      changedFiles: ['src/feature.ts'],
    });
    expect(fromDir.entrypoints_checked).toEqual(['src']);
    expect(fromDir.reachable_files).toEqual(['src/feature.ts', 'src/index.ts']);

    const fromScript = analyzeReachability({
      repoRoot: root,
      entrypoints: ['scripts/run.ts'],
      changedFiles: ['scripts/run.ts', 'src/feature.ts'],
    });
    expect(fromScript.reachable_files).toEqual(['scripts/run.ts', 'src/feature.ts']);
    expect(fromScript.unreachable_files).toEqual([]);
    expect(fromScript.ignored_files).toEqual([]);
  });
});

describe('analyzeReachability: workspace packages', () => {
  const libPackageJson = JSON.stringify({
    name: '@intentmeans/lib',
    exports: {
      '.': './dist/index.js',
      './feature': './dist/feature.js',
      './features/*': './dist/features/*.js',
    },
  });

  it('maps dist-pointing exports to src when dist is absent', () => {
    const root = makeRepo({
      'package.json': '{"name":"rootpkg"}\n',
      'src/main.ts': "import '@intentmeans/lib';\n",
      'packages/lib/package.json': libPackageJson,
      'packages/lib/src/index.ts': 'export const lib = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: ['packages/lib/src/index.ts'],
    });
    expect(result.reachable_files).toEqual(['packages/lib/src/index.ts', 'src/main.ts']);
    expect(result.unreachable_files).toEqual([]);
  });

  it('prefers the source file over existing build output', () => {
    const root = makeRepo({
      'package.json': '{"name":"rootpkg"}\n',
      'src/main.ts': "import '@intentmeans/lib';\n",
      'packages/lib/package.json': libPackageJson,
      'packages/lib/src/index.ts': 'export const lib = 1;\n',
      'packages/lib/dist/index.js': 'export const lib = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: ['packages/lib/src/index.ts'],
    });
    expect(result.reachable_files).toContain('packages/lib/src/index.ts');
    expect(result.reachable_files).not.toContain('packages/lib/dist/index.js');
  });

  it('resolves subpath and single-* exports, and self-references', () => {
    const root = makeRepo({
      'package.json': '{"name":"rootpkg"}\n',
      'src/main.ts': [
        "import '@intentmeans/lib/feature';",
        "import '@intentmeans/lib/features/extra';",
      ].join('\n'),
      'packages/lib/package.json': libPackageJson,
      'packages/lib/src/index.ts': "import '@intentmeans/lib/feature';\nexport const lib = 1;\n",
      'packages/lib/src/feature.ts': 'export const f = 1;\n',
      'packages/lib/src/features/extra.ts': 'export const e = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts', 'packages/lib/src/index.ts'],
      changedFiles: ['packages/lib/src/feature.ts', 'packages/lib/src/features/extra.ts'],
    });
    expect(result.unreachable_files).toEqual([]);
    expect(result.reachable_files).toContain('packages/lib/src/feature.ts');
    expect(result.reachable_files).toContain('packages/lib/src/features/extra.ts');
  });

  it('discovers a nested workspace package and maps dist exports to src', () => {
    const root = makeRepo({
      'apps/web/src/main.ts': "import '@org/pkg-a/sub';\n",
      'packages/org/pkg-a/package.json': JSON.stringify({
        name: '@org/pkg-a',
        exports: { './sub': './dist/sub.js' },
      }),
      'packages/org/pkg-a/src/sub.ts': 'export const s = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['apps/web/src/main.ts'],
      changedFiles: ['packages/org/pkg-a/src/sub.ts'],
    });
    expect(result.reachable_files).toContain('packages/org/pkg-a/src/sub.ts');
    expect(result.unreachable_files).toEqual([]);
  });
});

describe('analyzeReachability: Go', () => {
  it('resolves module-local packages, same-package siblings, and flags unimported packages', () => {
    const root = makeRepo({
      'go.mod': 'module example.com/repo\n\ngo 1.22\n',
      'main.go': [
        'package main',
        '',
        'import (',
        '\t"example.com/repo/feature"',
        '\t"example.com/repo/local"',
        ')',
        '',
        'func main() {}',
      ].join('\n'),
      'feature/feature.go': 'package feature\n\nconst F = 1\n',
      'feature/sibling.go': 'package feature\n\nconst S = 1\n',
      'feature/feature_test.go': 'package feature\n',
      'local/local.go': 'package local\n\nconst L = 1\n',
      'other/other.go': 'package other\n\nconst O = 1\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['main.go'],
      changedFiles: [
        'feature/feature.go',
        'feature/sibling.go',
        'feature/feature_test.go',
        'local/local.go',
        'other/other.go',
      ],
    });
    expect(result.reachable_files).toEqual([
      'feature/feature.go',
      'feature/sibling.go',
      'local/local.go',
      'main.go',
    ]);
    expect(result.unreachable_files.map((finding) => finding.file)).toEqual(['other/other.go']);
    expect(result.ignored_files).toEqual(['feature/feature_test.go']);
  });

  it('resolves imports from a module nested in a subdirectory', () => {
    const root = makeRepo({
      'svc/go.mod': 'module ex.test/svc\n\ngo 1.22\n',
      'svc/main.go': ['package main', '', 'import "ex.test/svc/util"', '', 'func main() {}'].join(
        '\n',
      ),
      'svc/util/util.go': 'package util\n\nconst U = 1\n',
      'svc/unused/unused.go': 'package unused\n\nconst U = 2\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['svc/main.go'],
      changedFiles: ['svc/util/util.go', 'svc/unused/unused.go'],
    });
    expect(result.reachable_files).toEqual(['svc/main.go', 'svc/util/util.go']);
    expect(result.unreachable_files.map((finding) => finding.file)).toEqual([
      'svc/unused/unused.go',
    ]);
  });

  it('makes same-directory siblings of a reachable Go file reachable', () => {
    const root = makeRepo({
      'go.mod': 'module example.com/repo\n',
      'pkg/a.go': 'package pkg\n\nconst A = 1\n',
      'pkg/b.go': 'package pkg\n\nconst B = 1\n',
      'pkg/b_test.go': 'package pkg\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['pkg/a.go'],
      changedFiles: ['pkg/b.go', 'pkg/b_test.go'],
    });
    expect(result.reachable_files).toEqual(['pkg/a.go', 'pkg/b.go']);
    expect(result.ignored_files).toEqual(['pkg/b_test.go']);
  });
});

describe('analyzeReachability: Python', () => {
  it('resolves absolute and relative imports with parent packages, and flags unimported modules', () => {
    const root = makeRepo({
      'main.py': 'import pkg.feature\n',
      'src/pkg/__init__.py': '',
      'src/pkg/feature.py': 'from . import sibling\nfrom .sub.deep import thing\n',
      'src/pkg/sibling.py': 'VALUE = 1\n',
      'src/pkg/sub/__init__.py': '',
      'src/pkg/sub/deep.py': 'thing = 1\n',
      'src/pkg/unused.py': 'VALUE = 2\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['main.py'],
      changedFiles: ['src/pkg/sibling.py', 'src/pkg/sub/deep.py', 'src/pkg/unused.py'],
    });
    expect(result.reachable_files).toEqual([
      'main.py',
      'src/pkg/__init__.py',
      'src/pkg/feature.py',
      'src/pkg/sibling.py',
      'src/pkg/sub/__init__.py',
      'src/pkg/sub/deep.py',
    ]);
    expect(result.unreachable_files.map((finding) => finding.file)).toEqual(['src/pkg/unused.py']);
  });

  it('seeds a Python directory entrypoint from __main__.py', () => {
    const root = makeRepo({
      'app/__main__.py': 'from . import helper\n',
      'app/__init__.py': '',
      'app/helper.py': 'VALUE = 1\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['app'],
      changedFiles: ['app/helper.py'],
    });
    expect(result.checked).toBe(true);
    expect(result.reachable_files).toEqual(['app/__init__.py', 'app/__main__.py', 'app/helper.py']);
  });
});

describe('analyzeReachability: classification', () => {
  it('ignores test and non-runtime changed files, honours ignore_paths prefix and glob, and skips deleted files', () => {
    const root = makeRepo({
      'src/main.ts': "import './feature.js';\n",
      'src/feature.ts': 'export const f = 1;\n',
      'src/feature.test.ts': "import './feature.js';\n",
      'src/__tests__/helper.ts': 'export const h = 1;\n',
      'docs/guide.md': '# Guide\n',
      'src/ignored/thing.ts': 'export const t = 1;\n',
      'src/deep/skip-me.ts': 'export const s = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: [
        'src/feature.ts',
        'src/feature.test.ts',
        'src/__tests__/helper.ts',
        'docs/guide.md',
        'src/ignored/thing.ts',
        'src/deep/skip-me.ts',
        'src/deleted.ts',
      ],
      ignorePaths: ['src/ignored', 'src/**/skip-*.ts'],
    });
    expect(result.unreachable_files).toEqual([]);
    expect(result.ignored_files).toEqual([
      'docs/guide.md',
      'src/__tests__/helper.ts',
      'src/deep/skip-me.ts',
      'src/feature.test.ts',
      'src/ignored/thing.ts',
    ]);
  });

  it('reports checked:false with empty lists when no entrypoint exists', () => {
    const root = makeRepo({
      'src/feature.ts': 'export const f = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/nope.ts'],
      changedFiles: ['src/feature.ts'],
    });
    expect(result).toEqual({
      checked: false,
      entrypoints_checked: [],
      reachable_files: [],
      unreachable_files: [],
      ignored_files: [],
    });
  });

  it('never reads outside the repo root', () => {
    const parent = mkdtempSync(join(tmpdir(), 'evidence-escape-'));
    tempRoots.push(parent);
    const root = join(parent, 'repo');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'main.ts'), "import '../../outside.js';\n", 'utf8');
    writeFileSync(join(parent, 'outside.ts'), 'export const o = 1;\n', 'utf8');
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts', '../outside.ts'],
      changedFiles: ['../outside.ts', 'src/main.ts'],
    });
    expect(result.entrypoints_checked).toEqual(['src/main.ts']);
    expect(result.reachable_files).toEqual(['src/main.ts']);
    expect(result.unreachable_files).toEqual([]);
    expect(result.ignored_files).toEqual([]);
  });
});

describe('analyzeReachability precision', () => {
  function reachableFrom(files: Record<string, string>, entrypoint: string): string[] {
    return analyzeReachability({
      repoRoot: makeRepo(files),
      entrypoints: [entrypoint],
      changedFiles: [],
    }).reachable_files;
  }

  it('maps a types-only .d.ts export to its source', () => {
    const files = {
      'src/main.ts': "import type { A } from 'types-pkg';\n",
      'packages/types-pkg/package.json':
        '{"name":"types-pkg","exports":{".":{"types":"./dist/index.d.ts"}}}',
      'packages/types-pkg/src/index.ts': 'export type A = 1;\n',
    };
    expect(reachableFrom(files, 'src/main.ts')).toContain('packages/types-pkg/src/index.ts');
  });

  it('keeps a hand-written lib/ target even when a root index also exists', () => {
    const files = {
      'src/main.ts': "import 'lib-pkg';\n",
      'packages/lib-pkg/package.json': '{"name":"lib-pkg","main":"./lib/index.js"}',
      'packages/lib-pkg/lib/index.js': 'export {};\n',
      'packages/lib-pkg/index.js': 'export {};\n',
    };
    expect(reachableFrom(files, 'src/main.ts')).toContain('packages/lib-pkg/lib/index.js');
  });

  it('counts spread requires and bare URL references, but not member calls', () => {
    const source = [
      "const plugins = [...require('./plugins')];",
      "loader.require('./member');",
      "new Worker(new URL('worker.ts', import.meta.url));",
    ].join('\n');
    const wanted = ['src/plugins.ts', 'src/worker.ts'];
    expect(reached('src/a.ts', source, [...wanted, 'src/member.ts'])).toEqual(wanted);
  });

  it('does not treat yield from / raise from as Python imports', () => {
    const source = 'def f():\n    yield from feature\n    raise E from other\n';
    expect(reached('a.py', source, ['feature.py', 'other.py'])).toEqual([]);
  });
});

describe('analyzeReachability: directory entrypoints and glob safety', () => {
  it('seeds a directory without index from direct-child non-test source files', () => {
    const root = makeRepo({
      'src/main.ts': "import './feature.js';\n",
      'src/feature.ts': 'export const f = 1;\n',
      'src/main.test.ts': 'export const t = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src'],
      changedFiles: ['src/feature.ts'],
    });
    expect(result.checked).toBe(true);
    expect(result.entrypoints_checked).toEqual(['src']);
    expect(result.reachable_files).toEqual(['src/feature.ts', 'src/main.ts']);
  });

  it('treats a directory with no seedable files as missing', () => {
    const root = makeRepo({
      'empty/main.test.ts': 'export const t = 1;\n',
      'src/feature.ts': 'export const f = 1;\n',
    });
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['empty'],
      changedFiles: ['src/feature.ts'],
    });
    expect(result).toEqual({
      checked: false,
      entrypoints_checked: [],
      reachable_files: [],
      unreachable_files: [],
      ignored_files: [],
    });
  });

  it('matches a pathological globstar pattern without backtracking delay', () => {
    // A backtracking matcher needs C(32, 16) = 601 million steps here (several
    // seconds of CPU); the segment matcher needs a few hundred.
    const deepFile = `${'d/'.repeat(15)}y.ts`;
    const root = makeRepo({
      'src/main.ts': 'export const main = 1;\n',
      [deepFile]: 'export const y = 1;\n',
    });
    // CPU time of this thread, not wall-clock: other processes' load must not count.
    const started = process.threadCpuUsage();
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['src/main.ts'],
      changedFiles: [deepFile],
      // No leading "/": it would add an empty segment that fails before any "**".
      ignorePaths: [`${'**/'.repeat(16)}x`],
    });
    const used = process.threadCpuUsage(started);
    expect((used.user + used.system) / 1000).toBeLessThan(1000);
    expect(result.reachable_files).toEqual(['src/main.ts']);
    expect(result.unreachable_files.map((finding) => finding.file)).toEqual([deepFile]);
  });
});
