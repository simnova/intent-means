import {
  combineDiff3Insertions,
  isSupportedMergeInsertionsPath,
  parseDiff3Conflicts,
} from '@intentmeans/kernel';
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

describe('supported paths', () => {
  it('accepts only the listed code extensions', () => {
    expect(isSupportedMergeInsertionsPath('src/a.ts')).toBe(true);
    expect(isSupportedMergeInsertionsPath('src/a.TSX')).toBe(true);
    expect(isSupportedMergeInsertionsPath('src/a.mjs')).toBe(true);
    expect(isSupportedMergeInsertionsPath('README.md')).toBe(false);
    expect(isSupportedMergeInsertionsPath('data.json')).toBe(false);
    expect(isSupportedMergeInsertionsPath('dir.with.dots/file')).toBe(false);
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

  it('does not treat destructured props as declarations', () => {
    const content = diff3Text({
      ours: ['const { alpha, beta } = alphaSource;'],
      theirs: ['const { alpha, beta } = betaSource;'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'src/a.ts' });
    expect(result.sections[0]?.resolved).toBe(true);
    expect(result.content).toContain('alphaSource');
    expect(result.content).toContain('betaSource');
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

  it.each(['notes.md', 'data.json'])('a %s file stays unresolved', (filePath) => {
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
