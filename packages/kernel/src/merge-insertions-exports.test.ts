// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fixtures are source text containing templates.
import { describe, expect, it } from 'vitest';
import {
  extractExportedVariableNames,
  isRegexStart,
  skipRegex,
} from './merge-insertions-exports.js';

function names(text: string): string[] {
  const result = extractExportedVariableNames(text);
  expect(result.ambiguous).toBe(false);
  return [...result.names];
}

describe('extractExportedVariableNames', () => {
  it.each<[string, string, string[]]>([
    ['every declarator', 'export const a = 1, b = f(1, 2), c = [3, 4];', ['a', 'b', 'c']],
    ['uninitialized bindings', 'export let a, b: string, c!: number;', ['a', 'b', 'c']],
    ['a trailing binding at end of input', 'export var a, b', ['a', 'b']],
    ['ambient declarations', 'export declare const a: string, b: number;', ['a', 'b']],
    [
      'declarators on later lines',
      'export const a = 1,\n  b\n  = 2,\n  c\n  : T = 3;',
      ['a', 'b', 'c'],
    ],
    ['a let followed by a newline', 'export let a,\n  b\n', ['a', 'b']],
    ['several statements', 'x(); export const a = 1\nexport let b = 2', ['a', 'b']],
    ['a statement after a block', 'function f() {} export const a = 1;', ['a']],
    [
      'object patterns',
      'export const { a, b: c, "d": e, [k()]: f, 1.5: g, ...h } = o;',
      ['a', 'c', 'e', 'f', 'g', 'h'],
    ],
    [
      'pattern defaults',
      "export const { a = { x: 1 }, b = [1, '}'] } = o, [c = f(1, 2), , ...d] = p;",
      ['a', 'b', 'c', 'd'],
    ],
    ['nested patterns', 'export const { a: { b }, c: [d] } = o;', ['b', 'd']],
    ['a pattern after a comma', 'export const a = 1, { b } = o, [c] = p;', ['a', 'b', 'c']],
    ['no locals', 'const a = 1; export { a }; export function f() {}', []],
    ['no const enums', 'export const enum E { A } export const b = 1;', ['b']],
    [
      'no text inside literals',
      "s = 'export const a = 1'; t = `\\` ${ { x: `export const b` } }`; r = /export const c/g;",
      [],
    ],
    ['no member called export', 'a.export; x = export const', []],
  ])('finds %s', (_label, text, expected) => {
    expect(names(text)).toEqual(expected);
  });

  it('does not mistake comma expressions and arrow bodies for declarators', () => {
    expect(names('export const a = (b, c), d;')).toEqual(['a']);
    expect(names('export let a = 1, b == 2;')).toEqual(['a']);
    expect(names('export let a = 1, b => 2;')).toEqual(['a']);
    expect(names('export let a = 1, { b }.c;')).toEqual(['a']);
    expect(names('export let a = 1, 2, b = 3;')).toEqual(['a', 'b']);
    expect(names('export let a = 1, { 1x };')).toEqual(['a']);
  });

  it('ends a declaration at a new statement or an enclosing close', () => {
    expect(names('export let a = 1\nconst b = 2, c = 3')).toEqual(['a']);
    expect(names('export let a = 1 }, b = 2')).toEqual(['a']);
    expect(names('export let a =\n  let_, b = 2')).toEqual(['a', 'b']);
  });

  it.each([
    'export const',
    'export const 1',
    'export const \\u0061 = 1',
    'export const café = 1',
    'export const { a',
    'export const { a b } = o',
    'export const { "a" } = o',
    'export const { [k } = o',
    'export const { [k] } = o',
    'export const { [k',
    'export const { 1 } = o',
    'export const { é } = o',
    'export const { aé } = o',
    'export const { ...1 } = o',
    'export const { a = 1',
    'export const [a',
    'export const [a b] = o',
    'export const [1] = o',
    'export const [a = 1',
    'export const a = 1, é = 2',
    'export const a = 1, bé = 2',
    'export const a = 1, { bé } = o',
  ])('reports %j as ambiguous', (text) => {
    expect(extractExportedVariableNames(text).ambiguous).toBe(true);
  });
});

describe('isRegexStart', () => {
  const at = (text: string) => isRegexStart(text, text.lastIndexOf('@'));
  const startsAfter = (prefix: string) => at(`${prefix}@`);

  it.each([
    '',
    '  ',
    'x = ',
    '(',
    'a, ',
    '!',
    '= !',
    '...',
    'a + ',
    'a - ',
    '= ++',
    'return ',
    'x; typeof ',
    '...await ',
    'a / ',
  ])('starts a regex after %j', (prefix) => {
    expect(startsAfter(prefix)).toBe(true);
  });

  it.each([
    'a',
    '1 ',
    ')',
    ']',
    'a!',
    ')!',
    'é!',
    'a.',
    'a++',
    'a!--',
    'a.return ',
    'myreturn ',
    '\\return ',
    'éreturn ',
    '/',
    '= /re/ ',
    '= /[/]/ ',
    String.raw`= /\// `,
  ])('divides after %j', (prefix) => {
    expect(startsAfter(prefix)).toBe(false);
  });

  it('treats a closing tag slash as markup, not a regex', () => {
    expect(isRegexStart('</div>', 1)).toBe(false);
    expect(isRegexStart('</>', 1)).toBe(false);
    expect(isRegexStart('a </re/', 3)).toBe(true);
  });
});

describe('skipRegex', () => {
  it('skips classes, escapes, and flags', () => {
    for (const regex of ['/a/', '/a/gi', '/[/]/u', String.raw`/\//`, String.raw`/[\]/]/`]) {
      expect(skipRegex(`${regex} rest`, 0)).toBe(regex.length);
    }
  });

  it('steps over only the slash when the literal never closes', () => {
    expect(skipRegex('/a\n/', 0)).toBe(1);
    expect(skipRegex('/a', 0)).toBe(1);
  });
});
