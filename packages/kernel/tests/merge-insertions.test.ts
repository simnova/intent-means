import { combineDiff3Insertions, parseDiff3Conflicts } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

interface ConflictSpec {
  before?: string[];
  ours: string[];
  base?: string[];
  theirs: string[];
  after?: string[];
  hasBase?: boolean;
}

function diff3Text(spec: ConflictSpec): string {
  const lines = [
    ...(spec.before ?? []),
    '<<<<<<< ours',
    ...spec.ours,
    ...(spec.hasBase === false ? [] : ['||||||| base', ...(spec.base ?? [])]),
    '=======',
    ...spec.theirs,
    '>>>>>>> theirs',
    ...(spec.after ?? []),
  ];
  return `${lines.join('\n')}\n`;
}

describe('parseDiff3Conflicts', () => {
  it('parses several diff3 and merge-style sections with line ranges', () => {
    const lines = [
      'before',
      '<<<<<<< ours-a',
      'ours one',
      '||||||| base-a',
      'base one',
      '=======',
      'theirs one',
      '>>>>>>> theirs-a',
      'middle',
      '<<<<<<< ours-b',
      'ours two',
      '||||||| base-b',
      '=======',
      'theirs two',
      '>>>>>>> theirs-b',
      'after',
      '<<<<<<< ours-c',
      'ours three',
      '=======',
      'theirs three',
      '>>>>>>> theirs-c',
      'end',
    ];
    const parsed = parseDiff3Conflicts(`${lines.join('\n')}\n`);

    expect(parsed.sections).toHaveLength(3);
    expect(parsed.sections[0]).toMatchObject({
      index: 0,
      startLine: 2,
      endLine: 8,
      oursLabel: 'ours-a',
      baseLabel: 'base-a',
      theirsLabel: 'theirs-a',
      hasBase: true,
      complete: true,
      ours: ['ours one'],
      base: ['base one'],
      theirs: ['theirs one'],
    });
    expect(parsed.sections[1]).toMatchObject({
      index: 1,
      startLine: 10,
      endLine: 15,
      hasBase: true,
      complete: true,
      ours: ['ours two'],
      base: [],
      theirs: ['theirs two'],
    });
    expect(parsed.sections[2]).toMatchObject({
      index: 2,
      startLine: 17,
      endLine: 21,
      hasBase: false,
      baseLabel: null,
      complete: true,
      ours: ['ours three'],
      theirs: ['theirs three'],
    });
  });

  it('returns no sections for conflict-free text', () => {
    expect(parseDiff3Conflicts('plain\ntext\n').sections).toEqual([]);
  });
});

function mergeReason(filePath: string, ours: string[], theirs: string[]) {
  const [section] = combineDiff3Insertions(diff3Text({ ours, theirs }), { filePath }).sections;
  return { reason: section?.reason, names: section?.conflictingNames };
}

const isSupportedMergeInsertionsPath = (filePath: string) =>
  mergeReason(filePath, ['one'], ['two']).reason !== 'unsupported-file-type';

describe('supported paths', () => {
  it('accepts only the listed code extensions and JSON files', () => {
    expect(isSupportedMergeInsertionsPath('src/a.ts')).toBe(true);
    expect(isSupportedMergeInsertionsPath('src/a.TSX')).toBe(true);
    expect(isSupportedMergeInsertionsPath('src/a.mjs')).toBe(true);
    expect(isSupportedMergeInsertionsPath('src/main.go')).toBe(true);
    expect(isSupportedMergeInsertionsPath('src/main.GO')).toBe(true);
    expect(isSupportedMergeInsertionsPath('README.md')).toBe(false);
    expect(isSupportedMergeInsertionsPath('data.json')).toBe(true);
    expect(isSupportedMergeInsertionsPath('package.json')).toBe(true);
    expect(isSupportedMergeInsertionsPath('package-lock.json')).toBe(false);
    expect(isSupportedMergeInsertionsPath('data.jsonc')).toBe(false);
    expect(isSupportedMergeInsertionsPath('dir.with.dots/file')).toBe(false);
  });
});

describe('JSON files through combineDiff3Insertions', () => {
  it('resolves a package.json trailing-comma append conflict', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {'],
      ours: ['    "test": "vitest",', '    "build": "tsc"'],
      base: ['    "test": "vitest"'],
      theirs: ['    "test": "vitest",', '    "lint": "eslint"'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'package.json' });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.hasConflicts).toBe(false);
    expect(result.content).toBe(
      [
        '{',
        '  "scripts": {',
        '    "test": "vitest",',
        '    "build": "tsc",',
        '    "lint": "eslint"',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
  });

  it('resolves an empty-base insertion of two disjoint dependencies', () => {
    const content = diff3Text({
      before: ['{', '  "dependencies": {'],
      ours: ['    "alpha": "1.0.0"'],
      theirs: ['    "beta": "2.0.0"'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'package.json' });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.hasConflicts).toBe(false);
    expect(result.content).toBe(
      [
        '{',
        '  "dependencies": {',
        '    "alpha": "1.0.0",',
        '    "beta": "2.0.0"',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
  });

  it('refuses when both sides add the same script key with different values', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {'],
      ours: ['    "test": "vitest",', '    "coverage": "ours"'],
      base: ['    "test": "vitest"'],
      theirs: ['    "test": "vitest",', '    "coverage": "theirs"'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'package.json' });
    expect(result.content).toBe(content);
    expect(result.changed).toBe(false);
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['coverage'],
    });
  });

  it('refuses a key that already exists elsewhere in the same object', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {', '    "test": "vitest",'],
      ours: ['    "test": "ours",'],
      theirs: ['    "lint": "eslint",'],
      after: ['    "dev": "vite"', '  }', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'package.json' });
    expect(result.content).toBe(content);
    expect(result.changed).toBe(false);
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['test'],
    });
  });
});

describe('safe independent insertions', () => {
  it('keeps both interface members inserted at the same point', () => {
    const content = diff3Text({
      before: ['interface Packet {'],
      ours: ['  alphaId: string;'],
      theirs: ['  betaCount: number;'],
      after: ['}'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/packet.ts',
      order: 'ours-first',
    });

    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      ['interface Packet {', '  alphaId: string;', '  betaCount: number;', '}', ''].join('\n'),
    );
    expect(result.hasConflicts).toBe(false);
  });

  it('keeps both import lines inserted at the same point', () => {
    const content = diff3Text({
      ours: ["import { alphaThing } from './alpha.js';"],
      theirs: ["import BetaThing from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/index.ts',
      order: 'theirs-first',
    });

    expect(result.sections[0]?.resolved).toBe(true);
    expect(result.content).toContain("import BetaThing from './beta.js';");
    expect(result.content).toContain("import { alphaThing } from './alpha.js';");
    expect(result.content.indexOf('import BetaThing')).toBeLessThan(
      result.content.indexOf('import { alphaThing }'),
    );
  });

  it('keeps both multi-line import statements inserted at the same point', () => {
    const content = diff3Text({
      ours: ['import {', '  alphaThing,', "} from './alpha.js';"],
      theirs: ['import {', '  betaThing,', "} from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/index.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]?.resolved).toBe(true);
    expect(result.content).toContain('alphaThing');
    expect(result.content).toContain('betaThing');
  });

  it('keeps both multi-line JSX prop spreads inserted at the same point', () => {
    const content = diff3Text({
      before: ['export const view = <Widget'],
      ours: ['      {...alphaProps}', '      {...moreAlphaProps}'],
      theirs: ['      {...betaProps}', '      {...moreBetaProps}'],
      after: ['    />;'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/view.tsx',
      order: 'ours-first',
    });

    expect(result.sections[0]?.resolved).toBe(true);
    expect(result.content).toBe(
      [
        'export const view = <Widget',
        '      {...alphaProps}',
        '      {...moreAlphaProps}',
        '      {...betaProps}',
        '      {...moreBetaProps}',
        '    />;',
        '',
      ].join('\n'),
    );
  });

  it('keeps both JSX elements sharing a conditional prop spread and closer', () => {
    const content = diff3Text({
      before: ['export const view = ('],
      ours: [
        '  {alphaReady ? (',
        '    <AlphaPanel',
        '      {...(now ? { now } : {})}',
        '    />',
        '  ) : null}',
      ],
      theirs: [
        '  {betaReady ? (',
        '    <BetaPanel',
        '      {...(now ? { now } : {})}',
        '    />',
        '  ) : null}',
      ],
      after: [');'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/view.tsx',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      [
        'export const view = (',
        '  {alphaReady ? (',
        '    <AlphaPanel',
        '      {...(now ? { now } : {})}',
        '    />',
        '  ) : null}',
        '  {betaReady ? (',
        '    <BetaPanel',
        '      {...(now ? { now } : {})}',
        '    />',
        '  ) : null}',
        ');',
        '',
      ].join('\n'),
    );
    expect(result.content.match(/\{\.\.\.\(now \? \{ now \} : \{\}\)\}/g)).toHaveLength(2);
    expect(result.content.match(/\) : null\}/g)).toHaveLength(2);
  });

  it('keeps both const blocks sharing a ternary continuation line', () => {
    const content = diff3Text({
      ours: [
        'const alphaDelay =',
        '  alphaEnabled ? 100',
        '  : undefined;',
        'const alphaLabel = computeAlphaLabel();',
      ],
      theirs: [
        'const betaDelay =',
        '  betaEnabled ? 200',
        '  : undefined;',
        'const betaLabel = computeBetaLabel();',
      ],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/a.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      [
        'const alphaDelay =',
        '  alphaEnabled ? 100',
        '  : undefined;',
        'const alphaLabel = computeAlphaLabel();',
        'const betaDelay =',
        '  betaEnabled ? 200',
        '  : undefined;',
        'const betaLabel = computeBetaLabel();',
        '',
      ].join('\n'),
    );
    expect(result.content.match(/: undefined;/g)).toHaveLength(2);
  });

  it('keeps one copy of identical insertions', () => {
    const content = diff3Text({
      ours: ['  gammaMember: string;'],
      theirs: ['  gammaMember: string;'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'identical' });
    expect(result.content.match(/gammaMember/g)).toHaveLength(1);
    expect(result.hasConflicts).toBe(false);
  });

  it('auto order is stable when ours and theirs are swapped', () => {
    const alpha = ['  alphaMember: string;'];
    const beta = ['  betaMember: number;'];
    const first = combineDiff3Insertions(diff3Text({ ours: alpha, theirs: beta }), {
      filePath: 'src/a.ts',
      order: 'auto',
    });
    const swapped = combineDiff3Insertions(diff3Text({ ours: beta, theirs: alpha }), {
      filePath: 'src/a.ts',
      order: 'auto',
    });

    expect(first.content).toBe(swapped.content);
    expect(first.content.indexOf('alphaMember')).toBeLessThan(first.content.indexOf('betaMember'));
  });

  it('defaults to auto order', () => {
    const content = diff3Text({
      ours: ['  betaMember: number;'],
      theirs: ['  alphaMember: string;'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.content.indexOf('alphaMember')).toBeLessThan(
      result.content.indexOf('betaMember'),
    );
  });

  it('keeps destructured bindings with different names together', () => {
    const content = diff3Text({
      ours: ['const { alpha, beta } = alphaSource;'],
      theirs: ['const { gamma, delta } = betaSource;'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'src/a.ts',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
      conflictingNames: [],
    });
    expect(result.content).toContain('alphaSource');
    expect(result.content).toContain('betaSource');
  });

  it.each([
    {
      name: 'object pattern against object pattern',
      ours: ['const { a } = x;'],
      theirs: ['const { b } = y;'],
    },
    {
      name: 'rename binding different targets from the same source key',
      ours: ['const { a: b } = x;'],
      theirs: ['const { a: c } = y;'],
    },
    {
      name: 'rename source key against a plain declaration of that key',
      ours: ['const { a: b } = x;'],
      theirs: ['const a = y;'],
    },
    {
      name: 'nested pattern source key against a plain declaration',
      ours: ['const { a: { b } } = x;'],
      theirs: ['const a = y;'],
    },
    {
      name: 'identifier read in a default value',
      ours: ['const { a = b } = x;'],
      theirs: ['const b = y;'],
    },
    {
      name: 'uninitialized declarations with different names',
      ours: ['let a: number;'],
      theirs: ['let b: string;'],
    },
    {
      name: 'object pattern spanning several lines with different names',
      ours: ['const {', '  a,', '} = x;'],
      theirs: ['const {', '  b,', '} = y;'],
    },
    {
      name: 'multiline rename binding different targets from the same key',
      ours: ['const {', '  a: b,', '} = x;'],
      theirs: ['const {', '  a: c,', '} = y;'],
    },
    {
      name: 'array pattern spanning several lines with different names',
      ours: ['const [', '  a,', '] = x;'],
      theirs: ['const [', '  b,', '] = y;'],
    },
  ])('keeps $name together', ({ ours, theirs }) => {
    const content = diff3Text({ ours, theirs });
    const result = combineDiff3Insertions(content, { filePath: 'x.ts', order: 'ours-first' });
    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
      conflictingNames: [],
    });
    expect(result.hasConflicts).toBe(false);
  });

  it('keeps differently named functions each destructuring in their own body', () => {
    const content = diff3Text({
      ours: ['function alpha() {', '  const { x } = getAlpha();', '  return x;', '}'],
      theirs: ['function beta() {', '  const { x } = getBeta();', '  return x;', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'x.ts', order: 'ours-first' });
    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
      conflictingNames: [],
    });
    expect(result.content).toContain('function alpha()');
    expect(result.content).toContain('function beta()');
    expect(result.hasConflicts).toBe(false);
  });

  it('ignores brackets inside strings, templates and comments', () => {
    const content = diff3Text({
      ours: ['const alphaText = `value \u0024{computeAlpha()} (ok)`;'],
      theirs: ['const betaText = "brackets [(}";'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]?.resolved).toBe(true);
  });
});

describe('unsafe sections stay unresolved', () => {
  it('both sides modify the same existing line', () => {
    const content = diff3Text({
      ours: ["const mode = 'ours';"],
      base: ["const mode = 'base';"],
      theirs: ["const mode = 'theirs';"],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'base-non-empty' });
    expect(result.content).toBe(content);
  });

  it('both sides declare the same const name', () => {
    const content = diff3Text({
      ours: ['const loadPacket = () => alpha();'],
      theirs: ['const loadPacket = () => beta();'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['loadPacket'],
    });
    expect(result.content).toBe(content);
  });

  it('both sides declare the same const name with different right-hand sides', () => {
    const content = diff3Text({
      ours: ['const pageSize = 20;'],
      theirs: ['const pageSize = 50;'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['pageSize'],
    });
    expect(result.content).toBe(content);
  });

  // This pair previously resolved as an independent insertion; keeping both
  // lines redeclared alpha and beta, which is invalid TypeScript.
  it('both sides destructure the same names', () => {
    const content = diff3Text({
      ours: ['const { alpha, beta } = alphaSource;'],
      theirs: ['const { alpha, beta } = betaSource;'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['alpha', 'beta'],
    });
    expect(result.content).toBe(content);
  });

  it.each([
    {
      name: 'identical object destructuring',
      ours: ['const { a } = foo();'],
      theirs: ['const { a } = bar();'],
      conflictingNames: ['a'],
    },
    {
      name: 'object destructuring against a plain declaration',
      ours: ['const { a } = foo();'],
      theirs: ['const a = bar();'],
      conflictingNames: ['a'],
    },
    {
      name: 'identical array destructuring',
      ours: ['const [a, setA] = useState(0);'],
      theirs: ['const [a, setA] = useState(1);'],
      conflictingNames: ['a', 'setA'],
    },
    {
      name: 'uninitialized declarations with different types',
      ours: ['let a: number;'],
      theirs: ['let a: string;'],
      conflictingNames: ['a'],
    },
    {
      name: 'uninitialized declaration in a later declarator',
      ours: ['let a, b;'],
      theirs: ['let b: string;'],
      conflictingNames: ['b'],
    },
    {
      name: 'renamed binding against a plain declaration of the target',
      ours: ['const { a: b } = foo();'],
      theirs: ['const b = bar();'],
      conflictingNames: ['b'],
    },
    {
      name: 'renamed bindings colliding on the target name',
      ours: ['const { a: b } = foo();'],
      theirs: ['const { x: b } = bar();'],
      conflictingNames: ['b'],
    },
    {
      name: 'destructured bindings with defaults',
      ours: ['const { a = 1 } = foo();'],
      theirs: ['const { a = 2 } = bar();'],
      conflictingNames: ['a'],
    },
    {
      name: 'object rest bindings',
      ours: ['const { a, ...rest } = foo();'],
      theirs: ['const { ...rest } = bar();'],
      conflictingNames: ['rest'],
    },
    {
      name: 'array rest bindings',
      ours: ['const [a, ...rest] = foo();'],
      theirs: ['const [...rest] = bar();'],
      conflictingNames: ['rest'],
    },
    {
      name: 'nested object pattern bindings',
      ours: ['const { a: { b } } = foo();'],
      theirs: ['const { b } = bar();'],
      conflictingNames: ['b'],
    },
    {
      name: 'nested array pattern bindings',
      ours: ['const [{ a }, [b]] = foo();'],
      theirs: ['const { b } = bar();'],
      conflictingNames: ['b'],
    },
    {
      name: 'array pattern bindings with defaults and holes',
      ours: ['const [x, , y = 2, ...rest] = foo();'],
      theirs: ['const rest = bar();'],
      conflictingNames: ['rest'],
    },
    {
      name: 'object pattern spanning several lines',
      ours: ['const {', '  alpha,', '  beta: gamma,', '} = foo();'],
      theirs: ['const gamma = bar();'],
      conflictingNames: ['gamma'],
    },
    {
      name: 'array pattern spanning several lines',
      ours: ['const [', '  a,', '  setA,', '] = useState(0);'],
      theirs: ['const [a] = useState(1);'],
      conflictingNames: ['a'],
    },
    {
      name: 'later declarator destructuring',
      ours: ['const a = 1, { b } = foo();'],
      theirs: ['const { b } = bar();'],
      conflictingNames: ['b'],
    },
    {
      name: 'exported destructured bindings',
      ours: ['export const { a } = foo();'],
      theirs: ['const a = bar();'],
      conflictingNames: ['a'],
    },
  ])('clashes on $name', ({ ours, theirs, conflictingNames }) => {
    const content = diff3Text({ ours, theirs });
    const result = combineDiff3Insertions(content, { filePath: 'x.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames,
    });
    expect(result.content).toBe(content);
    expect(result.hasConflicts).toBe(true);
  });

  it('both sides insert the same complete statement', () => {
    const content = diff3Text({
      ours: ['const alphaWarmup = loadAlpha();', 'refresh();'],
      theirs: ['const betaWarmup = loadBeta();', 'refresh();'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['refresh'],
    });
    expect(result.content).toBe(content);
  });

  it('both sides declare the same optional method', () => {
    const content = diff3Text({
      before: ['interface Sink {'],
      ours: ['  releaseFeedback?(id: string): void;'],
      theirs: ['  releaseFeedback?(input: Packet): void;'],
      after: ['}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['releaseFeedback'],
    });
    expect(result.content).toBe(content);
  });

  it('both sides import the same local name through an alias', () => {
    const content = diff3Text({
      ours: ["import { loadPacket } from './alpha.js';"],
      theirs: ["import { other as loadPacket } from './beta.js';"],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['loadPacket'],
    });
  });

  it('both sides import the same namespace name', () => {
    const content = diff3Text({
      ours: ["import * as packetApi from './alpha.js';"],
      theirs: ["import * as packetApi from './beta.js';"],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]?.resolved).toBe(false);
    expect(result.sections[0]?.reason).toBe('duplicate-declaration');
  });

  it('one side deletes base lines while the other inserts', () => {
    const content = diff3Text({
      ours: [],
      base: ['  legacyMember: string;'],
      theirs: ['  newMember: string;'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'base-non-empty' });
    expect(result.content).toBe(content);
  });

  it('an insertion that leaves a bracket open stays unresolved', () => {
    const content = diff3Text({
      ours: ['const alphaValue = compute('],
      theirs: ['const betaValue = compute(1);'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'unbalanced' });
    expect(result.content).toBe(content);
  });

  it('an insertion that leaves a string open stays unresolved', () => {
    const content = diff3Text({
      ours: ['const alphaLabel = "unterminated;'],
      theirs: ["const betaLabel = 'done';"],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'unbalanced' });
    expect(result.content).toBe(content);
  });

  it.each(['notes.md', 'package-lock.json'])('a %s file stays unresolved', (filePath) => {
    const content = diff3Text({
      ours: ['  alphaId: string;'],
      theirs: ['  betaCount: number;'],
    });
    const result = combineDiff3Insertions(content, { filePath });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'unsupported-file-type',
    });
    expect(result.content).toBe(content);
  });

  it('merge-style conflicts without a base section stay unresolved', () => {
    const content = diff3Text({
      ours: ['  alphaId: string;'],
      theirs: ['  betaCount: number;'],
      hasBase: false,
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'missing-base' });
    expect(result.content).toBe(content);
  });

  it('a file with one safe and one unsafe section resolves only the safe one', () => {
    const lines = [
      'interface One {',
      '<<<<<<< ours',
      '  alphaId: string;',
      '||||||| base',
      '=======',
      '  betaCount: number;',
      '>>>>>>> theirs',
      '}',
      '<<<<<<< ours',
      "const mode = 'ours';",
      '||||||| base',
      "const mode = 'base';",
      '=======',
      "const mode = 'theirs';",
      '>>>>>>> theirs',
      '',
    ];
    const content = lines.join('\n');
    const result = combineDiff3Insertions(content, {
      filePath: 'src/a.ts',
      order: 'ours-first',
    });

    expect(result.sectionsResolved).toBe(1);
    expect(result.sectionsUnresolved).toBe(1);
    expect(result.sections[0]).toMatchObject({ resolved: true });
    expect(result.sections[1]).toMatchObject({ resolved: false, reason: 'base-non-empty' });
    expect(result.content).toContain('  alphaId: string;\n  betaCount: number;');
    expect(result.content).toContain("<<<<<<< ours\nconst mode = 'ours';");
    expect(result.content).toContain("const mode = 'theirs';\n>>>>>>> theirs");
    expect(result.hasConflicts).toBe(true);
  });
});

describe('barrel export collisions', () => {
  it('keeps disjoint single-line re-exports together', () => {
    const content = diff3Text({
      ours: ["export { foo, type Bar, baz as qux } from './mod.js';"],
      theirs: ["export { other, type Other, thing as otherQux } from './other.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
      conflictingNames: [],
    });
    expect(result.content).toBe(
      [
        "export { foo, type Bar, baz as qux } from './mod.js';",
        "export { other, type Other, thing as otherQux } from './other.js';",
        '',
      ].join('\n'),
    );
    expect(result.hasConflicts).toBe(false);
  });

  it('handles compact spacing in re-export statements', () => {
    const disjoint = combineDiff3Insertions(
      diff3Text({
        ours: ["export{alpha}from './alpha.js';"],
        theirs: ["export*as betaApi from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts', order: 'ours-first' },
    );
    expect(disjoint.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });

    const colliding = combineDiff3Insertions(
      diff3Text({
        ours: ["export{shared}from './alpha.js';"],
        theirs: ["export{baz as shared}from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(colliding.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['shared'],
    });
  });

  it.each(['src/barrel.ts', 'src/barrel.js', 'src/barrel.tsx', 'src/barrel.jsx', 'src/barrel.mjs'])(
    'keeps disjoint re-exports in %s together',
    (filePath) => {
      const content = diff3Text({
        ours: ["export { alphaThing } from './alpha.js';"],
        theirs: ["export { betaThing } from './beta.js';"],
      });

      const result = combineDiff3Insertions(content, { filePath, order: 'ours-first' });

      expect(result.sections[0]).toMatchObject({
        resolved: true,
        reason: 'independent-insertions',
      });
      expect(result.content).toContain("export { alphaThing } from './alpha.js';");
      expect(result.content).toContain("export { betaThing } from './beta.js';");
      expect(result.hasConflicts).toBe(false);
    },
  );

  it('registers only exported alias names, so a local name can be exported twice', () => {
    const reExport = combineDiff3Insertions(
      diff3Text({
        ours: ["export { foo as alphaFoo } from './alpha.js';"],
        theirs: ["export { foo as betaFoo } from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts', order: 'ours-first' },
    );
    expect(reExport.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(reExport.content).toContain("export { foo as alphaFoo } from './alpha.js';");
    expect(reExport.content).toContain("export { foo as betaFoo } from './beta.js';");

    const localList = combineDiff3Insertions(
      diff3Text({
        ours: ['export { sharedLocal as alphaExport };'],
        theirs: ['export { sharedLocal as betaExport };'],
      }),
      { filePath: 'src/barrel.ts', order: 'ours-first' },
    );
    expect(localList.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(localList.content).toContain('alphaExport');
    expect(localList.content).toContain('betaExport');
  });

  it('keeps disjoint multiline re-exports together', () => {
    const content = diff3Text({
      ours: [
        'export {',
        '  alphaThing,',
        '  type AlphaOptions,',
        '  gamma as alphaGamma,',
        "} from './alpha.js';",
      ],
      theirs: [
        'export {',
        '  betaThing,',
        '  type BetaOptions as PublicBetaOptions,',
        "} from './beta.js';",
      ],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
      conflictingNames: [],
    });
    expect(result.content).toBe(
      [
        'export {',
        '  alphaThing,',
        '  type AlphaOptions,',
        '  gamma as alphaGamma,',
        "} from './alpha.js';",
        'export {',
        '  betaThing,',
        '  type BetaOptions as PublicBetaOptions,',
        "} from './beta.js';",
        '',
      ].join('\n'),
    );
  });

  it('does not read a multiline type specifier as a local type declaration', () => {
    const content = diff3Text({
      ours: ['export {', '  type Shared as AlphaShared,', "} from './alpha.js';"],
      theirs: ['export {', '  type Shared as BetaShared,', "} from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(result.content).toContain('type Shared as AlphaShared');
    expect(result.content).toContain('type Shared as BetaShared');
  });

  it('keeps disjoint type-only re-exports together', () => {
    const content = diff3Text({
      ours: ["export type { Alpha, Beta as PublicBeta } from './alpha.js';"],
      theirs: ["export type { Gamma, Delta as PublicDelta } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(result.content).toContain('export type { Alpha, Beta as PublicBeta }');
    expect(result.content).toContain('export type { Gamma, Delta as PublicDelta }');
  });

  it('keeps a namespace re-export together with a disjoint named re-export', () => {
    const content = diff3Text({
      ours: ["export * as alphaApi from './alpha.js';"],
      theirs: ["export { betaThing } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(result.content).toContain("export * as alphaApi from './alpha.js';");
    expect(result.content).toContain("export { betaThing } from './beta.js';");
  });

  it('keeps an empty export list together with a disjoint re-export', () => {
    const content = diff3Text({
      ours: ['export {};'],
      theirs: ["export { foo } from './foo.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
  });

  it('keeps disjoint multiline re-exports containing comments together', () => {
    const content = diff3Text({
      ours: [
        'export {',
        '  /* alpha } handled, below */',
        '  alphaThing, // trailing } comment',
        "} from './alpha.js';",
      ],
      theirs: ['export {', '  // beta } handled, below', '  betaThing,', "} from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(result.content).toContain('alphaThing');
    expect(result.content).toContain('betaThing');
  });

  it('fails closed when both sides re-export the same plain name from different modules', () => {
    const content = diff3Text({
      ours: ["export { foo } from './alpha.js';"],
      theirs: ["export { foo } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['foo'],
    });
    expect(result.content).toBe(content);
    expect(result.hasConflicts).toBe(true);
  });

  it.each(['src/barrel.ts', 'src/barrel.js', 'src/barrel.tsx', 'src/barrel.jsx', 'src/barrel.mjs'])(
    'fails closed on the same exported name in %s',
    (filePath) => {
      const content = diff3Text({
        ours: ["export { sharedThing } from './alpha.js';"],
        theirs: ["export { other as sharedThing } from './beta.js';"],
      });

      const result = combineDiff3Insertions(content, { filePath });

      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'conflicting-names',
        conflictingNames: ['sharedThing'],
      });
      expect(result.content).toBe(content);
    },
  );

  it('reports colliding exported names sorted across aliases and type specifiers', () => {
    const content = diff3Text({
      ours: ["export { zebra, type Alpha, gamma as middle, delta } from './alpha.js';"],
      theirs: ["export { other as zebra, Beta as Alpha, x as middle, epsilon } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['Alpha', 'middle', 'zebra'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed on the same exported name in multiline re-export blocks', () => {
    const content = diff3Text({
      ours: ['export {', '  foo,', '  bar,', "} from './alpha.js';"],
      theirs: ['export {', '  baz as foo,', "} from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['foo'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed on the same exported name in multiline type specifiers', () => {
    const content = diff3Text({
      ours: ['export {', '  type Config,', "} from './alpha.js';"],
      theirs: ['export {', '  type Other as Config,', "} from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['Config'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed on colliding export type names, sorted', () => {
    const content = diff3Text({
      ours: ["export type { Foo, Bar as Baz } from './alpha.js';"],
      theirs: ["export type { Other as Foo, Baz } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['Baz', 'Foo'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed on colliding names in local export lists', () => {
    const aliased = combineDiff3Insertions(
      diff3Text({
        ours: ['export { foo, bar as shared };'],
        theirs: ['export { baz as shared, qux };'],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(aliased.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['shared'],
    });

    const plain = combineDiff3Insertions(
      diff3Text({
        ours: ['export { foo };'],
        theirs: ['export { foo as foo };'],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(plain.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['foo'],
    });
  });

  it('fails closed when namespace exports collide with each other or with a named export', () => {
    const namespaceVsNamespace = combineDiff3Insertions(
      diff3Text({
        ours: ["export * as api from './alpha.js';"],
        theirs: ["export * as api from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(namespaceVsNamespace.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['api'],
    });
    expect(namespaceVsNamespace.content).toContain('<<<<<<< ours');

    const namespaceVsNamed = combineDiff3Insertions(
      diff3Text({
        ours: ["export * as api from './alpha.js';"],
        theirs: ["export { beta as api } from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(namespaceVsNamed.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['api'],
    });

    const typeNamespace = combineDiff3Insertions(
      diff3Text({
        ours: ["export type * as apiTypes from './alpha.js';"],
        theirs: ["export * as apiTypes from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(typeNamespace.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['apiTypes'],
    });
  });

  it('fails closed on colliding quoted and default exported names', () => {
    const quoted = combineDiff3Insertions(
      diff3Text({
        ours: ['export { alpha as "shared-name" } from \'./alpha.js\';'],
        theirs: ['export { beta as "shared-name" } from \'./beta.js\';'],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(quoted.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['shared-name'],
    });

    const defaultExport = combineDiff3Insertions(
      diff3Text({
        ours: ["export { alpha as default } from './alpha.js';"],
        theirs: ["export { beta as default } from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(defaultExport.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['default'],
    });
  });

  it('fails closed with conflicting-names when the colliding export line is identical', () => {
    const content = diff3Text({
      ours: ["export { foo } from './shared.js';", "export { alpha } from './alpha.js';"],
      theirs: ["export { foo } from './shared.js';", "export { beta } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['foo'],
    });
    expect(result.content).toBe(content);
  });

  it('still reports duplicate-declaration beside disjoint exports', () => {
    const content = diff3Text({
      ours: ['const pageSize = 20;', "export { alpha } from './alpha.js';"],
      theirs: ['const pageSize = 50;', "export { beta } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['pageSize'],
    });
    expect(result.content).toBe(content);
  });

  it('still reports duplicate-declaration for duplicated exported declarations', () => {
    const content = diff3Text({
      ours: ['export const alphaValue = 1;'],
      theirs: ['export const alphaValue = 2;'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['alphaValue'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed when an exported declaration collides with a re-export', () => {
    const declarationVsReExport = combineDiff3Insertions(
      diff3Text({
        ours: ['export const foo = 1;'],
        theirs: ["export { bar as foo } from './beta.js';"],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(declarationVsReExport.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['foo'],
    });

    const interfaceVsTypeReExport = combineDiff3Insertions(
      diff3Text({
        ours: ['export interface Foo {', '  x: number;', '}'],
        theirs: ["export type { Foo } from './types.js';"],
      }),
      { filePath: 'src/barrel.ts' },
    );
    expect(interfaceVsTypeReExport.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['Foo'],
    });
    expect(interfaceVsTypeReExport.content).toContain('<<<<<<< ours');
  });

  it('fails closed when both sides add a default export', () => {
    const content = diff3Text({
      ours: ['export default function alpha() { return 1; }'],
      theirs: ['export default class Beta {}'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames: ['default'],
    });
    expect(result.content).toBe(content);
  });

  it('treats a named default export as exporting only default', () => {
    const content = diff3Text({
      ours: ['export default function foo() { return 1; }'],
      theirs: ["export { foo } from './beta.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
  });

  it('fails closed when both sides bare-wildcard re-export', () => {
    const pairs: { ours: string; theirs: string }[] = [
      { ours: "export * from './a.js';", theirs: "export * from './b.js';" },
      { ours: "export type * from './a.js';", theirs: "export type * from './b.js';" },
      { ours: "export type * from './a.js';", theirs: "export * from './b.js';" },
    ];
    for (const pair of pairs) {
      const content = diff3Text({ ours: [pair.ours], theirs: [pair.theirs] });
      const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'conflicting-names',
        conflictingNames: ['*'],
      });
      expect(result.content).toBe(content);
    }
  });

  it('keeps disjoint namespace wildcard re-exports together', () => {
    const content = diff3Text({
      ours: ["export * as a from './a.js';"],
      theirs: ["export * as b from './b.js';"],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(result.content).toContain("export * as a from './a.js';");
    expect(result.content).toContain("export * as b from './b.js';");
  });
});

describe('exported variable declarations', () => {
  function expectExportRefused(ours: string[], theirs: string[], conflictingNames: string[]): void {
    const content = diff3Text({ ours, theirs });
    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'conflicting-names',
      conflictingNames,
    });
    expect(result.content).toBe(content);
  }

  function expectExportResolved(ours: string[], theirs: string[]): void {
    const content = diff3Text({ ours, theirs });
    const result = combineDiff3Insertions(content, {
      filePath: 'src/barrel.ts',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
      conflictingNames: [],
    });
    expect(result.content).toContain(ours[0] ?? '');
    expect(result.content).toContain(theirs[0] ?? '');
  }

  it('fails closed on later declarators and semicolon-packed exports', () => {
    expectExportRefused(['export const a = 1, b = 2;'], ["export { b } from './b.js';"], ['b']);
    expectExportRefused(
      ['export const a = 1; export const b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const a = 1; export function b() {}'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const a = 1,', '  b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
  });

  it('fails closed on destructured exported bindings', () => {
    expectExportRefused(
      ['export const { foo } = obj;'],
      ["export { foo } from './b.js';"],
      ['foo'],
    );
    expectExportRefused(
      ['export const { foo: bar } = obj;'],
      ["export { bar } from './b.js';"],
      ['bar'],
    );
    expectExportRefused(
      ['export const { a: { b } } = obj;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const { foo = 1 } = obj;'],
      ["export { foo } from './b.js';"],
      ['foo'],
    );
    expectExportRefused(
      ['export const { foo, ...rest } = obj;'],
      ["export { rest } from './b.js';"],
      ['rest'],
    );
    expectExportRefused(
      ['export const { "k": foo, [key]: bar } = obj;'],
      ["export { foo } from './b.js';"],
      ['foo'],
    );
    expectExportRefused(
      ['export const [x, , y = 2, ...rest] = arr;'],
      ["export { y } from './b.js';"],
      ['y'],
    );
    expectExportRefused(
      ['export const [x, , y = 2, ...rest] = arr;'],
      ["export { rest } from './b.js';"],
      ['rest'],
    );
    expectExportRefused(
      ['export const [{ alpha }, beta] = arr;'],
      ["export { alpha } from './b.js';"],
      ['alpha'],
    );
  });

  it('fails closed on a colliding declarator after commas in literals and calls', () => {
    const templateLine = 'export const a = `x, b = 1 $' + '{fn(1, 2)}`, b = 2;';
    expectExportRefused(
      ['export const a = "x, b = 1", b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused([templateLine], ["export { b } from './b.js';"], ['b']);
    expectExportRefused(
      ['export const a = /x, b = 1/, b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const a = fn(x, 1), b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
  });

  it('fails closed when the first declarator target cannot be parsed', () => {
    expectExportRefused(['export const \\u0061bc = 1;'], ["export { b } from './b.js';"], ['b']);
  });

  it('keeps disjoint exported variables together', () => {
    expectExportResolved(['export const a = 1, b = 2;'], ["export { c } from './c.js';"]);
    expectExportResolved(['export const { foo: bar } = obj;'], ["export { foo } from './b.js';"]);
    expectExportResolved(
      ['export const m: Map<string, Foo> = new Map<string, Foo>();'],
      ["export type { Foo } from './b.js';"],
    );
    expectExportResolved(['export const a = fn(x, b);'], ["export { b } from './b.js';"]);
    expectExportResolved(['export const a = /^https?:\\/\\//;'], ["export { b } from './b.js';"]);
  });

  it('fails closed on declarators after regex literals and divisions', () => {
    expectExportRefused(
      ['export const a = /^https?:\\/\\//, b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const a = /^https?:\\/\\//; export const b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const a = x! / 2, b = 1 / 3;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const a = x / 2, b = 1 / 3;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
  });

  it('fails closed on declarators after regexes following operators and keywords', () => {
    expectExportRefused(
      ['export const a = "" + /\\/\\//, b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
    expectExportRefused(
      ['export const a = typeof /\\/\\//, b = 2;'],
      ["export { b } from './b.js';"],
      ['b'],
    );
  });

  it('does not resolve an unterminated regex after an arrow function', () => {
    const content = diff3Text({
      ours: ['export const a = () => /"/, b = 2;'],
      theirs: ["export { b } from './b.js';"],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });
    expect(result.sections[0]?.resolved).toBe(false);
    expect(result.content).toBe(content);
  });

  it('fails closed on unicode or escaped exported declarator names', () => {
    const cases: { ours: string; theirs: string }[] = [
      { ours: 'export const a = 1, \\u0062 = 2;', theirs: "export { b } from './b.js';" },
      { ours: 'export const a = 1, café = 2;', theirs: "export { café } from './b.js';" },
      { ours: 'export const é = 1;', theirs: "export { é } from './b.js';" },
      { ours: 'export const { café } = obj;', theirs: "export { café } from './b.js';" },
      { ours: 'export const a = 1, [\\u0062] = arr;', theirs: "export { b } from './b.js';" },
    ];
    for (const testCase of cases) {
      const content = diff3Text({ ours: [testCase.ours], theirs: [testCase.theirs] });
      const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });
      expect(result.sections[0]?.resolved).toBe(false);
      expect(result.content).toBe(content);
    }
  });

  it('fails closed when an ambiguous exported name faces a declared name', () => {
    // The escape spells `b`, so this pair is a real redeclaration.
    const content = diff3Text({ ours: ['export const \\u0062 = 1;'], theirs: ['const b = 2;'] });
    const result = combineDiff3Insertions(content, { filePath: 'src/barrel.ts' });
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['b'],
    });
    expectExportRefused(['export const \\u0062 = 1;'], ['const c = 2;'], ['c']);
  });

  it('sorts multiple conflicting declared names', () => {
    for (const theirs of [
      ['const alpha = 3;', 'const zebra = 4;'],
      ['const zebra = 4;', 'const alpha = 3;'],
    ]) {
      const content = diff3Text({
        ours: ['const zebra = 1;', 'const alpha = 2;'],
        theirs,
      });
      const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'duplicate-declaration',
        conflictingNames: ['alpha', 'zebra'],
      });
      expect(result.content).toBe(content);
    }
  });

  it('sorts multiple conflicting exported names in either order', () => {
    expectExportRefused(
      ['export const zebra = 1;', 'export const alpha = 2;'],
      ["export { alpha, zebra } from './b.js';"],
      ['alpha', 'zebra'],
    );
    expectExportRefused(
      ['export const zebra = 1;', 'export const alpha = 2;'],
      ["export { zebra, alpha } from './b.js';"],
      ['alpha', 'zebra'],
    );
  });

  it('sorts the declared names an ambiguous export collides with', () => {
    expectExportRefused(
      ['export const \\u0062 = 1;'],
      ['const gamma = 1;', 'const beta = 2;'],
      ['beta', 'gamma'],
    );
    expectExportRefused(
      ['const gamma = 1;', 'const beta = 2;'],
      ['export const \\u0062 = 1;'],
      ['beta', 'gamma'],
    );
  });

  it('sorts exported names when both sides are ambiguous', () => {
    expectExportRefused(
      ['export const \\u0062 = 1;', 'export const mango = 1;'],
      ['export const \\u0063 = 2;', 'export const berry = 2;'],
      ['berry', 'mango'],
    );
  });
});

describe('Go supported paths and side analysis', () => {
  it('recognizes only .go files as Go paths', () => {
    // `func Run()` declares a name in Go only.
    const isGoPath = (filePath: string) =>
      mergeReason(filePath, ['func Run() { a() }'], ['func Run() { b() }']).names?.includes('Run');
    expect(isGoPath('src/main.go')).toBe(true);
    expect(isGoPath('src\\main.GO')).toBe(true);
    expect(isGoPath('src/main.go.txt')).toBe(false);
    expect(isGoPath('src/main.ts')).toBe(false);
    expect(isGoPath('go')).toBe(false);
  });

  it('ignores braces in raw strings, rune literals, and comments', () => {
    const side = [
      "// comment with {[( \"unterminated and 'rune'",
      '/* block {[( "quoted" \'x\' `raw` */',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Go raw string content, not a TS template
      'const alphaRaw = `raw {[( )]} ${notCode} "quoted"`',
      "const alphaBrace = '{'",
      "const alphaQuote = '\\''",
      "const alphaDouble = '\"'",
    ];
    expect(mergeReason('a.go', side, ['const beta = 1']).reason).toBe('independent-insertions');
    expect(mergeReason('a.go', side, ['const alphaRaw = 1'])).toEqual({
      reason: 'duplicate-declaration',
      names: ['alphaRaw'],
    });
  });

  it('reports unbalanced Go snippets', () => {
    const unbalancedSnippets: string[][] = [
      ['func Alpha() {'],
      ['var alpha = compute('],
      ['var alpha = values['],
      ['var alpha = (]'],
      ['const alpha = "unterminated'],
      ['const alpha = `unterminated'],
      ["const alpha = 'a"],
      ['/* unterminated'],
    ];
    for (const snippet of unbalancedSnippets) {
      expect(mergeReason('a.go', snippet, ['const beta = 1']).reason, snippet[0]).toBe(
        'unbalanced',
      );
    }
  });
});

describe('Go imports', () => {
  it('keeps both import specs inserted inside an import block', () => {
    const content = diff3Text({
      before: ['import ('],
      ours: ['\t"fmt"'],
      theirs: ['\t"os"'],
      after: [')'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/main.go',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(['import (', '\t"fmt"', '\t"os"', ')', ''].join('\n'));
    expect(result.hasConflicts).toBe(false);
  });

  it('fails closed when both sides import the same path', () => {
    const content = diff3Text({
      before: ['import ('],
      ours: ['\t"fmt"', '\t"os"'],
      theirs: ['\t"fmt"', '\t"strings"'],
      after: [')'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['fmt'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed when both sides use the same import alias', () => {
    const content = diff3Text({
      before: ['import ('],
      ours: ['\talpha "example.com/alpha"'],
      theirs: ['\talpha "example.com/beta"'],
      after: [')'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['alpha'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed when an explicit alias matches a derived import name', () => {
    const content = diff3Text({
      before: ['import ('],
      ours: ['\t"fmt"'],
      theirs: ['\tfmt "example.com/otherfmt"'],
      after: [')'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['fmt'],
    });
  });

  it('keeps an aliased import and a plain import together', () => {
    const content = diff3Text({
      before: ['import ('],
      ours: ['\talpha "example.com/alpha"'],
      theirs: ['\t"os"'],
      after: [')'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/main.go',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toContain('\talpha "example.com/alpha"\n\t"os"');
  });

  it('keeps blank imports of different paths together', () => {
    const content = diff3Text({
      before: ['import ('],
      ours: ['\t_ "example.com/alpha"'],
      theirs: ['\t_ "example.com/beta"'],
      after: [')'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]?.resolved).toBe(true);
  });

  it('keeps single import declarations and whole import blocks together', () => {
    const single = combineDiff3Insertions(
      diff3Text({ ours: ['import "fmt"'], theirs: ['import "os"'] }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(single.sections[0]?.resolved).toBe(true);
    expect(single.content).toContain('import "fmt"\nimport "os"');

    const grouped = combineDiff3Insertions(
      diff3Text({
        ours: ['import (', '\t"fmt"', '\t"os"', ')'],
        theirs: ['import (', '\t"strings"', ')'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(grouped.sections[0]?.resolved).toBe(true);
  });
});

describe('Go top-level declarations', () => {
  it('keeps both independent funcs', () => {
    const content = diff3Text({
      ours: ['func Alpha() int {', '\treturn 1', '}'],
      theirs: ['func Beta() int {', '\treturn 2', '}'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/main.go',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toContain('func Alpha() int {\n\treturn 1\n}\nfunc Beta() int {');
  });

  it('keeps independent receiver methods and generic funcs', () => {
    const methods = combineDiff3Insertions(
      diff3Text({
        ours: ['func (s *Server) Start() {}'],
        theirs: ['func (s *Server) Stop() {}'],
      }),
      { filePath: 'src/server.go', order: 'ours-first' },
    );
    expect(methods.sections[0]?.resolved).toBe(true);
    expect(methods.content).toContain('func (s *Server) Start() {}\nfunc (s *Server) Stop() {}');

    const generic = combineDiff3Insertions(
      diff3Text({
        ours: ['func Identity[T any](value T) T { return value }'],
        theirs: ['func Double[T any](value T) T { return value }'],
      }),
      { filePath: 'src/generic.go' },
    );
    expect(generic.sections[0]?.resolved).toBe(true);
  });

  it('fails closed on duplicate func and method names', () => {
    const duplicateFunc = combineDiff3Insertions(
      diff3Text({
        ours: ['func Alpha() int { return 1 }'],
        theirs: ['func Alpha() int { return 2 }'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicateFunc.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Alpha'],
    });

    const duplicateMethod = combineDiff3Insertions(
      diff3Text({
        ours: ['func (s *Server) Start() { s.alpha() }'],
        theirs: ['func (s *Server) Start() { s.beta() }'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicateMethod.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Start'],
    });
    expect(duplicateMethod.content).toContain('<<<<<<< ours');
  });

  it('keeps independent types, consts, and vars', () => {
    const types = combineDiff3Insertions(
      diff3Text({
        ours: ['type Alpha struct {', '\tID int', '}'],
        theirs: ['type Beta struct {', '\tName string', '}'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(types.sections[0]?.resolved).toBe(true);

    const consts = combineDiff3Insertions(
      diff3Text({
        ours: ['const Alpha = 1'],
        theirs: ['const Beta int = 2'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(consts.sections[0]?.resolved).toBe(true);
    expect(consts.content).toContain('const Alpha = 1\nconst Beta int = 2');

    const vars = combineDiff3Insertions(
      diff3Text({
        ours: ['var Alpha int'],
        theirs: ['var Beta = 2'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(vars.sections[0]?.resolved).toBe(true);
  });

  it('fails closed on duplicate type, const, and var names', () => {
    const cases: { ours: string[]; theirs: string[]; name: string }[] = [
      {
        ours: ['type Alpha struct { ID int }'],
        theirs: ['type Alpha struct { Name string }'],
        name: 'Alpha',
      },
      { ours: ['const Alpha = 1'], theirs: ['const Alpha = 2'], name: 'Alpha' },
      { ours: ['var Alpha int'], theirs: ['var Alpha string'], name: 'Alpha' },
    ];
    for (const testCase of cases) {
      const result = combineDiff3Insertions(
        diff3Text({ ours: testCase.ours, theirs: testCase.theirs }),
        { filePath: 'src/main.go' },
      );
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'duplicate-declaration',
        conflictingNames: [testCase.name],
      });
    }
  });

  it('handles grouped const declarations', () => {
    const independent = combineDiff3Insertions(
      diff3Text({
        ours: ['const (', '\tAlpha = 1', '\tBeta = 2', ')'],
        theirs: ['const (', '\tGamma = 3', ')'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(independent.sections[0]?.resolved).toBe(true);

    const duplicate = combineDiff3Insertions(
      diff3Text({
        ours: ['const (', '\tAlpha = 1', ')'],
        theirs: ['const (', '\tAlpha = 2', '\tBeta = 3', ')'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicate.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Alpha'],
    });
  });

  it('registers every spec on a semicolon-separated grouped declaration line', () => {
    const cases: { ours: string[]; theirs: string[]; name: string }[] = [
      { ours: ['const ( Alpha; Beta )'], theirs: ['const Beta = 2'], name: 'Beta' },
      { ours: ['var ( Alpha; Beta )'], theirs: ['var Beta string'], name: 'Beta' },
      { ours: ['type ( Alpha; Beta )'], theirs: ['type Beta int'], name: 'Beta' },
      {
        ours: ['const ( Alpha = 1; Beta; Gamma )'],
        theirs: ['const Gamma = 3'],
        name: 'Gamma',
      },
      {
        ours: ['const (', 'Alpha = iota', 'Beta', 'Gamma', ')'],
        theirs: ['const Gamma = 3'],
        name: 'Gamma',
      },
    ];
    for (const testCase of cases) {
      const result = combineDiff3Insertions(
        diff3Text({ ours: testCase.ours, theirs: testCase.theirs }),
        { filePath: 'src/main.go' },
      );
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'duplicate-declaration',
        conflictingNames: [testCase.name],
      });
    }
  });

  it('keeps independent interface methods and fails closed on duplicates', () => {
    const independent = combineDiff3Insertions(
      diff3Text({
        before: ['type Sink interface {'],
        ours: ['\tRelease() error'],
        theirs: ['\tClose() error'],
        after: ['}'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(independent.sections[0]?.resolved).toBe(true);

    const duplicate = combineDiff3Insertions(
      diff3Text({
        before: ['type Sink interface {'],
        ours: ['\tRelease() error'],
        theirs: ['\tRelease(id string) error'],
        after: ['}'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicate.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Release'],
    });
  });
});

describe('Go strings, comments, and unbalanced insertions', () => {
  it('keeps insertions whose raw strings and comments contain braces and quotes', () => {
    const content = diff3Text({
      ours: [
        '/* braces {[( and "quote" and \'rune\' and `tick` */',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Go raw string content, not a TS template
        'const alphaText = `raw {[( )]} ${interp} "quoted"`',
      ],
      theirs: ['// }][( "unterminated comment', 'const betaText = "done"'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/main.go',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.hasConflicts).toBe(false);
  });

  it('keeps insertions with rune literals containing brackets and quotes', () => {
    const content = diff3Text({
      ours: ["const alphaBrace = '{'", "const alphaQuote = '\\''"],
      theirs: ["const betaParen = '('", "const betaQuote = '\"'"],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]?.resolved).toBe(true);
  });

  it('does not treat commented-out declarations as declarations', () => {
    const content = diff3Text({
      ours: ['// func Alpha() {}', 'const alpha = 1'],
      theirs: ['const beta = 2'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]?.resolved).toBe(true);
  });

  it('fails closed when a Go insertion leaves a brace open', () => {
    const content = diff3Text({
      ours: ['func Alpha() {'],
      theirs: ['func Beta() {}'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'unbalanced' });
    expect(result.content).toBe(content);
  });

  it('fails closed when a Go insertion leaves parens or brackets unbalanced', () => {
    const cases: { ours: string[]; theirs: string[] }[] = [
      { ours: ['var alpha = compute('], theirs: ['var beta = compute(1)'] },
      { ours: ['var alpha = values['], theirs: ['var beta = values[0]'] },
      { ours: ['var alpha = (]'], theirs: ['var beta = 1'] },
    ];
    for (const testCase of cases) {
      const content = diff3Text({ ours: testCase.ours, theirs: testCase.theirs });
      const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });
      expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'unbalanced' });
      expect(result.content).toBe(content);
    }
  });

  it('fails closed when a Go insertion leaves a string, raw string, rune, or comment open', () => {
    const cases: { ours: string[]; theirs: string[] }[] = [
      { ours: ['const alpha = "unterminated'], theirs: ['const beta = "done"'] },
      { ours: ['const alpha = `unterminated'], theirs: ['const beta = 2'] },
      { ours: ["const alpha = 'a"], theirs: ["const beta = 'b'"] },
      { ours: ['/* unterminated', 'const alpha = 1'], theirs: ['const beta = 2'] },
    ];
    for (const testCase of cases) {
      const content = diff3Text({ ours: testCase.ours, theirs: testCase.theirs });
      const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });
      expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'unbalanced' });
      expect(result.content).toBe(content);
    }
  });
});

describe('Go unsafe sections stay unresolved', () => {
  it('fails closed when the Go base section is non-empty', () => {
    const content = diff3Text({
      ours: ['const alpha = 1'],
      base: ['const mode = "base"'],
      theirs: ['const beta = 2'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'base-non-empty' });
    expect(result.content).toBe(content);
  });

  it('fails closed when one Go side is empty', () => {
    const content = diff3Text({
      ours: [],
      theirs: ['const beta = 2'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'empty-side' });
    expect(result.content).toBe(content);
  });

  it('keeps one copy of identical Go insertions', () => {
    const content = diff3Text({
      ours: ['const alpha = 1'],
      theirs: ['const alpha = 1'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'src/main.go' });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'identical' });
    expect(result.content.match(/const alpha/g)).toHaveLength(1);
  });
});

describe('Go switch, select, and literal entries', () => {
  it('keeps independent switch cases', () => {
    const content = diff3Text({
      before: ['switch value {'],
      ours: ['case "alpha":', '\treturn 1'],
      theirs: ['case "beta":', '\treturn 2'],
      after: ['}'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/main.go',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      ['switch value {', 'case "alpha":', '\treturn 1', 'case "beta":', '\treturn 2', '}', ''].join(
        '\n',
      ),
    );
  });

  it('fails closed on duplicate switch case expressions', () => {
    const stringCase = combineDiff3Insertions(
      diff3Text({
        before: ['switch value {'],
        ours: ['case "alpha":', '\treturn 1'],
        theirs: ['case "alpha":', '\treturn 2'],
        after: ['}'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(stringCase.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['alpha'],
    });

    const numericCase = combineDiff3Insertions(
      diff3Text({
        before: ['switch value {'],
        ours: ['case 1:', '\treturn 1'],
        theirs: ['case 2:', '\treturn 2'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(numericCase.sections[0]?.resolved).toBe(true);

    const duplicateNumeric = combineDiff3Insertions(
      diff3Text({
        before: ['switch value {'],
        ours: ['case 1:', '\treturn 1'],
        theirs: ['case 1:', '\treturn 2'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicateNumeric.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['1'],
    });

    const overlapping = combineDiff3Insertions(
      diff3Text({
        before: ['switch value {'],
        ours: ['case 1, 2:', '\treturn 1'],
        theirs: ['case 2, 3:', '\treturn 2'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(overlapping.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['2'],
    });
  });

  it('keeps independent select cases and fails closed on duplicates', () => {
    const independent = combineDiff3Insertions(
      diff3Text({
        before: ['select {'],
        ours: ['case item := <-alphaCh:', '\tuseAlpha(item)'],
        theirs: ['case item := <-betaCh:', '\tuseBeta(item)'],
        after: ['}'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(independent.sections[0]?.resolved).toBe(true);

    const duplicate = combineDiff3Insertions(
      diff3Text({
        before: ['select {'],
        ours: ['case item := <-alphaCh:', '\tuseAlpha(item)'],
        theirs: ['case item := <-alphaCh:', '\tuseBeta(item)'],
        after: ['}'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicate.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
    });
  });

  it('keeps cases in whole switch blocks with different expressions', () => {
    const result = combineDiff3Insertions(
      diff3Text({
        ours: ['switch {', 'case alpha:', '\treturn 1', '}'],
        theirs: ['switch {', 'case beta:', '\treturn 2', '}'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );

    expect(result.sections[0]?.resolved).toBe(true);
  });

  it('keeps independent struct literal fields and fails closed on duplicate keys', () => {
    const independent = combineDiff3Insertions(
      diff3Text({
        before: ['const config = Config{'],
        ours: ['\tName: "alpha",'],
        theirs: ['\tAge: 3,'],
        after: ['}'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(independent.sections[0]?.resolved).toBe(true);
    expect(independent.content).toContain('\tName: "alpha",\n\tAge: 3,');

    const duplicate = combineDiff3Insertions(
      diff3Text({
        before: ['const config = Config{'],
        ours: ['\tName: "alpha",'],
        theirs: ['\tName: "beta",'],
        after: ['}'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicate.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Name'],
    });
  });

  it('keeps independent map entries and fails closed on duplicate keys', () => {
    const independent = combineDiff3Insertions(
      diff3Text({
        before: ['var counts = map[string]int{'],
        ours: ['\t"alpha": 1,'],
        theirs: ['\t"beta": 2,'],
        after: ['}'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(independent.sections[0]?.resolved).toBe(true);

    const duplicate = combineDiff3Insertions(
      diff3Text({
        before: ['var counts = map[string]int{'],
        ours: ['\t"alpha": 1,'],
        theirs: ['\t"alpha": 2,'],
        after: ['}'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicate.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['alpha'],
    });
  });

  it('keeps independent slice literal entries', () => {
    const content = diff3Text({
      before: ['var names = []string{'],
      ours: ['\t"alpha",'],
      theirs: ['\t"beta",'],
      after: ['}'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'src/main.go',
      order: 'ours-first',
    });

    expect(result.sections[0]?.resolved).toBe(true);
    expect(result.content).toContain('\t"alpha",\n\t"beta",');
  });

  it('keeps independent struct type fields and fails closed on duplicates', () => {
    const independent = combineDiff3Insertions(
      diff3Text({
        before: ['type Config struct {'],
        ours: ['\tName string'],
        theirs: ['\tAge int'],
        after: ['}'],
      }),
      { filePath: 'src/main.go', order: 'ours-first' },
    );
    expect(independent.sections[0]?.resolved).toBe(true);

    const duplicate = combineDiff3Insertions(
      diff3Text({
        before: ['type Config struct {'],
        ours: ['\tName string'],
        theirs: ['\tName int'],
        after: ['}'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicate.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Name'],
    });
  });

  it('detects duplicate embedded struct fields by type name', () => {
    const duplicate = combineDiff3Insertions(
      diff3Text({
        before: ['type Config struct {'],
        ours: ['\tpkg.Address'],
        theirs: ['\tAddress'],
        after: ['}'],
      }),
      { filePath: 'src/main.go' },
    );
    expect(duplicate.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Address'],
    });
  });
});

describe('Go duplicate expression keys and bare declarations', () => {
  it('fails closed on duplicate qualified keys', () => {
    const content = diff3Text({ ours: ['pkg.A: 1,'], theirs: ['pkg.A: 2,'] });

    const result = combineDiff3Insertions(content, { filePath: 'a.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['pkg.A'],
    });
    expect(result.content).toBe(content);
  });

  it('fails closed on duplicate keys that are not a single identifier', () => {
    const cases: { ours: string[]; theirs: string[]; name: string }[] = [
      { ours: ['-1: "a",'], theirs: ['-1: "b",'], name: '-1' },
      { ours: ['{1, 2}: "a",'], theirs: ['{1, 2}: "b",'], name: '{1,2}' },
      {
        ours: ['[2]int{1, 2}: "a",'],
        theirs: ['[2]int{1, 2}: "b",'],
        name: '[2]int{1,2}',
      },
    ];
    for (const testCase of cases) {
      const content = diff3Text({ ours: testCase.ours, theirs: testCase.theirs });
      const result = combineDiff3Insertions(content, { filePath: 'a.go' });
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'duplicate-declaration',
        conflictingNames: [testCase.name],
      });
      expect(result.content).toBe(content);
    }
  });

  it('fails closed on an interface method without results matching one with results', () => {
    const content = diff3Text({ ours: ['Close()'], theirs: ['Close() error'] });

    const result = combineDiff3Insertions(content, { filePath: 'a.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['Close'],
    });
    expect(result.content).toBe(content);
  });

  it('shares one namespace between bare names and const/var/field specs', () => {
    const cases: { ours: string[]; theirs: string[] }[] = [
      { ours: ['Foo'], theirs: ['Foo = 3'] },
      { ours: ['Foo int = 3'], theirs: ['Foo = 4'] },
    ];
    for (const testCase of cases) {
      const content = diff3Text({ ours: testCase.ours, theirs: testCase.theirs });
      const result = combineDiff3Insertions(content, { filePath: 'a.go' });
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'duplicate-declaration',
        conflictingNames: ['Foo'],
      });
      expect(result.content).toBe(content);
    }
  });
});

describe('Go duplicate fragment statements and case order hazards', () => {
  it('fails closed on identical complete fragment-level statement lines', () => {
    const content = diff3Text({
      ours: ['mu.Lock()', 'a()'],
      theirs: ['mu.Lock()', 'b()'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'a.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
    });
    expect(result.content).toBe(content);
  });

  it('detects a declaration after postfix ++/-- (statement terminators, not continuations)', () => {
    for (const increment of ['count++', 'count--']) {
      expect(
        mergeReason('a.go', [increment, 'result := compute()'], ['result := other()']).names,
      ).toEqual(['result']);
    }
    // A spaced binary `+` at end of line is still a continuation, so the
    // following line is not a new entry and declares nothing.
    expect(
      mergeReason('a.go', ['count = count +', 'result := compute()'], ['result := other()']).names,
    ).toEqual([]);
  });

  it('fails closed when a declaration after postfix ++ collides across sides', () => {
    const content = diff3Text({
      ours: ['count++', 'result := compute()'],
      theirs: ['result := other()'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'a.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['result'],
    });
    expect(result.content).toBe(content);
  });

  it('does not resolve a loose statement against a leading case clause', () => {
    const cases: { ours: string[]; theirs: string[] }[] = [
      { ours: ['x++'], theirs: ['case 3:', '\ty()'] },
      { ours: ['case 3:', '\ty()'], theirs: ['x++'] },
      { ours: ['case 1:', '\ta()'], theirs: ['x++', 'case 3:', '\ty()'] },
    ];
    for (const testCase of cases) {
      const content = diff3Text({ ours: testCase.ours, theirs: testCase.theirs });
      const result = combineDiff3Insertions(content, { filePath: 'a.go' });
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'duplicate-declaration',
      });
      expect(result.content).toBe(content);
    }
  });

  it('does not resolve a trailing fallthrough combined with another case side', () => {
    const cases: { ours: string[]; theirs: string[] }[] = [
      { ours: ['case 1:', '\tfallthrough'], theirs: ['case 2:', '\ty()'] },
      { ours: ['case 2:', '\ty()'], theirs: ['case 1:', '\tfallthrough'] },
      { ours: ['fallthrough'], theirs: ['case 3:', '\ty()'] },
    ];
    for (const testCase of cases) {
      const content = diff3Text({ ours: testCase.ours, theirs: testCase.theirs });
      const result = combineDiff3Insertions(content, { filePath: 'a.go' });
      expect(result.sections[0]).toMatchObject({
        resolved: false,
        reason: 'duplicate-declaration',
      });
      expect(result.content).toBe(content);
    }
  });
});

describe('Go duplicate default clauses', () => {
  it('fails closed when both sides insert a default clause', () => {
    const content = diff3Text({
      ours: ['default:', '\ta()'],
      theirs: ['default:', '\tb()'],
    });

    const result = combineDiff3Insertions(content, { filePath: 'a.go' });

    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: ['default'],
    });
    expect(result.content).toBe(content);
  });

  it('keeps a case clause and a default clause together', () => {
    const content = diff3Text({
      ours: ['case 1:', '\ta()'],
      theirs: ['default:', '\tb()'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'a.go',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(result.content).toContain('case 1:\n\ta()\ndefault:\n\tb()');
    expect(result.hasConflicts).toBe(false);
  });

  it('keeps case 1 and case 2 with identical bodies together', () => {
    const content = diff3Text({
      ours: ['case 1:', '\ta()'],
      theirs: ['case 2:', '\ta()'],
    });

    const result = combineDiff3Insertions(content, {
      filePath: 'a.go',
      order: 'ours-first',
    });

    expect(result.sections[0]).toMatchObject({
      resolved: true,
      reason: 'independent-insertions',
    });
    expect(result.content).toContain('case 1:\n\ta()\ncase 2:\n\ta()');
    expect(result.hasConflicts).toBe(false);
  });
});

describe('Go independent insertions that must still resolve', () => {
  interface ResolvingCase {
    name: string;
    before?: string[];
    ours: string[];
    theirs: string[];
    after?: string[];
  }

  const resolvingCases: ResolvingCase[] = [
    {
      name: 'different qualified and expression map keys',
      ours: ['pkg.A: 1,'],
      theirs: ['pkg.B: 2,'],
    },
    {
      name: 'different numeric expression keys',
      ours: ['-1: "a",'],
      theirs: ['-2: "b",'],
    },
    {
      name: 'different composite expression keys',
      ours: ['{1, 2}: "a",'],
      theirs: ['{1, 3}: "b",'],
    },
    {
      name: 'different string map keys',
      ours: ['"alpha": 1,'],
      theirs: ['"beta": 2,'],
    },
    {
      name: 'identical inner lines in two different funcs',
      ours: ['func Alpha() {', '\treturn nil', '}'],
      theirs: ['func Beta() {', '\treturn nil', '}'],
    },
    {
      name: 'identical bodies in two different cases',
      ours: ['case 1:', '\treturn nil'],
      theirs: ['case 2:', '\treturn nil'],
    },
    {
      name: 'different import specs',
      before: ['import ('],
      ours: ['\t"fmt"'],
      theirs: ['\t"os"'],
      after: [')'],
    },
    {
      name: 'different struct fields',
      before: ['type Config struct {'],
      ours: ['\tName string'],
      theirs: ['\tAge int'],
      after: ['}'],
    },
    {
      name: 'a method and an unrelated type',
      ours: ['Close() error'],
      theirs: ['type Server struct {', '\tPort int', '}'],
    },
    {
      name: 'a method without results and an unrelated type',
      ours: ['Close()'],
      theirs: ['type Server struct {}'],
    },
    {
      name: 'identical comment and blank lines around different statements',
      ours: ['// same comment', '', 'a()'],
      theirs: ['// same comment', '', 'b()'],
    },
    {
      name: 'a statement line only inside a raw string on one side',
      ours: ['const alphaText = `start', 'mu.Lock()', 'end`'],
      theirs: ['mu.Lock()', 'b()'],
    },
    {
      name: 'a statement line only inside a block comment on one side',
      ours: ['/* start', 'mu.Lock()', 'end */', 'a()'],
      theirs: ['mu.Lock()', 'b()'],
    },
  ];

  for (const testCase of resolvingCases) {
    it(`keeps ${testCase.name} together`, () => {
      const result = combineDiff3Insertions(
        diff3Text({
          before: testCase.before,
          ours: testCase.ours,
          theirs: testCase.theirs,
          after: testCase.after,
        }),
        { filePath: 'a.go', order: 'ours-first' },
      );

      expect(result.sections[0]).toMatchObject({
        resolved: true,
        reason: 'independent-insertions',
      });
      expect(result.hasConflicts).toBe(false);
    });
  }
});

describe('declarations read by the parser', () => {
  const combine = (ours: string[], theirs: string[], filePath = 'x.ts') =>
    combineDiff3Insertions(diff3Text({ ours, theirs }), { filePath, order: 'ours-first' })
      .sections[0];

  it.each([
    {
      name: 'a generic call in a default value',
      ours: ['const { a, b = new Map<string, number>() } = x;'],
      theirs: ['const a = 1;'],
      conflictingNames: ['a'],
    },
    {
      name: 'a var hoisted out of a block',
      ours: ['if (z) { var a = 1 }'],
      theirs: ['const a = 2;'],
      conflictingNames: ['a'],
    },
    {
      name: 'non-ASCII binding names',
      ours: ['const { é } = x;'],
      theirs: ['const é = 1;'],
      conflictingNames: ['é'],
    },
    {
      name: 'using declarations',
      ours: ['using a = open();'],
      theirs: ['using a = openOther();'],
      conflictingNames: ['a'],
    },
    {
      name: 'case clauses sharing the switch scope',
      ours: ['case 1:', '  const { a } = x;', '  break;'],
      theirs: ['case 2:', '  const a = 1;', '  break;'],
      conflictingNames: ['a'],
    },
    {
      name: 'a fragment with a return',
      ours: ['const { a } = x;', 'return a;'],
      theirs: ['const a = 1;'],
      conflictingNames: ['a'],
    },
  ])('clashes on $name', ({ ours, theirs, conflictingNames }) => {
    expect(combine(ours, theirs)).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames,
    });
  });

  it('leaves declarations that do not parse conflicted', () => {
    expect(combine(['else const = 1;'], ['const a = 2;'])).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
    });
  });

  it.each([
    {
      name: 'functions destructuring the same prop',
      ours: ['function alpha(props) {', '  const { x } = props;', '}'],
      theirs: ['function beta(props) {', '  const { x } = props;', '}'],
    },
    {
      name: 'object methods declaring the same local',
      ours: ['alpha() {', '  const x = 1;', '},'],
      theirs: ['beta() {', '  const x = 2;', '},'],
    },
    {
      name: 'a fragment without declarations that does not parse',
      ours: ['case 1:', '  alpha();'],
      theirs: ['case 2:', '  beta();'],
    },
    {
      name: 'else branches with their own locals',
      ours: ['else if (a) { const x = 1; }'],
      theirs: ['else if (b) { const x = 2; }'],
    },
    {
      name: 'chained calls with their own locals',
      ours: ['.then(() => { const x = 1; })'],
      theirs: ['.catch(() => { const x = 2; })'],
    },
  ])('combines $name', ({ ours, theirs }) => {
    expect(combine(ours, theirs)).toMatchObject({ resolved: true });
  });

  it('combines large insertions', () => {
    const side = (prefix: string) =>
      Array.from({ length: 8000 }, (_, index) => `const ${prefix}${index} = ${index};`);
    expect(combine(side('alpha'), side('beta'))).toMatchObject({ resolved: true });
  });
});

it('reads a class member line with a long run of spaces in one pass', () => {
  const text = diff3Text({
    before: ['class Example {'],
    ours: ['  first = 1;'],
    theirs: [`  second${' '.repeat(2_000)}value`],
    after: ['}'],
  });
  const started = performance.now();
  combineDiff3Insertions(text, { filePath: 'example.ts' });
  expect(performance.now() - started).toBeLessThan(2_000);
});
