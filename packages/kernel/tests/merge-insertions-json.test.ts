import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { combineDiff3Insertions } from '@intentmeans/kernel';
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

function textOf(lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

type CombineResult = ReturnType<typeof combineDiff3Insertions>;

function expectRefused(result: CombineResult, input: string): void {
  expect(result.content).toBe(input);
  expect(result.changed).toBe(false);
  expect(result.hasConflicts).toBe(true);
  expect(result.sections).toHaveLength(1);
  expect(result.sections[0]?.resolved).toBe(false);
  expect(result.sectionsResolved).toBe(0);
  expect(result.sectionsUnresolved).toBe(1);
}

function twoSectionText(secondTheirsLine: string): string {
  return textOf([
    '{',
    '  "a": {',
    '    "keep": 0,',
    '<<<<<<< ours',
    '    "b": 1,',
    '||||||| base',
    '=======',
    '    "c": 2,',
    '>>>>>>> theirs',
    '    "d": 3',
    '  },',
    '  "z": {',
    '<<<<<<< ours',
    '    "y": 1',
    '||||||| base',
    '=======',
    secondTheirsLine,
    '>>>>>>> theirs',
    '  }',
    '}',
  ]);
}

/** Only the JSON rules add the comma these two insertions need between them. */
function isJsonMergeInsertionsPath(filePath: string): boolean {
  const content = diff3Text({
    before: ['{', '  "a": 1,'],
    ours: ['  "b": 2'],
    theirs: ['  "c": 3'],
    after: ['}'],
  });
  return combineDiff3Insertions(content, { filePath, order: 'ours-first' }).content.includes(
    '"b": 2,',
  );
}

describe('paths merged as JSON', () => {
  it('accepts only .json paths, excluding generated lockfiles', () => {
    expect(isJsonMergeInsertionsPath('package.json')).toBe(true);
    expect(isJsonMergeInsertionsPath('src/data.json')).toBe(true);
    expect(isJsonMergeInsertionsPath('src/data.JSON')).toBe(true);
    expect(isJsonMergeInsertionsPath('src\\data.json')).toBe(true);
    expect(isJsonMergeInsertionsPath('package-lock.json')).toBe(false);
    expect(isJsonMergeInsertionsPath('src/package-lock.json')).toBe(false);
    expect(isJsonMergeInsertionsPath('src/PACKAGE-LOCK.JSON')).toBe(false);
    expect(isJsonMergeInsertionsPath('npm-shrinkwrap.json')).toBe(false);
    expect(isJsonMergeInsertionsPath('src/npm-shrinkwrap.json')).toBe(false);
    expect(isJsonMergeInsertionsPath('.json')).toBe(false);
    expect(isJsonMergeInsertionsPath('src/.json')).toBe(false);
    expect(isJsonMergeInsertionsPath('data.jsonc')).toBe(false);
    expect(isJsonMergeInsertionsPath('data.json5')).toBe(false);
    expect(isJsonMergeInsertionsPath('data.txt')).toBe(false);
    expect(isJsonMergeInsertionsPath('src/data.ts')).toBe(false);
    expect(isJsonMergeInsertionsPath('noext')).toBe(false);
    expect(isJsonMergeInsertionsPath('dir.with.dots/file')).toBe(false);
  });
});

describe('pure JSON insertions', () => {
  it('keeps both object keys inserted in the middle, all with commas', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "b": 2,'],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.hasConflicts).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.content).toBe(
      textOf(['{', '  "a": 1,', '  "b": 2,', '  "c": 3,', '  "z": 9', '}']),
    );
  });

  it('keeps both keys inserted into an empty object with no commas on the sides', () => {
    const content = diff3Text({
      before: ['{', '  "empty": {'],
      ours: ['    "x": 1'],
      theirs: ['    "y": 2'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf(['{', '  "empty": {', '    "x": 1,', '    "y": 2', '  }', '}']),
    );
  });

  it('keeps both array items inserted in the middle', () => {
    const content = diff3Text({
      before: ['{', '  "items": [', '    "a",'],
      ours: ['    "b",'],
      theirs: ['    "c",'],
      after: ['    "z"', '  ]', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf(['{', '  "items": [', '    "a",', '    "b",', '    "c",', '    "z"', '  ]', '}']),
    );
  });

  it('allows the same key inside different nested objects', () => {
    const content = diff3Text({
      before: ['{'],
      ours: ['  "b": {', '    "x": 1', '  },'],
      theirs: ['  "c": {', '    "x": 2', '  }'],
      after: ['}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf(['{', '  "b": {', '    "x": 1', '  },', '  "c": {', '    "x": 2', '  }', '}']),
    );
  });

  it('keeps strings containing commas, braces and conflict-looking text', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "b": "x, } <<<<<<< ours =======",'],
      theirs: ['  "c": "{[( )]} >>>>>>> theirs",'],
      after: ['  "z": "}"', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf([
        '{',
        '  "a": 1,',
        '  "b": "x, } <<<<<<< ours =======",',
        '  "c": "{[( )]} >>>>>>> theirs",',
        '  "z": "}"',
        '}',
      ]),
    );
  });

  it('keeps one copy of an identical insertion', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "b": 2,'],
      theirs: ['  "b": 2,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'identical' });
    expect(result.content).toBe(textOf(['{', '  "a": 1,', '  "b": 2,', '  "z": 9', '}']));
    expect(result.hasConflicts).toBe(false);
  });
});

describe('JSON append shapes', () => {
  it('keeps both keys appended at the end of an object', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {'],
      ours: ['    "test": "old",', '    "build": "x"'],
      base: ['    "test": "old"'],
      theirs: ['    "test": "old",', '    "lint": "y"'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'package.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf([
        '{',
        '  "scripts": {',
        '    "test": "old",',
        '    "build": "x",',
        '    "lint": "y"',
        '  }',
        '}',
      ]),
    );
  });

  it('keeps both items appended at the end of an array', () => {
    const content = diff3Text({
      before: ['{', '  "list": ['],
      ours: ['    "a",', '    "b"'],
      base: ['    "a"'],
      theirs: ['    "a",', '    "c"'],
      after: ['  ]', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf(['{', '  "list": [', '    "a",', '    "b",', '    "c"', '  ]', '}']),
    );
  });

  it('keeps both keys appended after a multi-line base', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {'],
      ours: ['    "keep": true,', '    "test": "old",', '    "build": "x"'],
      base: ['    "keep": true,', '    "test": "old"'],
      theirs: ['    "keep": true,', '    "test": "old",', '    "lint": "y"'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'package.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf([
        '{',
        '  "scripts": {',
        '    "keep": true,',
        '    "test": "old",',
        '    "build": "x",',
        '    "lint": "y"',
        '  }',
        '}',
      ]),
    );
  });

  it('keeps a multi-line nested object value appended on each side', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {'],
      ours: [
        '    "test": "old",',
        '    "build": {',
        '      "cmd": "x",',
        '      "watch": true',
        '    }',
      ],
      base: ['    "test": "old"'],
      theirs: ['    "test": "old",', '    "lint": {', '      "cmd": "y"', '    }'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'package.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf([
        '{',
        '  "scripts": {',
        '    "test": "old",',
        '    "build": {',
        '      "cmd": "x",',
        '      "watch": true',
        '    },',
        '    "lint": {',
        '      "cmd": "y"',
        '    }',
        '  }',
        '}',
      ]),
    );
  });

  it('keeps one copy of an identical append', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {'],
      ours: ['    "test": "old",', '    "build": "x"'],
      base: ['    "test": "old"'],
      theirs: ['    "test": "old",', '    "build": "x"'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'package.json' });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'identical' });
    expect(result.content).toBe(
      textOf(['{', '  "scripts": {', '    "test": "old",', '    "build": "x"', '  }', '}']),
    );
  });
});

describe('rotated JSON insertions', () => {
  it('keeps both nested objects in the single-closer rotated shape', () => {
    const content = diff3Text({
      before: ['{', '  "a": {', '    "x": 1'],
      ours: ['  },', '  "b": {', '    "y": 2'],
      theirs: ['  },', '  "c": {', '    "z": 3'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf([
        '{',
        '  "a": {',
        '    "x": 1',
        '  },',
        '  "b": {',
        '    "y": 2',
        '  },',
        '  "c": {',
        '    "z": 3',
        '  }',
        '}',
      ]),
    );
  });

  it('keeps both nested objects in the two-line closer rotated shape', () => {
    const content = diff3Text({
      before: ['{', '  "l1": {', '    "a1": {', '      "a2": {', '        "x": 1'],
      ours: ['      }', '    },', '    "b": {', '      "y": {', '        "z": 2'],
      theirs: ['      }', '    },', '    "c": {', '      "w": {', '        "v": 3'],
      after: ['      }', '    }', '  }', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toBe(
      textOf([
        '{',
        '  "l1": {',
        '    "a1": {',
        '      "a2": {',
        '        "x": 1',
        '      }',
        '    },',
        '    "b": {',
        '      "y": {',
        '        "z": 2',
        '      }',
        '    },',
        '    "c": {',
        '      "w": {',
        '        "v": 3',
        '      }',
        '    }',
        '  }',
        '}',
      ]),
    );
  });
});

describe('JSON insertion order', () => {
  const before = ['{', '  "a": 1,'];
  const after = ['  "z": 9', '}'];

  it('honours ours-first order', () => {
    const content = diff3Text({ before, ours: ['  "b": 2,'], theirs: ['  "c": 3,'], after });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.content).toBe(
      textOf(['{', '  "a": 1,', '  "b": 2,', '  "c": 3,', '  "z": 9', '}']),
    );
  });

  it('honours theirs-first order', () => {
    const content = diff3Text({ before, ours: ['  "b": 2,'], theirs: ['  "c": 3,'], after });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'theirs-first',
    });
    expect(result.content).toBe(
      textOf(['{', '  "a": 1,', '  "c": 3,', '  "b": 2,', '  "z": 9', '}']),
    );
  });

  it('auto order is symmetric when ours and theirs are swapped', () => {
    const alpha = ['  "alpha": 1,'];
    const beta = ['  "beta": 2,'];
    const first = combineDiff3Insertions(diff3Text({ before, ours: alpha, theirs: beta, after }), {
      filePath: 'data.json',
      order: 'auto',
    });
    const swapped = combineDiff3Insertions(
      diff3Text({ before, ours: beta, theirs: alpha, after }),
      { filePath: 'data.json', order: 'auto' },
    );
    expect(first.content).toBe(swapped.content);
    expect(first.content).toBe(
      textOf(['{', '  "a": 1,', '  "alpha": 1,', '  "beta": 2,', '  "z": 9', '}']),
    );
  });
});

describe('unsafe JSON sections stay unresolved', () => {
  it('refuses duplicate keys inserted by both sides, listing sorted names', () => {
    const content = diff3Text({
      before: ['{'],
      ours: ['  "b": 2,', '  "a": 1,'],
      theirs: ['  "a": 3,', '  "b": 4,'],
      after: ['}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.conflictingNames).toEqual(['a', 'b']);
  });

  it('refuses a duplicate key spelled with an escape, such as \\u0061 versus a', () => {
    const content = diff3Text({
      before: ['{', '  "z": 1,'],
      ours: ['  "\\u0061": 2,'],
      theirs: ['  "a": 3,'],
      after: ['}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('conflicting-names');
    expect(result.sections[0]?.conflictingNames).toEqual(['a']);
  });

  it('refuses a key that already exists outside the conflict', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "a": 2,'],
      theirs: ['  "b": 3,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('conflicting-names');
    expect(result.sections[0]?.conflictingNames).toEqual(['a']);
  });

  it('refuses a shared array item from both sides', () => {
    const content = diff3Text({
      before: ['{', '  "list": [', '    "a",'],
      ours: ['    "b",'],
      theirs: ['    "c",', '    "b",'],
      after: ['  ]', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: [],
    });
  });

  it('refuses array items that differ only in object key order', () => {
    const reordered = diff3Text({
      before: ['{', '  "list": ['],
      ours: ['    {"x": 1, "y": 2},'],
      theirs: ['    {"y": 2, "x": 1},'],
      after: ['  ]', '}'],
    });
    const reorderedResult = combineDiff3Insertions(reordered, { filePath: 'data.json' });
    expectRefused(reorderedResult, reordered);
    expect(reorderedResult.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: [],
    });

    const nested = diff3Text({
      before: ['{', '  "list": ['],
      ours: ['    {"x": {"a": 1, "b": 2}},'],
      theirs: ['    {"x": {"b": 2, "a": 1}},'],
      after: ['  ]', '}'],
    });
    const nestedResult = combineDiff3Insertions(nested, { filePath: 'data.json' });
    expectRefused(nestedResult, nested);
    expect(nestedResult.sections[0]).toMatchObject({
      resolved: false,
      reason: 'duplicate-declaration',
      conflictingNames: [],
    });
  });

  it('keeps array items whose element order differs', () => {
    const content = diff3Text({
      before: ['{', '  "list": ['],
      ours: ['    [1, 2],'],
      theirs: ['    [2, 1],'],
      after: ['    9', '  ]', '}'],
    });
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.content).toContain('[1, 2]');
    expect(result.content).toContain('[2, 1]');
  });

  it('refuses fragments of different kinds', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "b": 2,'],
      theirs: ['  "b",'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('unbalanced');
  });

  it('refuses a fragment that does not parse as an object or array fragment', () => {
    const content = diff3Text({
      before: ['{'],
      ours: ['  "b": {'],
      theirs: ['  "c": 3,'],
      after: ['}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('unbalanced');
  });

  it('refuses a JSONC comment inside a side', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  // a comment', '  "b": 2,'],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('unbalanced');
  });

  it('refuses a JSONC comment elsewhere in the file', () => {
    const content = diff3Text({
      before: ['{', '  // a comment', '  "a": 1,'],
      ours: ['  "b": 2,'],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('unbalanced');
  });

  it('refuses when JSON elsewhere in the file is invalid', () => {
    const content = diff3Text({
      before: ['{', '  "a": ,'],
      ours: ['  "b": 2,'],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('unbalanced');
  });

  it('refuses a modified base line as base-non-empty', () => {
    const content = diff3Text({
      before: ['{', '  "scripts": {'],
      ours: ['    "test": "modified",', '    "build": "x"'],
      base: ['    "test": "old"'],
      theirs: ['    "test": "old",', '    "lint": "y"'],
      after: ['  }', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'package.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('base-non-empty');
  });

  it('refuses a merge-style conflict without a base', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "b": 2,'],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
      hasBase: false,
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('missing-base');
  });

  it('refuses an incomplete conflict as malformed', () => {
    const content = textOf([
      '{',
      '<<<<<<< ours',
      '  "b": 2,',
      '||||||| base',
      '=======',
      '  "c": 3,',
    ]);
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('malformed-conflict');
  });

  it('refuses an empty side', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: [],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'data.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('empty-side');
  });

  it('refuses an unsupported file path', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "b": 2,'],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
    });
    const result = combineDiff3Insertions(content, { filePath: 'package-lock.json' });
    expectRefused(result, content);
    expect(result.sections[0]?.reason).toBe('unsupported-file-type');
  });
});

describe('multiple JSON sections', () => {
  it('resolves two sections in one file', () => {
    const content = twoSectionText('    "w": 2');
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sectionsResolved).toBe(2);
    expect(result.sectionsUnresolved).toBe(0);
    expect(result.hasConflicts).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.content).toBe(
      textOf([
        '{',
        '  "a": {',
        '    "keep": 0,',
        '    "b": 1,',
        '    "c": 2,',
        '    "d": 3',
        '  },',
        '  "z": {',
        '    "y": 1,',
        '    "w": 2',
        '  }',
        '}',
      ]),
    );
  });

  it('changes nothing when one of two sections is refused', () => {
    const content = twoSectionText('    "y": 2');
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.content).toBe(content);
    expect(result.changed).toBe(false);
    expect(result.hasConflicts).toBe(true);
    expect(result.sectionsResolved).toBe(0);
    expect(result.sectionsUnresolved).toBe(2);
    expect(result.sections[0]).toMatchObject({ resolved: false, reason: 'unbalanced' });
    expect(result.sections[1]?.reason).toBe('conflicting-names');
    expect(result.sections[1]?.conflictingNames).toEqual(['y']);
  });
});

describe('JSON formatting edge cases', () => {
  it('preserves CRLF line endings and puts an ensured comma before the CR', () => {
    const inputLines = [
      '{',
      '  "scripts": {',
      '<<<<<<< ours',
      '    "test": "old",',
      '    "build": "x"',
      '||||||| base',
      '    "test": "old"',
      '=======',
      '    "test": "old",',
      '    "lint": "y"',
      '>>>>>>> theirs',
      '  }',
      '}',
    ];
    const content = `${inputLines.join('\r\n')}\r\n`;
    const result = combineDiff3Insertions(content, {
      filePath: 'package.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    const expectedLines = [
      '{',
      '  "scripts": {',
      '    "test": "old",',
      '    "build": "x",',
      '    "lint": "y"',
      '  }',
      '}',
    ];
    expect(result.content).toBe(`${expectedLines.join('\r\n')}\r\n`);
  });

  it('preserves a missing trailing newline', () => {
    const content = diff3Text({
      before: ['{', '  "a": 1,'],
      ours: ['  "b": 2,'],
      theirs: ['  "c": 3,'],
      after: ['  "z": 9', '}'],
    }).slice(0, -1);
    const result = combineDiff3Insertions(content, {
      filePath: 'data.json',
      order: 'ours-first',
    });
    expect(result.sections[0]?.resolved).toBe(true);
    expect(result.content).toBe(
      ['{', '  "a": 1,', '  "b": 2,', '  "c": 3,', '  "z": 9', '}'].join('\n'),
    );
    expect(result.content.endsWith('\n')).toBe(false);
  });

  it('returns conflict-free content unchanged, whatever it holds', () => {
    const valid = combineDiff3Insertions('{\n  "a": 1\n}\n', { filePath: 'data.json' });
    expect(valid).toEqual({
      content: '{\n  "a": 1\n}\n',
      changed: false,
      hasConflicts: false,
      sections: [],
      sectionsResolved: 0,
      sectionsUnresolved: 0,
    });

    const invalid = combineDiff3Insertions('not json\n', { filePath: 'data.json' });
    expect(invalid.content).toBe('not json\n');
    expect(invalid.changed).toBe(false);
    expect(invalid.hasConflicts).toBe(false);
    expect(invalid.sections).toEqual([]);
  });
});

function gitDiff3(base: string, ours: string, theirs: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'merge-insertions-json-'));
  try {
    const basePath = join(dir, 'base.json');
    const oursPath = join(dir, 'ours.json');
    const theirsPath = join(dir, 'theirs.json');
    writeFileSync(basePath, base);
    writeFileSync(oursPath, ours);
    writeFileSync(theirsPath, theirs);
    const result = spawnSync(
      'git',
      ['merge-file', '-p', '--diff3', oursPath, basePath, theirsPath],
      {
        encoding: 'utf8',
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

describe('real git merge-file output', () => {
  it('combines a scripts append produced by git merge-file', () => {
    const base = {
      name: 'x',
      scripts: {
        test: 'old',
      },
    };
    const ours = {
      name: 'x',
      scripts: {
        test: 'old',
        build: 'x',
      },
    };
    const theirs = {
      name: 'x',
      scripts: {
        test: 'old',
        lint: 'y',
      },
    };
    const content = gitDiff3(jsonText(base), jsonText(ours), jsonText(theirs));
    const result = combineDiff3Insertions(content, {
      filePath: 'package.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.hasConflicts).toBe(false);
    expect(JSON.parse(result.content)).toEqual({
      name: 'x',
      scripts: {
        test: 'old',
        build: 'x',
        lint: 'y',
      },
    });
  });

  it('combines a nested exports append produced by git merge-file', () => {
    const base = {
      name: 'x',
      exports: {
        '.': {
          import: './index.js',
        },
      },
    };
    const ours = {
      name: 'x',
      exports: {
        '.': {
          import: './index.js',
        },
        './b': {
          import: './b.js',
        },
      },
    };
    const theirs = {
      name: 'x',
      exports: {
        '.': {
          import: './index.js',
        },
        './c': {
          import: './c.js',
        },
      },
    };
    const content = gitDiff3(jsonText(base), jsonText(ours), jsonText(theirs));
    const result = combineDiff3Insertions(content, {
      filePath: 'package.json',
      order: 'ours-first',
    });
    expect(result.sections[0]).toMatchObject({ resolved: true, reason: 'independent-insertions' });
    expect(result.hasConflicts).toBe(false);
    expect(JSON.parse(result.content)).toEqual({
      name: 'x',
      exports: {
        '.': {
          import: './index.js',
        },
        './b': {
          import: './b.js',
        },
        './c': {
          import: './c.js',
        },
      },
    });
  });
});
