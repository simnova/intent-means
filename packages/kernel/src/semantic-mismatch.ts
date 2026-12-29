/**
 * Generic, project-agnostic pre-integration semantic mismatch detection.
 *
 * Two parallel lanes can touch disjoint files and merge with no textual
 * conflict while disagreeing on the *vocabulary* they share: a runtime
 * adapter defining a channel list (plus an alias map) in one package and a
 * content mapper defining its own target list in another package. This
 * module extracts string vocabularies from source files in several
 * languages and compares them, either heuristically across lanes
 * (`detectCrossLaneVocabularyDrift`) or against declared contracts
 * (`evaluateSemanticContracts`).
 *
 * Zero-dependency pure TypeScript: `scripts/integrate-parallel.mjs` loads
 * this file directly through Node type stripping, so it must stay free of
 * runtime imports. All parsing is hand-written scanning (no backtracking
 * regexes) so hostile or large inputs cannot trigger ReDoS.
 */

export interface ExtractedVocabulary {
  file: string;
  symbol: string;
  kind: 'list' | 'alias_map' | 'const_group' | 'json_tags';
  values: string[];
  aliasKeys?: string[];
}

export type SemanticMismatchMode =
  'exact' | 'subset_of_left' | 'subset_of_right' | 'mapped_coverage';

export interface SemanticContract {
  id: string;
  label?: string;
  mode: SemanticMismatchMode;
  left_file: string;
  left_symbol: string;
  left_alias_symbol?: string;
  right_file: string;
  right_symbol: string;
  rationale?: string;
}

export interface SemanticMismatchWarning {
  kind: 'cross_lane_drift' | 'declared_contract';
  contractId?: string;
  severity: 'warning' | 'error';
  left: {
    lane?: string;
    file: string;
    symbol: string;
    aliasSymbol?: string;
    count: number;
  };
  right: { lane?: string; file: string; symbol: string; count: number };
  matched: string[];
  missingInLeft: string[];
  missingInRight: string[];
  coverageRatio: number;
  summary: string;
}

export interface LaneFileSnapshot {
  lane: string;
  files: { path: string; content: string }[];
}

/** Hard cap on cross-lane drift warnings returned by one detection run. */
export const MAX_DRIFT_WARNINGS = 100;

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function sortedStrings(values: Iterable<string>): string[] {
  return [...values].sort(compareStrings);
}

function intersectionOf(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  const result: string[] = [];
  for (const value of a) {
    if (b.has(value)) {
      result.push(value);
    }
  }
  return result;
}

function differenceOf(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  const result: string[] = [];
  for (const value of a) {
    if (!b.has(value)) {
      result.push(value);
    }
  }
  return result;
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function isIdentifierStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$';
}

function isIdentifierPart(ch: string): boolean {
  return isIdentifierStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isQuote(ch: string): boolean {
  return ch === "'" || ch === '"' || ch === '`';
}

/** Skips a `//` or `#` line comment starting at `index`; returns the index of the newline (or end). */
function skipLineCommentEnd(text: string, index: number): number {
  let i = index;
  while (i < text.length && text[i] !== '\n') {
    i += 1;
  }
  return i;
}

/** Skips a block comment starting at `index` (the `/`); returns the index after the comment. */
function skipBlockCommentEnd(text: string, index: number): number {
  let i = index + 2;
  while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
    i += 1;
  }
  return Math.min(i + 2, text.length);
}

function skipWhitespaceAndComments(text: string, index: number): number {
  let i = index;
  for (;;) {
    while (i < text.length && isWhitespace(text[i] ?? '')) {
      i += 1;
    }
    if (text[i] === '/' && text[i + 1] === '/') {
      i = skipLineCommentEnd(text, i);
      continue;
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      i = skipBlockCommentEnd(text, i);
      continue;
    }
    return i;
  }
}

interface IdentifierRead {
  name: string;
  end: number;
}

function readIdentifier(text: string, index: number): IdentifierRead | null {
  const first = text[index] ?? '';
  if (!isIdentifierStart(first)) {
    return null;
  }
  let i = index + 1;
  while (i < text.length && isIdentifierPart(text[i] ?? '')) {
    i += 1;
  }
  return { name: text.slice(index, i), end: i };
}

function decodeEscapeChar(ch: string): string {
  switch (ch) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'r':
      return '\r';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 'v':
      return '\v';
    case '0':
      return '\0';
    default:
      return ch;
  }
}

interface StringRead {
  value: string;
  end: number;
  interpolated: boolean;
}

/**
 * Parses a ', ", or ` literal starting at `index`. Template interpolations
 * are skipped (marked) so their contents never leak in as literal values.
 * An unterminated literal runs to the end of input.
 */
function parseSimpleString(text: string, index: number): StringRead {
  const quote = text[index] ?? '';
  let i = index + 1;
  let value = '';
  let interpolated = false;
  let exprDepth = 0;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (exprDepth > 0) {
      if (ch === '{') {
        exprDepth += 1;
      } else if (ch === '}') {
        exprDepth -= 1;
      }
      i += 1;
      continue;
    }
    if (quote === '`' && ch === '$' && text[i + 1] === '{') {
      interpolated = true;
      exprDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1] ?? '';
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        value += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16));
        i += 6;
      } else if (next !== '') {
        value += decodeEscapeChar(next);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === quote) {
      return { value, end: i + 1, interpolated };
    }
    if (quote !== '`' && ch === '\n') {
      return { value, end: i, interpolated };
    }
    value += ch;
    i += 1;
  }
  return { value, end: i, interpolated };
}

const REGEX_ALLOWED_AFTER_KEYWORDS = new Set([
  'return',
  'typeof',
  'case',
  'delete',
  'void',
  'in',
  'of',
  'instanceof',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

/**
 * Heuristic for whether a `/` at `index` can start a regex literal, based on
 * the previous significant token: regexes cannot follow a value (identifier,
 * number, string, `)`, `]`, `}`), but can follow operators and keywords such
 * as `return`. This distinguishes division (`a / b`) from a regex literal
 * (`= /re/g`) without a full parser, in linear time.
 */
function regexCanStartAt(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && isWhitespace(text[i] ?? '')) {
    i -= 1;
  }
  if (i < 0) {
    return true;
  }
  const prev = text[i] ?? '';
  if (isIdentifierPart(prev)) {
    let start = i;
    while (start > 0 && isIdentifierPart(text[start - 1] ?? '')) {
      start -= 1;
    }
    return REGEX_ALLOWED_AFTER_KEYWORDS.has(text.slice(start, i + 1));
  }
  if (prev === ')' || prev === ']' || prev === '}' || isQuote(prev)) {
    return false;
  }
  if ((prev === '+' || prev === '-') && text[i - 1] === prev) {
    return false;
  }
  return true;
}

/**
 * Returns the index just after the regex literal starting at `index`
 * (including flags), or null when no regex literal starts there. A newline
 * or end of input before the closing `/` means this was division, not a
 * regex, so null lets callers treat the `/` as an ordinary character.
 */
function readRegexLiteralEnd(text: string, index: number): number | null {
  if (text[index] !== '/' || !regexCanStartAt(text, index)) {
    return null;
  }
  let i = index + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '\n') {
      return null;
    }
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      inClass = true;
    } else if (ch === ']') {
      inClass = false;
    } else if (ch === '/' && !inClass) {
      i += 1;
      while (i < text.length && isIdentifierPart(text[i] ?? '')) {
        i += 1;
      }
      return i;
    }
    i += 1;
  }
  return null;
}

/** Skips from an opening bracket at `index` to just after its matching close. */
function skipBalanced(text: string, index: number, open: string, close: string): number {
  let depth = 0;
  let i = index;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '/' && text[i + 1] === '/') {
      i = skipLineCommentEnd(text, i);
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i = skipBlockCommentEnd(text, i);
      continue;
    }
    const regexEnd = readRegexLiteralEnd(text, i);
    if (regexEnd !== null) {
      i = regexEnd;
      continue;
    }
    if (isQuote(ch)) {
      i = parseSimpleString(text, i).end;
      continue;
    }
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return i;
}

function fileExtension(filePath: string): string {
  const slash = filePath.lastIndexOf('/');
  const dot = filePath.lastIndexOf('.');
  if (dot < 0 || dot < slash || dot === filePath.length - 1) {
    return '';
  }
  return filePath.slice(dot + 1).toLowerCase();
}

// ---------------------------------------------------------------------------
// TypeScript / JavaScript extraction
// ---------------------------------------------------------------------------

interface ArrayRead {
  values: string[];
  end: number;
}

/** Collects the direct string-literal elements of the array starting at `index` (`[`). */
function parseArrayStrings(text: string, index: number): ArrayRead {
  const values: string[] = [];
  let bracketDepth = 1;
  let parenDepth = 0;
  let braceDepth = 0;
  let i = index + 1;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '/' && text[i + 1] === '/') {
      i = skipLineCommentEnd(text, i);
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i = skipBlockCommentEnd(text, i);
      continue;
    }
    const regexEnd = readRegexLiteralEnd(text, i);
    if (regexEnd !== null) {
      i = regexEnd;
      continue;
    }
    if (isQuote(ch)) {
      const parsed = parseSimpleString(text, i);
      if (bracketDepth === 1 && parenDepth === 0 && braceDepth === 0 && !parsed.interpolated) {
        values.push(parsed.value);
      }
      i = parsed.end;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        return { values, end: i + 1 };
      }
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    }
    i += 1;
  }
  return { values, end: i };
}

/**
 * Skips an initializer expression starting at `index`, stopping before a
 * top-level `,`, `;`, or an unmatched closing bracket.
 */
function skipInitializer(text: string, index: number): number {
  let depth = 0;
  let i = index;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '/' && text[i + 1] === '/') {
      i = skipLineCommentEnd(text, i);
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i = skipBlockCommentEnd(text, i);
      continue;
    }
    const regexEnd = readRegexLiteralEnd(text, i);
    if (regexEnd !== null) {
      i = regexEnd;
      continue;
    }
    if (isQuote(ch)) {
      i = parseSimpleString(text, i).end;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) {
        return i;
      }
      depth -= 1;
    } else if (depth === 0 && (ch === ',' || ch === ';')) {
      return i;
    }
    i += 1;
  }
  return i;
}

/** Skips a `: Type` annotation, stopping before the assignment `=` (or `,`/`;`). */
function skipTypeAnnotation(text: string, index: number): number {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let i = index + 1;
  const atTop = (): boolean => angle === 0 && paren === 0 && bracket === 0 && brace === 0;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '/' && text[i + 1] === '/') {
      i = skipLineCommentEnd(text, i);
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i = skipBlockCommentEnd(text, i);
      continue;
    }
    const regexEnd = readRegexLiteralEnd(text, i);
    if (regexEnd !== null) {
      i = regexEnd;
      continue;
    }
    if (isQuote(ch)) {
      i = parseSimpleString(text, i).end;
      continue;
    }
    if (atTop()) {
      if (ch === '=' && text[i + 1] !== '>' && text[i + 1] !== '=') {
        return i;
      }
      if (ch === ',' || ch === ';') {
        return i;
      }
      if (ch === '>' && angle === 0) {
        return i;
      }
    }
    if (ch === '<') {
      angle += 1;
    } else if (ch === '>') {
      angle = Math.max(0, angle - 1);
    } else if (ch === '(') {
      paren += 1;
    } else if (ch === ')') {
      paren = Math.max(0, paren - 1);
    } else if (ch === '[') {
      bracket += 1;
    } else if (ch === ']') {
      bracket = Math.max(0, bracket - 1);
    } else if (ch === '{') {
      brace += 1;
    } else if (ch === '}') {
      if (brace === 0) {
        return i;
      }
      brace -= 1;
    }
    i += 1;
  }
  return i;
}

type ObjectEntryKind = 'string' | 'array' | 'other';

interface ObjectEntry {
  key: string;
  values: string[];
  valueKind: ObjectEntryKind;
}

interface ObjectRead {
  entries: ObjectEntry[];
  end: number;
}

function readObjectKey(text: string, index: number): { key: string; end: number } | null {
  const ch = text[index] ?? '';
  if (isQuote(ch)) {
    const parsed = parseSimpleString(text, index);
    return { key: parsed.value, end: parsed.end };
  }
  const id = readIdentifier(text, index);
  if (id) {
    return { key: id.name, end: id.end };
  }
  if (isDigit(ch)) {
    let i = index;
    while (i < text.length && (isDigit(text[i] ?? '') || text[i] === '.')) {
      i += 1;
    }
    return { key: text.slice(index, i), end: i };
  }
  return null;
}

interface ObjectFreezeRead {
  /** Index of the wrapped expression (just after the `(`). */
  innerIndex: number;
  /** Index of the outermost freeze call's opening `(`. */
  parenIndex: number;
}

/**
 * Matches an `Object.freeze(...)` wrapper starting at `index` (allowing
 * whitespace/comments between tokens and nested freezes), returning the
 * inner expression start. Returns null when there is no such wrapper.
 */
function readObjectFreezeCall(text: string, index: number): ObjectFreezeRead | null {
  let i = index;
  let firstParen = -1;
  for (;;) {
    const obj = readIdentifier(text, i);
    if (obj?.name !== 'Object') {
      break;
    }
    let j = skipWhitespaceAndComments(text, obj.end);
    if (text[j] !== '.') {
      break;
    }
    j = skipWhitespaceAndComments(text, j + 1);
    const fn = readIdentifier(text, j);
    if (fn?.name !== 'freeze') {
      break;
    }
    j = skipWhitespaceAndComments(text, fn.end);
    if (text[j] !== '(') {
      break;
    }
    if (firstParen < 0) {
      firstParen = j;
    }
    i = skipWhitespaceAndComments(text, j + 1);
  }
  return firstParen >= 0 ? { innerIndex: i, parenIndex: firstParen } : null;
}

/** Index just after the matching `)` of the freeze call at `parenIndex`. */
function objectFreezeEnd(text: string, parenIndex: number): number {
  return skipBalanced(text, parenIndex, '(', ')');
}

function parseObjectValue(
  text: string,
  index: number,
): { values: string[]; valueKind: ObjectEntryKind; end: number } {
  const freeze = readObjectFreezeCall(text, index);
  if (freeze) {
    const inner = parseObjectValue(text, freeze.innerIndex);
    return { ...inner, end: objectFreezeEnd(text, freeze.parenIndex) };
  }
  const ch = text[index] ?? '';
  if (isQuote(ch)) {
    const parsed = parseSimpleString(text, index);
    return {
      values: parsed.interpolated ? [] : [parsed.value],
      valueKind: parsed.interpolated ? 'other' : 'string',
      end: parsed.end,
    };
  }
  if (ch === '[') {
    const parsed = parseArrayStrings(text, index);
    return { values: parsed.values, valueKind: 'array', end: parsed.end };
  }
  if (ch === '{') {
    return { values: [], valueKind: 'other', end: skipBalanced(text, index, '{', '}') };
  }
  return { values: [], valueKind: 'other', end: skipInitializer(text, index) };
}

/** Parses the flat entries of the object literal starting at `index` (`{`). */
function parseObjectLiteral(text: string, index: number): ObjectRead {
  const entries: ObjectEntry[] = [];
  let i = index + 1;
  for (;;) {
    i = skipWhitespaceAndComments(text, i);
    while (text[i] === ',') {
      i = skipWhitespaceAndComments(text, i + 1);
    }
    if (i >= text.length) {
      return { entries, end: i };
    }
    if (text[i] === '}') {
      return { entries, end: i + 1 };
    }
    const keyRead = readObjectKey(text, i);
    if (!keyRead) {
      i += 1;
      continue;
    }
    i = skipWhitespaceAndComments(text, keyRead.end);
    if (text[i] !== ':') {
      // Shorthand property, method, or spread target: not a string entry.
      entries.push({ key: keyRead.key, values: [], valueKind: 'other' });
      i = skipInitializer(text, i);
      continue;
    }
    i = skipWhitespaceAndComments(text, i + 1);
    const value = parseObjectValue(text, i);
    entries.push({ key: keyRead.key, values: value.values, valueKind: value.valueKind });
    i = value.end;
  }
}

function isCodeLikeValue(value: string): boolean {
  if (value === '') {
    return false;
  }
  for (const ch of value) {
    const ok =
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '_' ||
      ch === '-' ||
      ch === '.';
    if (!ok) {
      return false;
    }
  }
  return true;
}

function vocabularyFromArray(
  file: string,
  symbol: string,
  values: readonly string[],
): ExtractedVocabulary | null {
  const unique = dedupe(values);
  if (unique.length === 0) {
    return null;
  }
  return { file, symbol, kind: 'list', values: unique };
}

function vocabularyFromObject(
  file: string,
  symbol: string,
  entries: readonly ObjectEntry[],
): ExtractedVocabulary | null {
  const valued = entries.filter(
    (entry) => entry.valueKind === 'string' || entry.valueKind === 'array',
  );
  const hasArrayValue = valued.some((entry) => entry.valueKind === 'array');
  if (valued.length === 0) {
    return null;
  }
  const aliasKeys = dedupe(valued.map((entry) => entry.key));
  const flatValues = dedupe(valued.flatMap((entry) => entry.values));
  if (hasArrayValue) {
    return { file, symbol, kind: 'alias_map', values: flatValues, aliasKeys };
  }
  const codeLikeCount = valued.filter((entry) => isCodeLikeValue(entry.values[0] ?? '')).length;
  const mostlyCodeLike = codeLikeCount * 2 >= valued.length;
  if (valued.length < 4 && !mostlyCodeLike) {
    return null;
  }
  if (mostlyCodeLike) {
    // Canonical key -> code-like alias value(s): an alias map.
    return { file, symbol, kind: 'alias_map', values: flatValues, aliasKeys };
  }
  // String-keyed label map (e.g. REASON_LABELS): the keys are the vocabulary.
  return { file, symbol, kind: 'list', values: aliasKeys, aliasKeys };
}

/** Parses one declarator list after `const`/`let`/`var`, recording vocabularies. */
function parseDeclarationList(
  text: string,
  index: number,
  file: string,
  out: ExtractedVocabulary[],
): number {
  let i = index;
  for (;;) {
    i = skipWhitespaceAndComments(text, i);
    const ch = text[i] ?? '';
    if (ch === '{' || ch === '[') {
      // Destructuring pattern: skip it and any initializer.
      i = skipBalanced(text, i, ch, ch === '{' ? '}' : ']');
      i = skipWhitespaceAndComments(text, i);
      if (text[i] === ':') {
        i = skipTypeAnnotation(text, i);
        i = skipWhitespaceAndComments(text, i);
      }
      if (text[i] === '=' && text[i + 1] !== '>' && text[i + 1] !== '=') {
        i = skipInitializer(text, i + 1);
      }
    } else {
      const id = readIdentifier(text, i);
      if (!id) {
        return i;
      }
      i = skipWhitespaceAndComments(text, id.end);
      if (text[i] === ':') {
        i = skipTypeAnnotation(text, i);
        i = skipWhitespaceAndComments(text, i);
      }
      if (text[i] === '=' && text[i + 1] !== '>' && text[i + 1] !== '=') {
        i = skipWhitespaceAndComments(text, i + 1);
        // Unwrap `Object.freeze(...)` so the wrapped object/array literal is
        // extracted exactly like a plain literal.
        const freeze = readObjectFreezeCall(text, i);
        const valueIndex = freeze ? freeze.innerIndex : i;
        const valueStart = text[valueIndex] ?? '';
        if (valueStart === '[') {
          const parsed = parseArrayStrings(text, valueIndex);
          const vocab = vocabularyFromArray(file, id.name, parsed.values);
          if (vocab) {
            out.push(vocab);
          }
          i = freeze ? objectFreezeEnd(text, freeze.parenIndex) : parsed.end;
        } else if (valueStart === '{') {
          const parsed = parseObjectLiteral(text, valueIndex);
          const vocab = vocabularyFromObject(file, id.name, parsed.entries);
          if (vocab) {
            out.push(vocab);
          }
          i = freeze ? objectFreezeEnd(text, freeze.parenIndex) : parsed.end;
        } else {
          i = skipInitializer(text, i);
        }
      }
    }
    i = skipWhitespaceAndComments(text, i);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    return i;
  }
}

function extractTsJsVocabularies(file: string, content: string): ExtractedVocabulary[] {
  const out: ExtractedVocabulary[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i] ?? '';
    if (ch === '/' && content[i + 1] === '/') {
      i = skipLineCommentEnd(content, i);
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      i = skipBlockCommentEnd(content, i);
      continue;
    }
    const regexEnd = readRegexLiteralEnd(content, i);
    if (regexEnd !== null) {
      i = regexEnd;
      continue;
    }
    if (isQuote(ch)) {
      i = parseSimpleString(content, i).end;
      continue;
    }
    if (isIdentifierStart(ch)) {
      const id = readIdentifier(content, i);
      if (!id) {
        i += 1;
        continue;
      }
      i = id.end;
      if (id.name === 'const' || id.name === 'let' || id.name === 'var') {
        i = parseDeclarationList(content, i, file, out);
      }
      continue;
    }
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Go extraction
// ---------------------------------------------------------------------------

interface GoStringRead {
  value: string;
  end: number;
}

/** Parses a Go interpreted ("...") or raw (`...`) string starting at `index`. */
function parseGoString(text: string, index: number): GoStringRead | null {
  const quote = text[index] ?? '';
  if (quote === '`') {
    const close = text.indexOf('`', index + 1);
    if (close < 0) {
      return { value: text.slice(index + 1), end: text.length };
    }
    return { value: text.slice(index + 1, close), end: close + 1 };
  }
  if (quote !== '"') {
    return null;
  }
  let i = index + 1;
  let value = '';
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '\\') {
      const next = text[i + 1] ?? '';
      if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
        value += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 4), 16));
        i += 4;
      } else if (next !== '') {
        value += decodeEscapeChar(next);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      return { value, end: i + 1 };
    }
    if (ch === '\n') {
      return { value, end: i };
    }
    value += ch;
    i += 1;
  }
  return { value, end: i };
}

function skipGoRune(text: string, index: number): number {
  let i = index + 1;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'") {
      return i + 1;
    }
    if (ch === '\n') {
      return i;
    }
    i += 1;
  }
  return i;
}

interface GoConstEntryScan {
  stringValues: Array<string | null>;
  hasEquals: boolean;
  end: number;
}

/**
 * Scans the remainder of one Go const entry (after its names) up to the end
 * of the line / a `;` / the block's closing paren at depth zero, capturing
 * the first string literal of each top-level `=`-separated expression. A
 * newline after a top-level `,` or `=` continues the expression list.
 */
function scanGoConstEntryRest(text: string, index: number): GoConstEntryScan {
  let i = index;
  let hasEquals = false;
  let stringValues: Array<string | null> = [];
  let depth = 0;
  let lastSignificant = '';
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (depth === 0 && ch === ';') {
      break;
    }
    if (depth === 0 && ch === '\n') {
      if (lastSignificant === ',' || lastSignificant === '=') {
        i += 1;
        continue;
      }
      break;
    }
    if (depth === 0 && ch === ')') {
      break;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i = skipLineCommentEnd(text, i);
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i = skipBlockCommentEnd(text, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      const parsed = parseGoString(text, i);
      if (parsed) {
        if (hasEquals && stringValues[stringValues.length - 1] === null) {
          stringValues[stringValues.length - 1] = parsed.value;
        }
        i = parsed.end;
        lastSignificant = '"';
        continue;
      }
    }
    if (ch === "'") {
      i = skipGoRune(text, i);
      // A rune literal is a complete value, not a continuation: record a
      // non-continuation token so a following newline terminates this
      // entry instead of swallowing the next const entry.
      lastSignificant = "'";
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (
      ch === '=' &&
      !hasEquals &&
      text[i + 1] !== '=' &&
      !'=<>!:'.includes(text[i - 1] ?? '')
    ) {
      hasEquals = true;
      stringValues = [null];
    } else if (ch === ',' && depth === 0 && hasEquals) {
      stringValues.push(null);
    }
    if (!isWhitespace(ch)) {
      lastSignificant = ch;
    }
    i += 1;
  }
  return { stringValues, hasEquals, end: i };
}

interface GoConstNamesRead {
  names: string[];
  end: number;
}

/**
 * Reads a comma-separated Go const name list starting at `index`. The list
 * ends at the first non-comma token (a type, `=`, or the end of the line);
 * a comma may be followed by a newline before the next name.
 */
function readGoConstNames(text: string, index: number): GoConstNamesRead {
  const names: string[] = [];
  let i = index;
  for (;;) {
    const id = readIdentifier(text, i);
    if (!id) {
      break;
    }
    names.push(id.name);
    i = id.end;
    let j = i;
    for (;;) {
      const ch = text[j] ?? '';
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        j += 1;
        continue;
      }
      if (ch === '/' && text[j + 1] === '*') {
        j = skipBlockCommentEnd(text, j);
        continue;
      }
      break;
    }
    if (text[j] !== ',') {
      i = j;
      break;
    }
    const after = skipWhitespaceAndComments(text, j + 1);
    if (!readIdentifier(text, after)) {
      i = j + 1;
      break;
    }
    i = after;
  }
  return { names, end: i };
}

function goConstStringPairs(
  names: readonly string[],
  values: readonly (string | null)[],
): { name: string; value: string }[] {
  if (names.length === values.length) {
    const pairs: { name: string; value: string }[] = [];
    for (let index = 0; index < names.length; index += 1) {
      const name = names[index] ?? '';
      const value = values[index] ?? null;
      if (value !== null) {
        pairs.push({ name, value });
      }
    }
    return pairs;
  }
  if (names.length === 1) {
    const value = values.find((candidate) => candidate !== null);
    const name = names[0] ?? '';
    return value === undefined || value === null || name === '' ? [] : [{ name, value }];
  }
  // A name/expression count mismatch (e.g. one multi-return call) has no
  // safe positional mapping to string literals.
  return [];
}

function commonPrefixOf(names: readonly string[]): string {
  if (names.length === 0) {
    return '';
  }
  let prefix = names[0] ?? '';
  for (let n = 1; n < names.length; n += 1) {
    const name = names[n] ?? '';
    let len = 0;
    while (len < prefix.length && len < name.length && prefix[len] === name[len]) {
      len += 1;
    }
    prefix = prefix.slice(0, len);
    if (prefix === '') {
      break;
    }
  }
  while (prefix.endsWith('_')) {
    prefix = prefix.slice(0, -1);
  }
  return prefix === '' ? (names[0] ?? '') : prefix;
}

function pushGoConstVocab(
  file: string,
  pairs: readonly { name: string; value: string }[],
  out: ExtractedVocabulary[],
): void {
  if (pairs.length === 0) {
    return;
  }
  const symbol = commonPrefixOf(pairs.map((pair) => pair.name));
  out.push({
    file,
    symbol,
    kind: 'const_group',
    values: dedupe(pairs.map((pair) => pair.value)),
  });
}

/** Consumes `const ( ... )` starting just after the opening paren. */
function parseGoConstBlock(
  text: string,
  index: number,
  file: string,
  out: ExtractedVocabulary[],
): number {
  const pairs: { name: string; value: string }[] = [];
  let previousStringValues: Array<string | null> | null = null;
  let i = index;
  for (;;) {
    i = skipWhitespaceAndComments(text, i);
    while (text[i] === ';') {
      i = skipWhitespaceAndComments(text, i + 1);
    }
    if (i >= text.length) {
      break;
    }
    if (text[i] === ')') {
      i += 1;
      break;
    }
    const namesRead = readGoConstNames(text, i);
    if (namesRead.names.length === 0) {
      i += 1;
      continue;
    }
    const scan = scanGoConstEntryRest(text, namesRead.end);
    if (scan.hasEquals) {
      pairs.push(...goConstStringPairs(namesRead.names, scan.stringValues));
      previousStringValues = scan.stringValues;
    } else if (
      previousStringValues !== null &&
      previousStringValues.length === namesRead.names.length
    ) {
      // Go repeats the previous expression list (and type) on bare lines.
      pairs.push(...goConstStringPairs(namesRead.names, previousStringValues));
    }
    i = scan.end;
  }
  pushGoConstVocab(file, pairs, out);
  return i;
}

function extractGoConstVocabularies(
  file: string,
  content: string,
  out: ExtractedVocabulary[],
): void {
  let i = 0;
  while (i < content.length) {
    const ch = content[i] ?? '';
    if (ch === '/' && content[i + 1] === '/') {
      i = skipLineCommentEnd(content, i);
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      i = skipBlockCommentEnd(content, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      const parsed = parseGoString(content, i);
      i = parsed ? parsed.end : i + 1;
      continue;
    }
    if (ch === "'") {
      i = skipGoRune(content, i);
      continue;
    }
    if (isIdentifierStart(ch)) {
      const id = readIdentifier(content, i);
      if (!id) {
        i += 1;
        continue;
      }
      i = id.end;
      if (id.name !== 'const') {
        continue;
      }
      const after = skipWhitespaceAndComments(content, i);
      if (content[after] === '(') {
        i = parseGoConstBlock(content, after + 1, file, out);
        continue;
      }
      const namesRead = readGoConstNames(content, after);
      if (namesRead.names.length > 0) {
        const scan = scanGoConstEntryRest(content, namesRead.end);
        if (scan.hasEquals) {
          pushGoConstVocab(file, goConstStringPairs(namesRead.names, scan.stringValues), out);
        }
        i = scan.end;
      }
      continue;
    }
    i += 1;
  }
}

function jsonTagField(tagContent: string): string | null {
  const marker = 'json:"';
  const start = tagContent.indexOf(marker);
  if (start < 0) {
    return null;
  }
  const valueStart = start + marker.length;
  const valueEnd = tagContent.indexOf('"', valueStart);
  if (valueEnd < 0) {
    return null;
  }
  const raw = tagContent.slice(valueStart, valueEnd);
  const field = raw.split(',')[0] ?? '';
  return field === '' || field === '-' ? null : field;
}

function extractJsonTagValues(blockText: string): string[] {
  const values: string[] = [];
  let i = 0;
  while (i < blockText.length) {
    const ch = blockText[i] ?? '';
    if (ch === '/' && blockText[i + 1] === '/') {
      i = skipLineCommentEnd(blockText, i);
      continue;
    }
    if (ch === '/' && blockText[i + 1] === '*') {
      i = skipBlockCommentEnd(blockText, i);
      continue;
    }
    if (ch === '"') {
      const parsed = parseGoString(blockText, i);
      i = parsed ? parsed.end : i + 1;
      continue;
    }
    if (ch === '`') {
      const close = blockText.indexOf('`', i + 1);
      if (close < 0) {
        break;
      }
      const field = jsonTagField(blockText.slice(i + 1, close));
      if (field !== null) {
        values.push(field);
      }
      i = close + 1;
      continue;
    }
    i += 1;
  }
  return values;
}

/**
 * Parses one named struct type starting at `index` (a type name), recording
 * its json tags. Returns the index scanning should continue from: just after
 * the struct body on success, or just after the name when the named type is
 * not a struct (so grouped declarations can move on to the next entry).
 */
function parseGoNamedStruct(
  file: string,
  content: string,
  index: number,
  out: ExtractedVocabulary[],
): number {
  const nameStart = skipWhitespaceAndComments(content, index);
  const nameId = readIdentifier(content, nameStart);
  if (!nameId) {
    return Math.min(index + 1, content.length);
  }
  let structStart = skipWhitespaceAndComments(content, nameId.end);
  if (content[structStart] === '[') {
    // Generic type parameters: `Name[T any] struct { ... }`.
    structStart = skipWhitespaceAndComments(content, skipBalanced(content, structStart, '[', ']'));
  }
  const structId = readIdentifier(content, structStart);
  if (structId?.name !== 'struct') {
    return nameId.end;
  }
  const braceStart = skipWhitespaceAndComments(content, structId.end);
  if (content[braceStart] !== '{') {
    return structId.end;
  }
  const blockEnd = skipBalanced(content, braceStart, '{', '}');
  const values = dedupe(extractJsonTagValues(content.slice(braceStart, blockEnd)));
  if (values.length > 0) {
    out.push({ file, symbol: nameId.name, kind: 'json_tags', values });
  }
  return blockEnd;
}

/** Consumes a grouped `type ( ... )` declaration starting just after `(`. */
function parseGoTypeGroup(
  file: string,
  content: string,
  index: number,
  out: ExtractedVocabulary[],
): number {
  let i = index;
  for (;;) {
    i = skipWhitespaceAndComments(content, i);
    while (content[i] === ';') {
      i = skipWhitespaceAndComments(content, i + 1);
    }
    if (i >= content.length) {
      return i;
    }
    if (content[i] === ')') {
      return i + 1;
    }
    const ch = content[i] ?? '';
    if (ch === '"' || ch === '`') {
      const parsed = parseGoString(content, i);
      i = parsed ? parsed.end : i + 1;
      continue;
    }
    if (ch === "'") {
      i = skipGoRune(content, i);
      continue;
    }
    if (isIdentifierStart(ch)) {
      const next = parseGoNamedStruct(file, content, i, out);
      i = next > i ? next : i + 1;
      continue;
    }
    i += 1;
  }
}

function extractGoStructVocabularies(
  file: string,
  content: string,
  out: ExtractedVocabulary[],
): void {
  let i = 0;
  while (i < content.length) {
    const ch = content[i] ?? '';
    if (ch === '/' && content[i + 1] === '/') {
      i = skipLineCommentEnd(content, i);
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      i = skipBlockCommentEnd(content, i);
      continue;
    }
    if (ch === '"' || ch === '`') {
      const parsed = parseGoString(content, i);
      i = parsed ? parsed.end : i + 1;
      continue;
    }
    if (ch === "'") {
      i = skipGoRune(content, i);
      continue;
    }
    if (isIdentifierStart(ch)) {
      const id = readIdentifier(content, i);
      if (!id) {
        i += 1;
        continue;
      }
      i = id.end;
      if (id.name !== 'type') {
        continue;
      }
      const afterType = skipWhitespaceAndComments(content, i);
      if (content[afterType] === '(') {
        // Grouped declaration: `type ( A struct { ... } B struct { ... } )`.
        i = parseGoTypeGroup(file, content, afterType + 1, out);
        continue;
      }
      i = parseGoNamedStruct(file, content, afterType, out);
      continue;
    }
    i += 1;
  }
}

function extractGoVocabularies(file: string, content: string): ExtractedVocabulary[] {
  const out: ExtractedVocabulary[] = [];
  extractGoConstVocabularies(file, content, out);
  extractGoStructVocabularies(file, content, out);
  return out;
}

// ---------------------------------------------------------------------------
// Python extraction
// ---------------------------------------------------------------------------

function isUpperCaseName(name: string): boolean {
  if (name === '') {
    return false;
  }
  for (const ch of name) {
    const ok = (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_';
    if (!ok) {
      return false;
    }
  }
  const first = name[0] ?? '';
  return first >= 'A' && first <= 'Z';
}

function parsePythonString(text: string, index: number): StringRead {
  const quote = text[index] ?? '';
  const triple = text.startsWith(quote.repeat(3), index);
  let i = index + (triple ? 3 : 1);
  let value = '';
  while (i < text.length) {
    if (text[i] === '\\' && text[i + 1] !== undefined) {
      value += decodeEscapeChar(text[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (triple) {
      if (text.startsWith(quote.repeat(3), i)) {
        return { value, end: i + 3, interpolated: false };
      }
    } else {
      if (text[i] === quote) {
        return { value, end: i + 1, interpolated: false };
      }
      if (text[i] === '\n') {
        return { value, end: i, interpolated: false };
      }
    }
    value += text[i] ?? '';
    i += 1;
  }
  return { value, end: i, interpolated: false };
}

interface PythonSequenceRead {
  values: string[];
  end: number;
}

function parsePythonStringSequence(text: string, index: number): PythonSequenceRead {
  const values: string[] = [];
  let depth = 1;
  let i = index + 1;
  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === '#') {
      i = skipLineCommentEnd(text, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      const parsed = parsePythonString(text, i);
      if (depth === 1) {
        values.push(parsed.value);
      }
      i = parsed.end;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { values, end: i + 1 };
      }
    }
    i += 1;
  }
  return { values, end: i };
}

function extractPythonVocabularies(file: string, content: string): ExtractedVocabulary[] {
  const out: ExtractedVocabulary[] = [];
  let i = 0;
  while (i < content.length) {
    const first = content[i] ?? '';
    // Skip comments and strings (including triple-quoted docstrings) so a
    // fake `UPPER = [...]` inside them is never extracted as a vocabulary.
    if (first === '#') {
      i = skipLineCommentEnd(content, i);
      continue;
    }
    if (first === "'" || first === '"') {
      i = parsePythonString(content, i).end;
      continue;
    }
    const atLineStart = i === 0 || content[i - 1] === '\n';
    if (atLineStart && first >= 'A' && first <= 'Z') {
      const id = readIdentifier(content, i);
      if (id && isUpperCaseName(id.name)) {
        let j = id.end;
        while (content[j] === ' ' || content[j] === '\t') {
          j += 1;
        }
        if (content[j] === ':') {
          // Annotated assignment: look for `=` on the same line.
          let k = j;
          while (k < content.length && content[k] !== '\n' && content[k] !== '=') {
            k += 1;
          }
          j = k;
        }
        if (content[j] === '=' && content[j + 1] !== '=') {
          j += 1;
          while (content[j] === ' ' || content[j] === '\t') {
            j += 1;
          }
          if (content[j] === '[' || content[j] === '(') {
            const parsed = parsePythonStringSequence(content, j);
            const vocab = vocabularyFromArray(file, id.name, parsed.values);
            if (vocab) {
              out.push(vocab);
            }
            i = parsed.end;
            continue;
          }
        }
      }
    }
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// JSON extraction
// ---------------------------------------------------------------------------

function stringItemsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const strings = value.filter((item): item is string => typeof item === 'string');
  return strings.length >= 4 ? dedupe(strings) : null;
}

function extractJsonVocabularies(file: string, content: string): ExtractedVocabulary[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  const out: ExtractedVocabulary[] = [];
  const rootValues = stringItemsOf(parsed);
  if (rootValues !== null) {
    out.push({ file, symbol: '', kind: 'list', values: rootValues });
    return out;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return out;
  }
  for (const [key, value] of Object.entries(parsed)) {
    const values = stringItemsOf(value);
    if (values !== null) {
      out.push({ file, symbol: key, kind: 'list', values });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public extraction entry point
// ---------------------------------------------------------------------------

export function extractVocabularies(filePath: string, content: string): ExtractedVocabulary[] {
  if (typeof content !== 'string' || content === '') {
    return [];
  }
  const ext = fileExtension(filePath);
  switch (ext) {
    case 'go':
      return extractGoVocabularies(filePath, content);
    case 'py':
    case 'pyi':
      return extractPythonVocabularies(filePath, content);
    case 'json':
      return extractJsonVocabularies(filePath, content);
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'mts':
    case 'cts':
      return extractTsJsVocabularies(filePath, content);
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Cross-lane drift detection
// ---------------------------------------------------------------------------

function isTestFilePath(filePath: string): boolean {
  const slash = filePath.lastIndexOf('/');
  const base = (slash >= 0 ? filePath.slice(slash + 1) : filePath).toLowerCase();
  if (base.includes('.test.') || base.includes('.spec.')) {
    return true;
  }
  if (base.endsWith('_test.go')) {
    return true;
  }
  if (base.endsWith('.py') && (base.startsWith('test_') || base.endsWith('_test.py'))) {
    return true;
  }
  return false;
}

interface DriftEntry {
  lane: string;
  file: string;
  symbol: string;
  rawValues: string[];
  effectiveValues: string[];
  aliasSymbol?: string;
  hasAlias: boolean;
}

function entryKey(entry: DriftEntry): string {
  return `${entry.lane}\n${entry.file}\n${entry.symbol}`;
}

/** Splits a symbol such as `FREE_ALLOWED_BONES` or `channelAliases` into lower-case tokens. */
function symbolTokens(symbol: string): string[] {
  const tokens: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current !== '') {
      tokens.push(current);
      current = '';
    }
  };
  for (let i = 0; i < symbol.length; i += 1) {
    const ch = symbol[i] ?? '';
    const isUpper = ch >= 'A' && ch <= 'Z';
    const isLower = ch >= 'a' && ch <= 'z';
    const isDigit = ch >= '0' && ch <= '9';
    if (!isUpper && !isLower && !isDigit) {
      flush();
      continue;
    }
    if (isUpper && current !== '') {
      const prev = symbol[i - 1] ?? '';
      const next = symbol[i + 1] ?? '';
      const prevIsLowerOrDigit = (prev >= 'a' && prev <= 'z') || (prev >= '0' && prev <= '9');
      const acronymBoundary = prev >= 'A' && prev <= 'Z' && next >= 'a' && next <= 'z';
      if (prevIsLowerOrDigit || acronymBoundary) {
        flush();
      }
    }
    current += ch.toLowerCase();
  }
  flush();
  return tokens;
}

const ALIAS_TOKENS = new Set([
  'alias',
  'aliases',
  'synonym',
  'synonyms',
  'shortcut',
  'shortcuts',
  'alternate',
  'alternates',
  'alternative',
  'alternatives',
  'aka',
]);

function hasAliasToken(symbol: string): boolean {
  return symbolTokens(symbol).some((token) => ALIAS_TOKENS.has(token));
}

/**
 * Tokens marking a vocabulary as an intentionally narrow view of a larger
 * catalog (an allowlist, denylist, filter, or default/idle map) rather than
 * a competing complete vocabulary.
 */
const NARROW_SUBSET_TOKENS = new Set([
  'allowed',
  'allowlist',
  'whitelist',
  'excluded',
  'exclude',
  'denied',
  'denylist',
  'blocked',
  'blocklist',
  'blacklist',
  'filtered',
  'filter',
  'idle',
  'default',
  'defaults',
]);

function isNarrowSubsetSymbol(symbol: string): boolean {
  return symbolTokens(symbol).some((token) => NARROW_SUBSET_TOKENS.has(token));
}

function isNarrowSubsetEntry(entry: DriftEntry): boolean {
  return (
    isNarrowSubsetSymbol(entry.symbol) ||
    (entry.aliasSymbol !== undefined && isNarrowSubsetSymbol(entry.aliasSymbol))
  );
}

/**
 * True when most of a candidate map's values already form another
 * vocabulary in the same file: those values belong to that vocabulary's
 * domain (e.g. animation names), not to the primary list's domain.
 */
function companionValuesBelongToOtherVocabulary(
  candidate: ExtractedVocabulary,
  vocab: ExtractedVocabulary,
  fileVocabs: readonly ExtractedVocabulary[],
): boolean {
  const candidateValues = new Set(candidate.values);
  if (candidateValues.size < 2) {
    return false;
  }
  for (const other of fileVocabs) {
    if (other.symbol === candidate.symbol || other.symbol === vocab.symbol) {
      continue;
    }
    if (other.kind === 'alias_map') {
      continue;
    }
    let overlap = 0;
    for (const value of new Set(other.values)) {
      if (candidateValues.has(value)) {
        overlap += 1;
      }
    }
    if (overlap >= 2 && overlap / candidateValues.size >= 0.5) {
      return true;
    }
  }
  return false;
}

/** Finds the best companion alias map for `vocab` within one file's vocabularies. */
function findCompanionAliasMap(
  vocab: ExtractedVocabulary,
  fileVocabs: readonly ExtractedVocabulary[],
): ExtractedVocabulary | null {
  const rawSet = new Set(vocab.values);
  if (rawSet.size === 0) {
    return null;
  }
  // Real alias tables map each value to ~1-4 aliases. A coarse grouping map
  // (e.g. 4 regions -> 50+ channels) must not be attached as a companion:
  // it would inflate the effective set far beyond the vocabulary itself.
  const maxAliasValues = Math.max(vocab.values.length * 4, 32);
  let best: ExtractedVocabulary | null = null;
  let bestRatio = 0;
  for (const candidate of fileVocabs) {
    if (candidate.kind !== 'alias_map' || candidate.symbol === vocab.symbol) {
      continue;
    }
    // Inferred folding is only justified for a declared alias table. A
    // cross-domain map (phase IDs -> animation names) has distinct key and
    // value domains and must never be folded into the key list.
    if (!hasAliasToken(candidate.symbol)) {
      continue;
    }
    if (companionValuesBelongToOtherVocabulary(candidate, vocab, fileVocabs)) {
      continue;
    }
    if (candidate.values.length > maxAliasValues) {
      continue;
    }
    const keys = new Set(candidate.aliasKeys ?? []);
    let overlap = 0;
    for (const key of keys) {
      if (rawSet.has(key)) {
        overlap += 1;
      }
    }
    const ratio = overlap / rawSet.size;
    if (ratio >= 0.5 && (best === null || ratio > bestRatio)) {
      best = candidate;
      bestRatio = ratio;
    }
  }
  return best;
}

function buildDriftEntries(lanes: readonly LaneFileSnapshot[]): DriftEntry[] {
  const entries: DriftEntry[] = [];
  for (const lane of lanes) {
    const extractedByFile: { path: string; vocabs: ExtractedVocabulary[] }[] = [];
    for (const file of lane.files) {
      if (isTestFilePath(file.path)) {
        continue;
      }
      extractedByFile.push({
        path: file.path,
        vocabs: extractVocabularies(file.path, file.content),
      });
    }
    for (const group of extractedByFile) {
      appendEntriesForFile(lane.lane, group.path, group.vocabs, entries);
    }
  }
  return entries;
}

function appendEntriesForFile(
  lane: string,
  file: string,
  vocabs: readonly ExtractedVocabulary[],
  entries: DriftEntry[],
): void {
  const companions = new Map<string, ExtractedVocabulary>();
  const companionSymbols = new Set<string>();
  for (const vocab of vocabs) {
    if (vocab.kind === 'alias_map') {
      continue;
    }
    const companion = findCompanionAliasMap(vocab, vocabs);
    if (companion) {
      companions.set(vocab.symbol, companion);
      companionSymbols.add(companion.symbol);
    }
  }
  for (const vocab of vocabs) {
    const rawValues = dedupe(vocab.values);
    if (vocab.kind === 'alias_map') {
      // A companion alias map is already folded into its list entry.
      if (companionSymbols.has(vocab.symbol)) {
        continue;
      }
      // Map keys are a different vocabulary from map values; never merge
      // them into one set. The extracted values are this map's vocabulary,
      // so a two-entry defaults map cannot borrow its keys to reach the
      // minimum entry size.
      const effectiveValues = rawValues;
      if (effectiveValues.length < 4) {
        continue;
      }
      entries.push({
        lane,
        file,
        symbol: vocab.symbol,
        rawValues,
        effectiveValues,
        hasAlias: true,
      });
      continue;
    }
    if (rawValues.length < 4) {
      continue;
    }
    const companion = companions.get(vocab.symbol);
    const effectiveValues = companion ? dedupe([...rawValues, ...companion.values]) : rawValues;
    entries.push({
      lane,
      file,
      symbol: vocab.symbol,
      rawValues,
      effectiveValues,
      ...(companion ? { aliasSymbol: companion.symbol, hasAlias: true } : { hasAlias: false }),
    });
  }
}

function driftSummary(
  left: DriftEntry,
  right: DriftEntry,
  matched: readonly string[],
  missingInLeft: readonly string[],
  missingInRight: readonly string[],
): string {
  const aliasNote = left.aliasSymbol ? ` (with alias map ${left.aliasSymbol})` : '';
  const listOrNone = (values: readonly string[]): string =>
    values.length > 0 ? values.join(', ') : 'none';
  return (
    `Cross-lane semantic drift: ${left.file}:${left.symbol}${aliasNote} (lane ${left.lane}) vs ` +
    `${right.file}:${right.symbol} (lane ${right.lane}): ${matched.length} matched; ` +
    `${missingInLeft.length} value(s) in right missing in left: ${listOrNone(missingInLeft)}; ` +
    `${missingInRight.length} value(s) in left missing in right: ${listOrNone(missingInRight)}`
  );
}

function compareWarningsForDrift(a: SemanticMismatchWarning, b: SemanticMismatchWarning): number {
  const chain: [string, string][] = [
    [a.left.file, b.left.file],
    [a.left.symbol, b.left.symbol],
    [a.right.file, b.right.file],
    [a.right.symbol, b.right.symbol],
    [a.left.lane ?? '', b.left.lane ?? ''],
    [a.right.lane ?? '', b.right.lane ?? ''],
  ];
  for (const [x, y] of chain) {
    const order = compareStrings(x, y);
    if (order !== 0) {
      return order;
    }
  }
  return 0;
}

interface DriftCandidatePair {
  first: number;
  second: number;
}

/** Inverted index from an effective value to the entries containing it. */
function buildEffectiveValueIndex(entries: readonly DriftEntry[]): Map<string, number[]> {
  const index = new Map<string, number[]>();
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex];
    if (!entry) {
      continue;
    }
    for (const value of new Set(entry.effectiveValues)) {
      const hits = index.get(value);
      if (hits) {
        hits.push(entryIndex);
      } else {
        index.set(value, [entryIndex]);
      }
    }
  }
  return index;
}

/**
 * Cross-lane pairs sharing at least two effective values with the entry at
 * `entryIndex`, found through the inverted index instead of scanning every
 * other entry. Pairs sharing fewer than two values can never warn
 * (`buildDriftWarning` requires at least two matched values), so they are
 * never compared.
 */
function candidatePairsFor(
  entryIndex: number,
  entries: readonly DriftEntry[],
  index: Map<string, number[]>,
): DriftCandidatePair[] {
  const first = entries[entryIndex];
  if (!first) {
    return [];
  }
  const sharedCounts = new Map<number, number>();
  for (const value of new Set(first.effectiveValues)) {
    for (const otherIndex of index.get(value) ?? []) {
      const other = entries[otherIndex];
      if (otherIndex <= entryIndex || !other || other.lane === first.lane) {
        continue;
      }
      sharedCounts.set(otherIndex, (sharedCounts.get(otherIndex) ?? 0) + 1);
    }
  }
  return [...sharedCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort(([a], [b]) => a - b)
    .map(([second]) => ({ first: entryIndex, second }));
}

function collectDriftCandidatePairs(entries: readonly DriftEntry[]): DriftCandidatePair[] {
  const index = buildEffectiveValueIndex(entries);
  const pairs: DriftCandidatePair[] = [];
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    pairs.push(...candidatePairsFor(entryIndex, entries, index));
  }
  return pairs;
}

export function detectCrossLaneVocabularyDrift(
  lanes: readonly LaneFileSnapshot[],
): SemanticMismatchWarning[] {
  const entries = buildDriftEntries(lanes);
  const warnings: SemanticMismatchWarning[] = [];
  const seenPairs = new Set<string>();
  for (const pair of collectDriftCandidatePairs(entries)) {
    const first = entries[pair.first];
    const second = entries[pair.second];
    if (!first || !second) {
      continue;
    }
    const pairKeys = sortedStrings([entryKey(first), entryKey(second)]);
    const pairKey = pairKeys.join('\n---\n');
    if (seenPairs.has(pairKey)) {
      continue;
    }
    seenPairs.add(pairKey);
    const warning = buildDriftWarning(first, second);
    if (warning) {
      warnings.push(warning);
    }
  }
  warnings.sort(compareWarningsForDrift);
  return warnings.slice(0, MAX_DRIFT_WARNINGS);
}

function buildDriftWarning(first: DriftEntry, second: DriftEntry): SemanticMismatchWarning | null {
  let left = first;
  let right = second;
  if (!left.hasAlias && right.hasAlias) {
    left = second;
    right = first;
  }
  const leftSet = new Set(left.effectiveValues);
  const rightSet = new Set(right.effectiveValues);
  const matchedSet = intersectionOf(leftSet, rightSet);
  if (matchedSet.length < 2) {
    return null;
  }
  // A narrow allowlist/denylist/filter/default/idle subset is intentionally
  // a partial view of a catalog, not a competing vocabulary. Comparing it
  // against a full catalog is not drift; only compare when both sides have
  // that narrow role. Declared contracts are unaffected.
  if (isNarrowSubsetEntry(left) !== isNarrowSubsetEntry(right)) {
    return null;
  }
  const coverageRight = rightSet.size > 0 ? matchedSet.length / rightSet.size : 0;
  const coverageLeft = leftSet.size > 0 ? matchedSet.length / leftSet.size : 0;
  const matched = sortedStrings(matchedSet);
  const missingInLeft = sortedStrings(differenceOf(rightSet, leftSet));
  const missingInRight = sortedStrings(differenceOf(leftSet, rightSet));
  const primary = coverageRight >= 0.25 && coverageRight < 1.0;
  const maxCoverage = Math.max(coverageLeft, coverageRight);
  const symmetric =
    maxCoverage >= 0.25 && maxCoverage < 1.0 && missingInLeft.length + missingInRight.length > 0;
  if (!primary && !symmetric) {
    return null;
  }
  return {
    kind: 'cross_lane_drift',
    severity: 'warning',
    left: {
      lane: left.lane,
      file: left.file,
      symbol: left.symbol,
      ...(left.aliasSymbol ? { aliasSymbol: left.aliasSymbol } : {}),
      count: left.rawValues.length,
    },
    right: {
      lane: right.lane,
      file: right.file,
      symbol: right.symbol,
      count: right.rawValues.length,
    },
    matched,
    missingInLeft,
    missingInRight,
    coverageRatio: coverageRight,
    summary: driftSummary(left, right, matched, missingInLeft, missingInRight),
  };
}

// ---------------------------------------------------------------------------
// Declared contract evaluation
// ---------------------------------------------------------------------------

function findVocabulary(
  vocabs: readonly ExtractedVocabulary[],
  symbol: string,
): ExtractedVocabulary | undefined {
  const exact = vocabs.find((vocab) => vocab.symbol === symbol);
  if (exact) {
    return exact;
  }
  const lowered = symbol.toLowerCase();
  const caseInsensitive = vocabs.find((vocab) => vocab.symbol.toLowerCase() === lowered);
  if (caseInsensitive) {
    return caseInsensitive;
  }
  if ((symbol === '$root' || symbol === 'root') && vocabs.some((vocab) => vocab.symbol === '')) {
    return vocabs.find((vocab) => vocab.symbol === '');
  }
  // No prefix fallback: explicit contracts must name the extracted symbol
  // exactly (case-insensitively). A missing symbol such as ChannelMissing
  // must not silently resolve to an unrelated Chan group.
  return undefined;
}

function safeReadFile(
  readFile: (relPath: string) => string | null,
  relPath: string,
): string | null {
  try {
    const content = readFile(relPath);
    return typeof content === 'string' ? content : null;
  } catch {
    return null;
  }
}

function vocabsOf(content: string | null, file: string): ExtractedVocabulary[] {
  return content === null ? [] : extractVocabularies(file, content);
}

interface ContractSets {
  leftSet: Set<string>;
  rightSet: Set<string>;
  comparisonLeftSet: Set<string>;
  matched: string[];
  missingInLeft: string[];
  missingInRight: string[];
}

function contractSets(
  contract: SemanticContract,
  leftVocab: ExtractedVocabulary | undefined,
  rightVocab: ExtractedVocabulary | undefined,
  aliasVocab: ExtractedVocabulary | undefined,
): ContractSets {
  const leftSet = new Set(leftVocab ? dedupe(leftVocab.values) : []);
  const rightSet = new Set(rightVocab ? dedupe(rightVocab.values) : []);
  const aliasSet = new Set(aliasVocab ? dedupe(aliasVocab.values) : []);
  const comparisonLeftSet =
    contract.mode === 'mapped_coverage' ? new Set<string>([...leftSet, ...aliasSet]) : leftSet;
  return {
    leftSet,
    rightSet,
    comparisonLeftSet,
    matched: sortedStrings(intersectionOf(comparisonLeftSet, rightSet)),
    missingInLeft: sortedStrings(differenceOf(rightSet, comparisonLeftSet)),
    missingInRight: sortedStrings(differenceOf(comparisonLeftSet, rightSet)),
  };
}

function contractViolated(contract: SemanticContract, sets: ContractSets): boolean {
  switch (contract.mode) {
    case 'exact':
      return sets.missingInLeft.length > 0 || sets.missingInRight.length > 0;
    case 'subset_of_left':
    case 'mapped_coverage':
      return sets.missingInLeft.length > 0;
    case 'subset_of_right':
      return sets.missingInRight.length > 0;
    default:
      return sets.missingInLeft.length > 0 || sets.missingInRight.length > 0;
  }
}

function contractSummary(contract: SemanticContract, sets: ContractSets, suffix: string): string {
  const aliasNote = contract.left_alias_symbol ? ` (left alias ${contract.left_alias_symbol})` : '';
  const listOrNone = (values: readonly string[]): string =>
    values.length > 0 ? values.join(', ') : 'none';
  return (
    `Semantic contract "${contract.id}" (${contract.mode}) violated: ` +
    `${contract.left_file}:${contract.left_symbol}${aliasNote} vs ` +
    `${contract.right_file}:${contract.right_symbol}: ` +
    `${sets.missingInLeft.length} value(s) in right missing in left: ${listOrNone(sets.missingInLeft)}; ` +
    `${sets.missingInRight.length} value(s) in left missing in right: ${listOrNone(sets.missingInRight)}.${suffix}`
  );
}

export function evaluateSemanticContracts(
  contracts: readonly SemanticContract[],
  readFile: (relPath: string) => string | null,
): SemanticMismatchWarning[] {
  const warnings: SemanticMismatchWarning[] = [];
  for (const contract of contracts) {
    const warning = evaluateContract(contract, readFile);
    if (warning) {
      warnings.push(warning);
    }
  }
  return warnings;
}

function evaluateContract(
  contract: SemanticContract,
  readFile: (relPath: string) => string | null,
): SemanticMismatchWarning | null {
  const leftContent = safeReadFile(readFile, contract.left_file);
  const rightContent = safeReadFile(readFile, contract.right_file);
  const leftVocab =
    leftContent === null
      ? undefined
      : findVocabulary(vocabsOf(leftContent, contract.left_file), contract.left_symbol);
  const rightVocab =
    rightContent === null
      ? undefined
      : findVocabulary(vocabsOf(rightContent, contract.right_file), contract.right_symbol);
  let aliasVocab: ExtractedVocabulary | undefined;
  if (contract.left_alias_symbol !== undefined && leftContent !== null) {
    aliasVocab = findVocabulary(
      vocabsOf(leftContent, contract.left_file),
      contract.left_alias_symbol,
    );
  }

  const missing: string[] = [];
  if (leftContent === null) {
    missing.push(`left file "${contract.left_file}" is missing`);
  } else if (!leftVocab) {
    missing.push(`left symbol "${contract.left_symbol}" not found in "${contract.left_file}"`);
  }
  if (contract.left_alias_symbol !== undefined && leftContent !== null && !aliasVocab) {
    missing.push(
      `left alias symbol "${contract.left_alias_symbol}" not found in "${contract.left_file}"`,
    );
  }
  if (rightContent === null) {
    missing.push(`right file "${contract.right_file}" is missing`);
  } else if (!rightVocab) {
    missing.push(`right symbol "${contract.right_symbol}" not found in "${contract.right_file}"`);
  }

  const sets = contractSets(contract, leftVocab, rightVocab, aliasVocab);
  const leftRef: SemanticMismatchWarning['left'] = {
    file: contract.left_file,
    symbol: contract.left_symbol,
    ...(contract.left_alias_symbol ? { aliasSymbol: contract.left_alias_symbol } : {}),
    count: sets.leftSet.size,
  };
  const rightRef: SemanticMismatchWarning['right'] = {
    file: contract.right_file,
    symbol: contract.right_symbol,
    count: sets.rightSet.size,
  };

  if (missing.length > 0) {
    return {
      kind: 'declared_contract',
      contractId: contract.id,
      severity: 'error',
      left: leftRef,
      right: rightRef,
      matched: sets.matched,
      missingInLeft: sets.missingInLeft,
      missingInRight: sets.missingInRight,
      coverageRatio: 0,
      summary:
        `Semantic contract "${contract.id}" (${contract.mode}) could not be evaluated: ` +
        missing.join('; '),
    };
  }

  if (!contractViolated(contract, sets)) {
    return null;
  }
  const coverageRatio = sets.rightSet.size > 0 ? sets.matched.length / sets.rightSet.size : 0;
  return {
    kind: 'declared_contract',
    contractId: contract.id,
    severity: 'warning',
    left: leftRef,
    right: rightRef,
    matched: sets.matched,
    missingInLeft: sets.missingInLeft,
    missingInRight: sets.missingInRight,
    coverageRatio,
    summary: contractSummary(contract, sets, ''),
  };
}
