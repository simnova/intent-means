// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fixtures are source text containing templates.

import {
  detectCrossLaneVocabularyDrift,
  evaluateSemanticContracts,
  extractVocabularies,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

type SemanticContract = Parameters<typeof evaluateSemanticContracts>[0][number];

/** `symbol -> values` for one source file, in extraction order. */
function vocab(file: string, ...lines: string[]): Record<string, string[]> {
  return Object.fromEntries(
    extractVocabularies(file, lines.join('\n')).map((entry) => [entry.symbol, entry.values]),
  );
}

describe('TypeScript vocabulary extraction', () => {
  it('decodes escapes and skips interpolated templates', () => {
    expect(
      vocab(
        'a.ts',
        String.raw`const A = ['a\n', "b\t\r", 'c\b\f\v\0', '\u0041', '\q', ${'`plain`'}];`,
        'const B = [`x${ { a: 1 }.a }y`, `kept`];',
      ),
    ).toEqual({ A: ['a\n', 'b\t\r', 'c\b\f\v\0', 'A', 'q', 'plain'], B: ['kept'] });
  });

  it('reads only direct string elements of an array', () => {
    expect(
      vocab(
        'a.ts',
        'const A = [',
        "  'a', // 'commented'",
        "  /* 'blocked' */ ['nested'], call('arg'), { key: 'value' },",
        "  /[']/g, 'b',",
        '];',
      ),
    ).toEqual({ A: ['a', 'b'] });
  });

  it.each([
    ['generic', "const A: ReadonlyArray<'x' | 'y'> = ['a', 'b'];"],
    ['object', "const A: ({ k: number } | string)[] = ['a', 'b'];"],
    ['commented', "const A: /* = */ string[] // = ['no']\n = ['a', 'b'];"],
    ['tuple', "const A: [string, string] = ['a', 'b'];"],
  ])('skips a %s type annotation', (_label, source) => {
    expect(vocab('a.ts', source)).toEqual({ A: ['a', 'b'] });
  });

  it('continues past declarators that are not vocabularies', () => {
    expect(
      vocab(
        'a.ts',
        'const { x, y }: Props = load({ a: [1] });',
        "const n = f(';', /,/g), m = [1], A = ['a', 'b'];",
        "let later: string, B = ['c'];",
        "for (const item of items) { use(item); } const C = ['d'];",
        'const EMPTY = [], NONE = {};',
      ),
    ).toEqual({ A: ['a', 'b'], B: ['c'], C: ['d'] });
  });

  it('tells division from a regex literal', () => {
    expect(
      vocab(
        'a.ts',
        "const half = total / 2; const A = ['a'];",
        "const r = (x) / 2 / 3; const B = ['b'];",
        "i++ / 2; const C = ['c'];",
        "function f() { return /['\"[/]/.test(s); } const D = ['d'];",
        String.raw`const re = /\/'/; const E = ['e'];`,
      ),
    ).toEqual({ A: ['a'], B: ['b'], C: ['c'], D: ['d'], E: ['e'] });
  });

  it('reads quoted, numeric, shorthand, and spread object members', () => {
    const [entry] = extractVocabularies(
      'a.ts',
      [
        'const MAP = {',
        "  'quoted-key': 'one', plain: 'two', 3.5: 'three',",
        "  shorthand, ...spread, method() { return 'x'; },",
        "  nested: { deep: 'no' }, computed: call('no'), tpl: `a${b}`,",
        "  frozen: Object.freeze('four'), // trailing",
        '};',
      ].join('\n'),
    );
    expect(entry).toEqual({
      file: 'a.ts',
      symbol: 'MAP',
      kind: 'alias_map',
      values: ['one', 'two', 'three', 'four'],
      aliasKeys: ['quoted-key', 'plain', '3.5', 'frozen'],
    });
  });

  it('ignores short prose maps and Object members other than freeze', () => {
    expect(
      vocab(
        'a.ts',
        "const LABELS = { a: 'Some words', b: 'More words', c: '' };",
        "const S = Object.seal(['a']); const O = Object; const P = Object.freeze;",
        "const N = Object . /* c */ freeze(Object.freeze(['x', 'y']));",
      ),
    ).toEqual({ N: ['x', 'y'] });
  });

  it.each([
    "const A = ['a', 'b",
    "const A = ['a', 'b'",
    "const A = { k: 'a', j: 'b'",
    "const A: Foo<'x'",
    'const A = `a${b',
    'const A = f(',
    'const { a, b',
    'const',
    'const A = "a\\',
    '/* open',
    "x = 'open",
  ])('terminates on truncated input %j', (source) => {
    expect(Array.isArray(extractVocabularies('a.ts', source))).toBe(true);
  });
});

describe('Go vocabulary extraction', () => {
  it('decodes interpreted strings and keeps raw strings verbatim', () => {
    expect(
      vocab(
        'a.go',
        'const (',
        String.raw`  KindA Kind = "a\x41\n"; KindB = ${'`raw\\n`'}`,
        String.raw`  KindC = "q\"q" // "no"`,
        '  KindD = /* "no" */ "d"',
        ')',
      ),
    ).toEqual({ Kind: ['aA\n', 'raw\\n', 'q"q', 'd'] });
  });

  it('repeats the previous expression list on bare lines', () => {
    expect(
      vocab('a.go', 'const (', '  ModeA, ModeB = "a", "b"', '  ModeC, ModeD', '  ModeE', ')'),
    ).toEqual({ Mode: ['a', 'b'] });
  });

  it('reads multi-line lists and drops mismatched or non-string expressions', () => {
    expect(
      vocab(
        'a.go',
        'const (',
        '  StateA,',
        '  StateB /* x */ =',
        '    "a",',
        '    "b"',
        '  StateC, StateD = pair("no")',
        '  StateE = string("e")',
        '  StateF = len(x) == 2',
        "  StateG = '\\''",
        '  StateH = map[string]string{"h": "i"}',
        ')',
      ),
    ).toEqual({ State: ['a', 'b', 'e', 'h'] });
  });

  it('handles single consts and falls back to the first name without a common prefix', () => {
    expect(
      vocab('a.go', 'const Solo = "s"', 'const N int', 'const (', ' Abc = "a"', ' Xyz = "x"', ')'),
    ).toEqual({ Solo: ['s'], Abc: ['a', 'x'] });
  });

  it('extracts json tags from generic, grouped, and commented structs', () => {
    const source = [
      'type Alias = string',
      'type ID int',
      'type Box[T any] struct { // `json:"no"`',
      '  A T `json:"a,omitempty" yaml:"y"`',
      '  B string "json:\\"no\\""',
      '  C string `yaml:"c"`',
      '  D string `json:",omitempty"`',
      '  E string `json:"open`',
      '  /* `json:"no"` */',
      '}',
      'type (',
      '  Name string;',
      '  Row struct { F string `json:"f"` }',
      '  Bad \'x\' "y" `z`',
      ')',
      'type Empty struct{}',
    ];
    expect(vocab('a.go', ...source)).toEqual({ Box: ['a'], Row: ['f'] });
  });

  it('ignores declarations inside strings, runes, and comments', () => {
    expect(
      vocab(
        'a.go',
        'var s = "const A = \\"a\\""',
        'var r = `const B = "b"',
        'type T struct { X int `',
        "var q = '\\''",
        '// const C = "c"',
        '/* type D struct {} */',
        'const Real = "real"',
      ),
    ).toEqual({ Real: ['real'] });
  });

  it.each([
    'const (',
    'const ( A = "a',
    'const A = "a\\',
    'const ( A,',
    "const A = 'x",
    'const A = `open',
    'type (',
    'type T struct {',
    'type T struct { A int `open',
    'type',
    'type T[K any',
    '/* open',
  ])('terminates on truncated input %j', (source) => {
    expect(Array.isArray(extractVocabularies('a.go', source))).toBe(true);
  });
});

describe('Python, JSON, and unsupported files', () => {
  it('reads annotated upper-case sequences with nested and escaped items', () => {
    expect(
      vocab(
        'a.py',
        'NAMES: list[str] = [',
        `  'a\\n', "b", # 'no'`,
        `  ('nested', ['deeper']), """tri""",`,
        ']',
        "PAIR = ('x', 'y')",
        "Mixed = ['no']",
        "COUNT == ['no']",
        "TOTAL = {'no': 1}",
        'ANNOTATED: int',
        "  INDENTED = ['no']",
        "'''",
        "DOC = ['no']",
        "'''",
        'EMPTY = []',
      ),
    ).toEqual({ NAMES: ['a\n', 'b', 'tri'], PAIR: ['x', 'y'] });
  });

  it.each(["A = ['a", "A = ['a'", 'A = """open', 'A', 'A =', "A = 'x\\"])(
    'terminates on truncated python %j',
    (source) => {
      expect(Array.isArray(extractVocabularies('a.py', source))).toBe(true);
    },
  );

  it('extracts JSON lists of at least four strings', () => {
    expect(vocab('a.json', '["a","b","c","d","a",1]')).toEqual({ '': ['a', 'b', 'c', 'd'] });
    expect(vocab('a.json', '{"few":["a"],"many":["a","b","c","d"],"n":1}')).toEqual({
      many: ['a', 'b', 'c', 'd'],
    });
    expect(vocab('a.json', '[1,2]')).toEqual({});
    expect(vocab('a.json', 'null')).toEqual({});
  });

  it('returns nothing without a supported extension or content', () => {
    for (const file of ['Makefile', 'dir.ts/file', 'trailing.', 'a.rs']) {
      expect(extractVocabularies(file, "const A = ['a']")).toEqual([]);
    }
    expect(extractVocabularies('a.ts', '')).toEqual([]);
    expect(extractVocabularies('a.ts', null as unknown as string)).toEqual([]);
  });
});

describe('detectCrossLaneVocabularyDrift', () => {
  const list = (name: string, values: string[]) =>
    `const ${name} = [${values.map((value) => `'${value}'`).join(', ')}];`;
  const drift = (left: string, right: string) =>
    detectCrossLaneVocabularyDrift([
      { lane: 'left', files: [{ path: 'left.ts', content: left }] },
      { lane: 'right', files: [{ path: 'right.ts', content: right }] },
    ]);

  it('folds a declared alias table into its list and puts the aliased side on the left', () => {
    const right = `${list('CHANNELS', ['a', 'b', 'c', 'd'])}
      const CHANNEL_ALIASES = { a: ['e'], b: ['f'], c: ['g'], d: ['h'] };`;
    const [warning, ...rest] = drift(list('TARGETS', ['e', 'f', 'a', 'z']), right);
    expect(rest).toEqual([]);
    expect(warning).toMatchObject({
      left: { lane: 'right', symbol: 'CHANNELS', aliasSymbol: 'CHANNEL_ALIASES', count: 4 },
      right: { lane: 'left', symbol: 'TARGETS', count: 4 },
      matched: ['a', 'e', 'f'],
      missingInLeft: ['z'],
      coverageRatio: 0.75,
    });
    expect(warning?.summary).toContain('(with alias map CHANNEL_ALIASES)');
  });

  it('does not fold an alias map whose values form another vocabulary in the file', () => {
    const left = `${list('PHASES', ['a', 'b', 'c', 'd'])}
      ${list('ANIMATIONS', ['e', 'f', 'g', 'h'])}
      const phaseAliases = { a: 'e', b: 'f', c: 'g', d: 'h' };`;
    const warnings = drift(left, list('TARGETS', ['a', 'b', 'c', 'z']));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.left).not.toHaveProperty('aliasSymbol');
  });

  it('ignores full coverage, single shared values, and short lists', () => {
    const four = list('A', ['a', 'b', 'c', 'd']);
    expect(drift(four, four)).toEqual([]);
    expect(drift(four, list('B', ['a', 'x', 'y', 'z']))).toEqual([]);
    expect(drift(four, list('B', ['a', 'b', 'x']))).toEqual([]);
  });

  it('compares narrow subsets only with each other', () => {
    const catalog = list('BONES', ['a', 'b', 'c', 'd', 'e']);
    const narrow = list('defaultBones', ['a', 'b', 'c', 'x']);
    expect(drift(catalog, narrow)).toEqual([]);
    expect(drift(list('HTTPBlockedBones', ['a', 'b', 'c', 'd', 'e']), narrow)).toHaveLength(1);
  });

  it('sorts warnings by file and then symbol', () => {
    const symbols = drift(
      `${list('Z', ['a', 'b', 'c', 'd'])}\n${list('A', ['a', 'b', 'c', 'e'])}`,
      list('R', ['a', 'b', 'x', 'y']),
    ).map((warning) => warning.left.symbol);
    expect(symbols).toEqual(['A', 'Z']);
  });

  it('skips test files in each supported naming style', () => {
    const files = ['a.spec.ts', 'dir/a_test.go', 'test_a.py', 'a_test.py'];
    for (const path of files) {
      expect(
        detectCrossLaneVocabularyDrift([
          { lane: 'l', files: [{ path: 'a.ts', content: list('A', ['a', 'b', 'c', 'd']) }] },
          { lane: 'r', files: [{ path, content: list('A', ['a', 'b', 'c', 'z']) }] },
        ]),
      ).toEqual([]);
    }
  });
});

describe('evaluateSemanticContracts', () => {
  const contract: SemanticContract = {
    id: 'k',
    mode: 'exact',
    left_file: 'l.json',
    left_symbol: '$root',
    right_file: 'r.ts',
    right_symbol: 'names',
  };
  const files: Record<string, string> = {
    'l.json': '["a","b","c","d"]',
    'r.ts': "const NAMES = ['a', 'b', 'c', 'd'];",
  };
  const read = (path: string) => files[path] ?? null;

  it('resolves the JSON root and case-insensitive symbols', () => {
    expect(evaluateSemanticContracts([contract], read)).toEqual([]);
  });

  it('treats a throwing reader and a missing alias as errors', () => {
    const [unreadable] = evaluateSemanticContracts([contract], () => {
      throw new Error('EACCES');
    });
    expect(unreadable).toMatchObject({ severity: 'error', coverageRatio: 0 });
    expect(unreadable?.summary).toContain('left file "l.json" is missing');
    const [alias] = evaluateSemanticContracts(
      [{ ...contract, mode: 'mapped_coverage', left_alias_symbol: 'nope' }],
      read,
    );
    expect(alias).toMatchObject({ severity: 'error', left: { aliasSymbol: 'nope' } });
    expect(alias?.summary).toContain('left alias symbol "nope" not found');
  });

  it('compares strictly for an unrecognized mode', () => {
    const odd = { ...contract, mode: 'other' as SemanticContract['mode'] };
    const short = (path: string) => (path === 'r.ts' ? "const NAMES = ['a'];" : read(path));
    expect(evaluateSemanticContracts([odd], short)).toMatchObject([
      { severity: 'warning', missingInRight: ['b', 'c', 'd'], coverageRatio: 1 },
    ]);
  });
});
