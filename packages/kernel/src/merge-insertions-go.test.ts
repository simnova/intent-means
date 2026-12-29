import { describe, expect, it } from 'vitest';
import {
  analyzeGoSide,
  goConflictingNames,
  goHasCaseOrderHazard,
  goHasDuplicateFragmentStatement,
  isGoMergeInsertionsPath,
} from './merge-insertions-go.js';

function keys(...lines: string[]): string[] {
  return [...analyzeGoSide(lines).collisions.keys()].sort((a, b) => a.localeCompare(b));
}

function conflicts(ours: string[], theirs: string[]): string[] {
  return goConflictingNames(analyzeGoSide(ours), analyzeGoSide(theirs));
}

describe('analyzeGoSide declarations', () => {
  it('registers imports by path and effective alias', () => {
    expect(
      keys(
        'import "example.test/yaml.v3"',
        'import alias "example.test/b"',
        'import . "example.test/dot"',
        'import (',
        '  "example.test/go-thing"',
        '  _ "example.test/blank"; c "example.test/c"',
        ')',
      ),
    ).toEqual([
      'import-alias:alias',
      'import-alias:c',
      'import-alias:yaml',
      'import-path:example.test/b',
      'import-path:example.test/blank',
      'import-path:example.test/c',
      'import-path:example.test/dot',
      'import-path:example.test/go-thing',
      'import-path:example.test/yaml.v3',
    ]);
  });

  it('registers bare import specs from inside a group', () => {
    expect(conflicts(['  "example.test/a"'], ['  other "example.test/a"'])).toEqual([
      'example.test/a',
    ]);
    expect(keys('. "example.test/a"')).toEqual(['import-path:example.test/a']);
  });

  it('registers functions, methods, types, and grouped specs', () => {
    expect(
      keys(
        'func Free() { inner := 1 }',
        'func (r *Recv) Method() {}',
        'type Single struct { Hidden int }',
        'type (',
        '  GroupA struct {',
        '    Field int',
        '  }',
        '  GroupB int',
        ')',
        'const (',
        '  C1, C2 = iota, f(1,',
        '    2)',
        '  C3 = 3; C4 = 4',
        ')',
        'var V1, V2 = 1, 2',
        'var _ = 3',
      ).filter((key) => key.startsWith('decl:')),
    ).toEqual([
      'decl:C1',
      'decl:C2',
      'decl:C3',
      'decl:C4',
      'decl:Free',
      'decl:GroupA',
      'decl:GroupB',
      'decl:Method',
      'decl:Single',
      'decl:V1',
      'decl:V2',
    ]);
  });

  it('registers fragment-level fields, embeds, signatures, and assignments', () => {
    const cases: [string, string][] = [
      ['Name string', 'Name'],
      ['A, B int', 'B'],
      ['Ptr *int', 'Ptr'],
      ['Slice []byte', 'Slice'],
      ['Embedded', 'Embedded'],
      ['*Pointer', 'Pointer'],
      ['pkg.Type', 'Type'],
      ['*pkg.PtrType', 'PtrType'],
      ['Close() error', 'Close'],
      ['Read(p []byte) (int, error)', 'Read'],
      ['Flush()', 'Flush'],
      ['short := 1', 'short'],
      ['a, assigned = 1, 2', 'assigned'],
    ];
    for (const [line, name] of cases) {
      expect(keys(line)).toContain(`decl:${name}`);
    }
    expect(keys('a == b')).toEqual([]);
  });
});

describe('analyzeGoSide keys and cases', () => {
  it('registers literal keys of every token kind and compound keys', () => {
    expect(keys('"s": 1,', '`raw`: 2,', "'r': 3,", '4: 4,', 'Ident: 5,', '.5: 6,')).toEqual([
      'key:identifier:Ident',
      'key:number:.5',
      'key:number:4',
      'key:rune:r',
      'key:string:raw',
      'key:string:s',
    ]);
    expect(conflicts(['[2]int{1, 2}: "a",'], ['[2]int{1, 2}: "b",'])).toEqual(['[2]int{1,2}']);
    expect(conflicts(['{X: 1}: "a",'], ['{X: 1}: "b",'])).toEqual(['{X:1}']);
    expect(conflicts(['pkg.Key: "a",'], ['pkg.Key: "b",'])).toEqual(['pkg.Key']);
  });

  it('collects keys inside a literal but not inside a function body', () => {
    expect(keys('var m = map[string]int{"a": 1, "b": 2}')).toEqual(
      expect.arrayContaining(['key:string:a', 'key:string:b']),
    );
    expect(keys('func f() { label: x() }')).toEqual(['decl:f']);
    expect(keys('return T{A: 1}')).toContain('key:identifier:A');
    expect(keys('if x { A: 1 }')).not.toContain('key:identifier:A');
  });

  it('splits case lists and distinguishes compound expressions', () => {
    expect(conflicts(['case 1, 2:', '  x()'], ['case 2:', '  y()'])).toEqual(['2']);
    expect(conflicts(['case f(1, 2):'], ['case f(1, 2):'])).toEqual(['f(1,2)']);
    expect(conflicts(['case v := <-ch:'], ['case v := <-ch:'])).toEqual(['v:=<-ch']);
    expect(conflicts(['default:'], ['default:'])).toEqual(['default']);
    expect(conflicts(['switch x { case "a": }'], ['select { case "a": }'])).toEqual(['a']);
  });

  it('does not treat labels after a case clause as keys', () => {
    expect(keys('case 1:', '  name: x()')).toEqual(['case:number:1']);
  });

  it.each([
    'x := "open',
    'x := `open',
    "x := 'o",
    '/* open',
    'f(',
    ')',
    '(]',
    'case f(1',
    'import (',
    'const (',
    'type (',
    'func (',
  ])('marks %j unbalanced', (line) => {
    expect(analyzeGoSide([line]).balanced).toBe(false);
  });

  it.each([
    'import x',
    'func',
    'type',
    'const',
    'case :',
    'case }',
    'default := 1',
    'x++',
    'x := 1 + +2 /* c\n */ // d',
    '"a\\"b"',
  ])('never throws on the fragment %j', (line) => {
    expect(() => analyzeGoSide([line])).not.toThrow();
  });
});

describe('Go fragment ordering hazards', () => {
  const hazard = (ours: string[], theirs: string[]) =>
    goHasCaseOrderHazard(analyzeGoSide(ours), analyzeGoSide(theirs));

  it('flags loose statements against a case and fallthrough into one', () => {
    expect(hazard(['case 1:', '  a()'], ['b()'])).toBe(true);
    expect(hazard(['b()'], ['; default:', '  a()'])).toBe(true);
    expect(hazard(['case 1:', '  fallthrough;'], ['case 2:'])).toBe(true);
    expect(hazard(['case 1:'], ['case 2:', '  fallthrough'])).toBe(true);
    expect(hazard(['case 1:', '  a()'], ['case 2:', '  b()'])).toBe(false);
    expect(hazard(['a()'], ['b()'])).toBe(false);
  });
});

describe('Go duplicate fragment statements', () => {
  const duplicate = (ours: string[], theirs: string[]) =>
    goHasDuplicateFragmentStatement(analyzeGoSide(ours), analyzeGoSide(theirs));

  it.each([
    'register("a")',
    'count++',
    'log.Print(`raw`) // note',
    String.raw`say("\"quoted\"")`,
    'run() /* note */',
  ])('detects a repeated top-level statement %j', (line) => {
    expect(duplicate([line], ['other()', line])).toBe(true);
  });

  it('ignores lines that are not complete top-level statements', () => {
    const shared: string[][] = [
      ['case 1:', '  register("a")'],
      ['x := []int{', '  1,', '}'],
      ['x = 1 +', '  2'].slice(0, 1),
      ['/* open', 'register("a")', '*/'],
      ['s := `', 'register("a")', '`'].slice(1, 1),
      ['// comment'],
      ['}'],
      [''],
    ];
    for (const lines of shared) {
      expect(duplicate(lines, lines)).toBe(false);
    }
  });

  it('is false when a side carries no statement data', () => {
    const bare = { balanced: true, collisions: new Map<string, string>() };
    expect(goHasDuplicateFragmentStatement(bare, analyzeGoSide(['a()']))).toBe(false);
  });
});

describe('isGoMergeInsertionsPath', () => {
  it('accepts only .go files', () => {
    expect(['a.go', 'dir\\A.GO', '.go', 'go', 'a.go.txt'].map(isGoMergeInsertionsPath)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});
