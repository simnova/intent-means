// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fixtures are source text containing templates.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeReachability,
  extractStaticDependencies,
  isTestOrNonRuntimePath,
} from './evidence-reachability.js';

const roots: string[] = [];

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'reachability-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Files reachable from `entry`, without `entry` itself. */
function reached(files: Record<string, string>, entry: string): string[] {
  const result = analyzeReachability({
    repoRoot: repo(files),
    entrypoints: [entry],
    changedFiles: [],
  });
  return result.reachable_files.filter((file) => file !== entry);
}

describe('JavaScript static dependencies', () => {
  const deps = (...lines: string[]) => extractStaticDependencies('a.ts', lines.join('\n'));

  it('finds every literal import form once', () => {
    expect(
      deps(
        "import './side';",
        "import def, { a as b, type C } from './named';",
        "import * as ns from './ns';",
        "export * from './star';",
        "export { x } from './re';",
        "const l = await import('./lazy');",
        "const w = import('./with', { with: { type: 'json' } });",
        'const r = require(`./tpl`);',
        "const again = [...require('./named')];",
        "import { 'string name' as s } from './string-name';",
      ),
    ).toEqual([
      './side',
      './named',
      './ns',
      './star',
      './re',
      './lazy',
      './with',
      './tpl',
      './string-name',
    ]);
  });

  it('ignores dynamic, member, commented, and quoted lookalikes', () => {
    expect(
      deps(
        "loader.require('./member'); loader.import('./member');",
        'require(name); require(`./${name}`); import(`./${name}`);',
        "require('./a' + name); require.resolve('./b'); import.meta.url;",
        "// import './comment'",
        "/* require('./block') */",
        'const s = "import \'./string\'"; const t = `import "./template"`;',
        "export const from = './not-a-module';",
        "export default './value';",
        "const re = /require('.\\/regex')[/']/g;",
      ),
    ).toEqual([]);
  });

  it('keeps scanning after regex, division, and nested template syntax', () => {
    expect(
      deps(
        "const a = x / 2; const b = (x) / 2 / require('./after-division');",
        String.raw`const c = /[\]'^]['"]/.test(s) && require('./after-regex');`,
        "const d = /[^]']/.test(s); require('./after-caret-class');",
        "if (ok) {} /'/.test(s); require('./after-block');",
        "const o = { k: 1 } / 2; require('./after-object');",
        "const f = () => {}; const g = i++ / 2; require('./after-arrow');",
        "const t = `a\\`${ { k: `b${1.5}` }.k } ${require('./in-template')}`;",
        "try { this / 2 } finally { return /'/ } require('./after-keywords');",
      ),
    ).toEqual([
      './after-division',
      './after-regex',
      './after-caret-class',
      './after-block',
      './after-object',
      './after-arrow',
      './in-template',
      './after-keywords',
    ]);
  });

  it('reads module-relative URLs only against import.meta.url', () => {
    expect(
      deps(
        "new URL('./worker.js', import.meta.url);",
        "new URL('bare.js', import.meta.url);",
        "new URL('https://example.test/x', import.meta.url);",
        "new URL('./no-base');",
        "new URL('./other-base', base);",
        "new URL('./dirname', import.meta.dirname);",
        "new URL('./call', import('x'));",
        "new Worker('./not-url', import.meta.url);",
        'new URL(name, import.meta.url);',
      ),
    ).toEqual(['./worker.js', './bare.js', 'https://example.test/x', 'x']);
  });

  it.each([
    "import { a } from './open",
    "import { a from './b'",
    'import { a',
    'import',
    'export',
    "require('./a'",
    'require(`./a',
    "require('./a\\",
    'const t = `a\\',
    'const r = /a\\',
    'const r = /a',
    '/* open',
    "import 'a\nb';",
    'new URL(',
  ])('finds nothing in truncated source %j', (source) => {
    expect(deps(source)).toEqual([]);
  });
});

describe('Go static dependencies', () => {
  const deps = (...lines: string[]) => extractStaticDependencies('a.go', lines.join('\n'));

  it('finds single, aliased, dot, raw, and grouped imports', () => {
    expect(
      deps(
        'package a',
        'import "one"',
        'import two "example.test/two"',
        'import . "three"',
        'import `four`',
        'import (',
        '  "five" // "no"',
        '  _ "six"; . "seven"',
        '  /* "no" */ alias `eight`',
        '  "one"',
        ')',
      ),
    ).toEqual(['one', 'example.test/two', 'three', 'four', 'five', 'six', 'seven', 'eight']);
  });

  it('decodes escapes and ignores imports inside literals', () => {
    expect(
      deps(
        String.raw`import "a\x2fb\u002Fc\n\t\r\q"`,
        'var s = `import "raw"`',
        String.raw`var t = "\"import \"no\""; var r = '"'`,
        '/* import "block" */',
      ),
    ).toEqual(['a/b/c\n\t\rq']);
  });

  it.each([
    'import "open',
    'import `open',
    'import (',
    'import ( "open',
    'import x',
    'import ( `open',
    'import 5',
    'import "a\\',
    '/* open',
  ])('finds nothing in truncated source %j', (source) => {
    expect(deps(source)).toEqual([]);
  });
});

describe('Python static dependencies', () => {
  const deps = (...lines: string[]) => extractStaticDependencies('a.py', lines.join('\n'));

  it('finds plain, dotted, aliased, relative, and continued imports', () => {
    expect(
      deps(
        'import os, pkg.mod as m; import other',
        'from pkg.sub import a as b, c',
        'from . import sibling',
        'from ..up import (  # comment',
        '    one,',
        '    two as deux,',
        ')',
        'from star import *',
        'import long \\',
        '    , wrapped',
        'from cr import \\\r\n  item',
      ),
    ).toEqual([
      'os',
      'pkg.mod',
      'other',
      'pkg.sub',
      'pkg.sub.a',
      'pkg.sub.c',
      '.',
      '.sibling',
      '..up',
      '..up.one',
      '..up.two',
      'star',
      'long',
      'wrapped',
      'cr',
      'cr.item',
    ]);
  });

  it('ignores generator delegation, raises, strings, and comments', () => {
    expect(
      deps(
        'yield from items',
        'raise Error() from err',
        '"""',
        'import docstring',
        '\\""" still open',
        '"""',
        'x = r\'import raw\'; y = f"import \\" formatted"',
        '# import comment',
        'important = 1',
      ),
    ).toEqual([]);
  });

  it.each(['import', 'from', 'from .', 'import (', 'import 5', "'''open", "'open\\", "'''a\\"])(
    'finds nothing in truncated source %j',
    (source) => {
      expect(deps(source)).toEqual([]);
    },
  );

  it('keeps the names seen before a truncated list', () => {
    expect(deps('from a import (b, c')).toEqual(['a', 'a.b', 'a.c']);
    expect(deps('import (a,\nb)')).toEqual(['a', 'b']);
    expect(deps('from a import b as')).toEqual(['a', 'a.b']);
  });
});

describe('isTestOrNonRuntimePath', () => {
  it.each([
    './tests/a.ts',
    'src\\__fixtures__\\a.ts',
    'a.test.ts',
    'a.spec.tsx',
    'a_test.go',
    'conftest.py',
    'a_test.py',
    'test_a.py',
    'README.md',
    'page.mdx',
    'data.json',
    'types.d.ts',
    'types.d.mts',
    'types.d.cts',
  ])('excludes %s', (file) => {
    expect(isTestOrNonRuntimePath(file)).toBe(true);
  });

  it.each(['src/a.ts', 'src/testing.py', 'latest.go', 'contest_a.py'])('keeps %s', (file) => {
    expect(isTestOrNonRuntimePath(file)).toBe(false);
  });
});

describe('analyzeReachability module resolution', () => {
  it('maps emitted JavaScript extensions back to their sources', () => {
    expect(
      reached(
        {
          'main.ts': [
            './a.js',
            './b.js',
            './c.mjs',
            './d.cjs',
            './e.jsx',
            './f',
            './dir',
            './g.d.ts',
            './h.d.mts',
            './i.d.cts',
            './model.glb?url',
            '/abs.js',
            '../outside.js',
            './missing.js',
            '?query',
          ]
            .map((spec) => `import '${spec}';`)
            .join('\n'),
          'a.ts': '',
          'b.tsx': '',
          'c.mts': '',
          'd.cts': '',
          'e.tsx': '',
          'f.mjs': '',
          'dir/index.ts': '',
          'g.ts': '',
          'h.mts': '',
          'i.cts': '',
          'model.glb': "import './never.js'",
          'never.ts': '',
          'abs.ts': '',
        },
        'main.ts',
      ),
    ).toEqual([
      'a.ts',
      'abs.ts',
      'b.tsx',
      'c.mts',
      'd.cts',
      'dir/index.ts',
      'e.tsx',
      'f.mjs',
      'g.ts',
      'h.mts',
      'i.cts',
      'model.glb',
    ]);
  });

  it('resolves workspace packages through exports, fields, and conventions', () => {
    const pkg = (name: string, extra: object = {}) => JSON.stringify({ name, ...extra });
    expect(
      reached(
        {
          'main.ts': [
            '@x/dist-root',
            '@x/map',
            '@x/map/feature',
            '@x/map/deep/one',
            '@x/map/hidden',
            '@x/fields',
            '@x/bad-exports',
            '@x/plain',
            '@x/plain/sub',
            '@x/plain/lib-file',
            '@x',
            '@x/unknown',
            'node:fs',
            'path',
          ]
            .map((spec) => `import '${spec}';`)
            .join('\n'),
          'packages/dist-root/package.json': pkg('@x/dist-root', { exports: './dist/index.js' }),
          'packages/dist-root/src/index.ts': '',
          'packages/dist-root/dist/index.js': '',
          'packages/map/package.json': pkg('@x/map', {
            exports: {
              '.': { types: './dist/index.d.ts', default: ['./dist/index.js'] },
              './feature': './lib/feature.js',
              './deep/*': './src/deep/*.ts',
              './a*b*c': './src/hidden.ts',
              './remote': 'https://example.test/x.js',
            },
          }),
          'packages/map/src/index.ts': '',
          'packages/map/lib/feature.js': '',
          'packages/map/src/deep/one.ts': '',
          'packages/map/src/deep/two.ts': '',
          'packages/map/src/hidden.ts': '',
          'packages/fields/package.json': pkg('@x/fields', { main: './build/main.js', types: 5 }),
          'packages/fields/src/main.ts': '',
          'packages/bad-exports/package.json': pkg('@x/bad-exports', {
            exports: { import: './dist/gone.js' },
            module: './entry.mjs',
          }),
          'packages/bad-exports/entry.mjs': '',
          'libs/group/plain/package.json': pkg('@x/plain'),
          'libs/group/plain/index.ts': '',
          'libs/group/plain/src/sub.ts': '',
          'libs/group/plain/lib-file.ts': '',
          'libs/node_modules/ignored/package.json': pkg('@x/unknown'),
          'libs/node_modules/ignored/index.ts': '',
          'libs/broken/package.json': '{',
          'libs/array/package.json': '[]',
        },
        'main.ts',
      ),
    ).toEqual([
      'libs/group/plain/index.ts',
      'libs/group/plain/lib-file.ts',
      'libs/group/plain/src/sub.ts',
      'packages/bad-exports/entry.mjs',
      'packages/dist-root/src/index.ts',
      'packages/fields/src/main.ts',
      'packages/map/lib/feature.js',
      'packages/map/src/deep/one.ts',
      'packages/map/src/index.ts',
    ]);
  });

  it('follows Go packages in the nearest module, excluding tests', () => {
    const files = {
      'svc/go.mod': '// comment\nmodule example.test/svc\n',
      'svc/cmd/main.go': 'import (\n"example.test/svc"\n"fmt"\n)',
      'svc/cmd/sibling.go': '',
      'svc/cmd/main_test.go': '',
      'svc/root.go': '',
      'svc/unused/unused.go': '',
    };
    expect(reached(files, 'svc/cmd/main.go')).toEqual(['svc/cmd/sibling.go', 'svc/root.go']);
    expect(
      reached(
        {
          'go.mod': 'module example.test/m',
          'cmd/main.go': 'import "example.test/m/util"',
          'util/util.go': 'import "example.test/mother/x"',
          'other/x/x.go': '',
        },
        'cmd/main.go',
      ),
    ).toEqual(['util/util.go']);
    expect(reached({ 'a/main.go': 'import "x/y"', 'y/y.go': '' }, 'a/main.go')).toEqual([]);
    expect(reached({ 'go.mod': 'go 1.25', 'main.go': 'import "x"' }, 'main.go')).toEqual([]);
  });

  it('resolves Python modules, packages, and parent initializers', () => {
    expect(
      reached(
        {
          'app/pkg/main.py': [
            'from . import helper',
            'from ..shared.deep import thing',
            'from .... import too_far',
            'import lib.tool',
            'import local',
            'import missing.module',
          ].join('\n'),
          'app/pkg/__init__.py': '',
          'app/pkg/helper.py': '',
          'app/pkg/local.py': '',
          'app/shared/__init__.py': '',
          'app/shared/deep/__init__.py': '',
          'app/shared/deep/thing.py': '',
          'src/lib/__init__.py': '',
          'src/lib/tool.py': '',
        },
        'app/pkg/main.py',
      ),
    ).toEqual([
      'app/pkg/__init__.py',
      'app/pkg/helper.py',
      'app/pkg/local.py',
      'app/shared/__init__.py',
      'app/shared/deep/__init__.py',
      'app/shared/deep/thing.py',
      'src/lib/__init__.py',
      'src/lib/tool.py',
    ]);
  });
});

describe('analyzeReachability inputs and findings', () => {
  const files = {
    'main.ts': "import './used.js';",
    'used.ts': "import './deep.js';",
    'deep.ts': '',
    'orphan.ts': '',
    'gen/out.ts': '',
    'style.css': '',
    'used.test.ts': '',
  };

  it('normalizes paths and reports only runtime files that are unreachable', () => {
    const root = repo(files);
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['./main.ts', path.join(root, 'main.ts'), 'missing.ts', ' ', '../escape.ts'],
      changedFiles: [
        'orphan.ts',
        'sub/../orphan.ts',
        path.join(root, 'used.ts'),
        'gen/out.ts',
        'style.css',
        'used.test.ts',
        'deleted.ts',
        '/outside/of/the/repo.ts',
        '../../escape.ts',
      ],
      ignorePaths: ['./gen/', ' '],
    });
    expect(result).toEqual({
      checked: true,
      entrypoints_checked: ['main.ts'],
      reachable_files: ['deep.ts', 'main.ts', 'used.ts'],
      unreachable_files: [
        {
          file: 'orphan.ts',
          reason: 'unreachable_from_entrypoints',
          entrypoints_checked: ['main.ts'],
        },
      ],
      ignored_files: ['gen/out.ts', 'style.css', 'used.test.ts'],
    });
  });

  it.each<[string, boolean]>([
    ['gen/**', true],
    ['**/out.ts', true],
    ['g?n/o*.ts', true],
    ['gen/*x*.ts', false],
    ['gen', true],
    ['ge', false],
    ['*.ts', false],
  ])('ignore pattern %s matches gen/out.ts: %s', (pattern, ignored) => {
    const result = analyzeReachability({
      repoRoot: repo(files),
      entrypoints: ['main.ts'],
      changedFiles: ['gen/out.ts'],
      ignorePaths: [pattern],
    });
    expect(result.ignored_files).toEqual(ignored ? ['gen/out.ts'] : []);
  });

  it('stops at maxDepth and stays unchecked without a usable entrypoint', () => {
    const root = repo(files);
    const base = { repoRoot: root, changedFiles: ['orphan.ts'] };
    expect(
      analyzeReachability({ ...base, entrypoints: ['main.ts'], maxDepth: 1 }).reachable_files,
    ).toEqual(['main.ts', 'used.ts']);
    expect(analyzeReachability({ ...base, entrypoints: ['nope.ts'] })).toMatchObject({
      checked: false,
      unreachable_files: [],
    });
    expect(
      analyzeReachability({ ...base, repoRoot: path.join(root, 'gone'), entrypoints: ['a.ts'] })
        .checked,
    ).toBe(false);
  });

  it('seeds directory entrypoints by language convention', () => {
    const root = repo({
      'go/a.go': '',
      'go/a_test.go': '',
      'js/index.ts': '',
      'js/other.ts': '',
      'py/__main__.py': '',
      'py/other.py': '',
      'loose/one.ts': '',
      'loose/one.test.ts': '',
      'loose/note.txt': '',
      'empty/note.txt': '',
    });
    const seeds = (dir: string) =>
      analyzeReachability({ repoRoot: root, entrypoints: [dir], changedFiles: [] });
    expect(seeds('go').reachable_files).toEqual(['go/a.go']);
    expect(seeds('js/').reachable_files).toEqual(['js/index.ts']);
    expect(seeds('py').reachable_files).toEqual(['py/__main__.py']);
    expect(seeds('loose').reachable_files).toEqual(['loose/one.ts']);
    expect(seeds('empty').checked).toBe(false);
    expect(seeds('.').checked).toBe(false);
  });

  it('never follows a symlink out of the repository', () => {
    const outside = repo({ 'secret.ts': '' });
    const root = repo({ 'main.ts': "import './link.js';" });
    symlinkSync(path.join(outside, 'secret.ts'), path.join(root, 'link.ts'));
    const result = analyzeReachability({
      repoRoot: root,
      entrypoints: ['main.ts'],
      changedFiles: ['link.ts'],
    });
    expect(result.reachable_files).toEqual(['main.ts']);
    expect(result.unreachable_files).toEqual([]);
  });
});
