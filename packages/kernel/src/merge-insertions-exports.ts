/**
 * Names exported by `export const|let|var` declarations in comment-stripped
 * text, including every declarator and destructured binding. Pure and
 * fail-closed: an unparsable first target or binding pattern is `ambiguous`.
 */

const STATEMENT_KEYWORDS = new Set([
  'abstract',
  'class',
  'const',
  'declare',
  'enum',
  'export',
  'function',
  'import',
  'interface',
  'let',
  'type',
  'var',
]);

interface IdentifierToken {
  name: string;
  next: number;
}

interface PatternParseResult {
  next: number;
  ok: boolean;
}

function readIdentifier(text: string, start: number): IdentifierToken | null {
  const first = text[start] ?? '';
  if (!/[A-Za-z_$]/.test(first)) {
    return null;
  }
  let index = start + 1;
  while (index < text.length && /[A-Za-z0-9_$]/.test(text[index] ?? '')) {
    index += 1;
  }
  return { name: text.slice(start, index), next: index };
}

function skipWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && /\s/.test(text[index] ?? '')) {
    index += 1;
  }
  return index;
}

function previousNonWhitespace(text: string, index: number): string | undefined {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/.test(text[cursor] ?? '')) {
    cursor -= 1;
  }
  return cursor >= 0 ? text[cursor] : undefined;
}

const OPERAND_EXPECTING_KEYWORDS = new Set([
  'await',
  'case',
  'delete',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

function previousNonWhitespaceIndex(text: string, end: number): number {
  let cursor = end - 1;
  while (cursor >= 0 && /\s/.test(text[cursor] ?? '')) {
    cursor -= 1;
  }
  return cursor;
}

function isOperandEndBefore(text: string, tokenStart: number): boolean {
  let cursor = previousNonWhitespaceIndex(text, tokenStart);
  while (cursor >= 0 && text[cursor] === '!') {
    cursor = previousNonWhitespaceIndex(text, cursor);
  }
  if (cursor < 0) {
    return false;
  }
  const ch = text[cursor] ?? '';
  return /[A-Za-z0-9_$)\]}'"`]/.test(ch) || ch.charCodeAt(0) > 127;
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  let cursor = index - 1;
  while (cursor >= 0 && text[cursor] === '\\') {
    backslashes += 1;
    cursor -= 1;
  }
  return backslashes % 2 === 1;
}

function isRegexClosingSlash(text: string, slashIndex: number): boolean {
  let inClass = false;
  let cursor = slashIndex - 1;
  while (cursor >= 0) {
    const ch = text[cursor] ?? '';
    if (ch === '\n') {
      return false;
    }
    if (!isEscapedAt(text, cursor)) {
      if (inClass) {
        if (ch === '[') {
          inClass = false;
        }
      } else if (ch === ']') {
        inClass = true;
      } else if (ch === '/') {
        return isRegexStart(text, cursor);
      }
    }
    cursor -= 1;
  }
  return false;
}

export function isRegexStart(text: string, index: number): boolean {
  const cursor = previousNonWhitespaceIndex(text, index);
  if (cursor < 0) {
    return true;
  }
  const previous = text[cursor] ?? '';
  if (previous === '!') {
    const before = cursor > 0 ? (text[cursor - 1] ?? '') : '';
    return !(/[A-Za-z0-9_$)\]]/.test(before) || before.charCodeAt(0) > 127);
  }
  if (previous === '.') {
    return cursor >= 2 && text[cursor - 1] === '.' && text[cursor - 2] === '.';
  }
  if (previous === '+' || previous === '-') {
    if (cursor > 0 && text[cursor - 1] === previous) {
      return !isOperandEndBefore(text, cursor - 1);
    }
    return true;
  }
  if (previous === '/') {
    if (cursor === index - 1) {
      return false;
    }
    return !isRegexClosingSlash(text, cursor);
  }
  if (
    previous === '<' &&
    cursor === index - 1 &&
    /^<\/(?:[A-Za-z][A-Za-z0-9_$.-]*\s*>|>)/.test(text.slice(cursor))
  ) {
    return false;
  }
  if ('=([{,:;?&|%^*~<>'.includes(previous)) {
    return true;
  }
  let wordStart = cursor;
  while (wordStart >= 0 && /[A-Za-z0-9_$]/.test(text[wordStart] ?? '')) {
    wordStart -= 1;
  }
  wordStart += 1;
  const word = text.slice(wordStart, cursor + 1);
  if (!OPERAND_EXPECTING_KEYWORDS.has(word)) {
    return false;
  }
  if (wordStart === 0) {
    return true;
  }
  const beforeWord = text[wordStart - 1] ?? '';
  if (beforeWord === '.') {
    return wordStart >= 3 && text[wordStart - 2] === '.' && text[wordStart - 3] === '.';
  }
  return !(
    /[A-Za-z0-9_$]/.test(beforeWord) ||
    beforeWord === '\\' ||
    beforeWord.charCodeAt(0) > 127
  );
}

function isBackslashOrNonAscii(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) {
    return false;
  }
  const ch = text[index] ?? '';
  return ch === '\\' || ch.charCodeAt(0) > 127;
}

function skipString(text: string, start: number): number {
  const quote = text[start] ?? '';
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index] ?? '';
    if (ch === '\\') {
      index += 2;
    } else if (ch === quote) {
      return index + 1;
    } else if (ch === '\n') {
      return index;
    } else {
      index += 1;
    }
  }
  return index;
}

function skipTemplateExpression(text: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < text.length) {
    const literal = skipLiteralAt(text, index);
    if (literal !== null) {
      index = literal;
      continue;
    }
    const ch = text[index] ?? '';
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
    index += 1;
  }
  return index;
}

function skipTemplate(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index] ?? '';
    if (ch === '\\') {
      index += 2;
    } else if (ch === '`') {
      return index + 1;
    } else if (ch === '$' && text[index + 1] === '{') {
      index = skipTemplateExpression(text, index + 2);
    } else {
      index += 1;
    }
  }
  return index;
}

export function skipRegex(text: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < text.length) {
    const ch = text[index] ?? '';
    if (ch === '\\') {
      index += 2;
    } else if (ch === '\n') {
      return start + 1;
    } else if (ch === '[') {
      inClass = true;
      index += 1;
    } else if (ch === ']') {
      inClass = false;
      index += 1;
    } else if (ch === '/' && !inClass) {
      index += 1;
      while (index < text.length && /[A-Za-z]/.test(text[index] ?? '')) {
        index += 1;
      }
      return index;
    } else {
      index += 1;
    }
  }
  return start + 1;
}

export function skipLiteralAt(text: string, index: number): number | null {
  const ch = text[index] ?? '';
  if (ch === "'" || ch === '"') {
    return skipString(text, index);
  }
  if (ch === '`') {
    return skipTemplate(text, index);
  }
  if (ch === '/' && isRegexStart(text, index)) {
    return skipRegex(text, index);
  }
  return null;
}

function skipUntilPatternDelimiter(text: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const literal = skipLiteralAt(text, index);
    if (literal !== null) {
      index = literal;
      continue;
    }
    const ch = text[index] ?? '';
    if (depth === 0 && (ch === ',' || ch === ')' || ch === ']' || ch === '}')) {
      return index;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    }
    index += 1;
  }
  return index;
}

function parseBindingTarget(text: string, start: number, names: Set<string>): PatternParseResult {
  const index = skipWhitespace(text, start);
  if (index >= text.length) {
    return { next: index, ok: false };
  }
  const ch = text[index] ?? '';
  if (ch === '{') {
    return parseObjectPattern(text, index, names);
  }
  if (ch === '[') {
    return parseArrayPattern(text, index, names);
  }
  if (isBackslashOrNonAscii(text, index)) {
    return { next: index, ok: false };
  }
  const identifier = readIdentifier(text, index);
  if (identifier === null) {
    return { next: index, ok: false };
  }
  if (isBackslashOrNonAscii(text, identifier.next)) {
    return { next: identifier.next, ok: false };
  }
  names.add(identifier.name);
  return { next: identifier.next, ok: true };
}

function skipBalancedBracket(text: string, start: number): PatternParseResult {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const literal = skipLiteralAt(text, index);
    if (literal !== null) {
      index = literal;
      continue;
    }
    const ch = text[index] ?? '';
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { next: index + 1, ok: true };
      }
      if (depth < 0) {
        return { next: index, ok: false };
      }
    }
    index += 1;
  }
  return { next: index, ok: false };
}

function parseObjectElement(text: string, start: number, names: Set<string>): PatternParseResult {
  const ch = text[start] ?? '';
  if (ch === "'" || ch === '"') {
    const cursor = skipWhitespace(text, skipString(text, start));
    if (text[cursor] !== ':') {
      return { next: cursor, ok: false };
    }
    return parseBindingTarget(text, cursor + 1, names);
  }
  if (ch === '[') {
    const balanced = skipBalancedBracket(text, start);
    if (!balanced.ok) {
      return balanced;
    }
    const cursor = skipWhitespace(text, balanced.next);
    if (text[cursor] !== ':') {
      return { next: cursor, ok: false };
    }
    return parseBindingTarget(text, cursor + 1, names);
  }
  if (/[0-9]/.test(ch)) {
    const match = /^[0-9][0-9A-Za-z._]*/.exec(text.slice(start));
    if (match === null) {
      return { next: start, ok: false };
    }
    const cursor = skipWhitespace(text, start + match[0].length);
    if (text[cursor] !== ':') {
      return { next: cursor, ok: false };
    }
    return parseBindingTarget(text, cursor + 1, names);
  }
  const identifier = readIdentifier(text, start);
  if (identifier === null) {
    return { next: start, ok: false };
  }
  if (isBackslashOrNonAscii(text, identifier.next)) {
    return { next: identifier.next, ok: false };
  }
  const cursor = skipWhitespace(text, identifier.next);
  if (text[cursor] === ':') {
    return parseBindingTarget(text, cursor + 1, names);
  }
  names.add(identifier.name);
  return { next: identifier.next, ok: true };
}

function parseObjectPattern(text: string, start: number, names: Set<string>): PatternParseResult {
  let index = start + 1;
  while (true) {
    index = skipWhitespace(text, index);
    if (index >= text.length) {
      return { next: index, ok: false };
    }
    const ch = text[index] ?? '';
    if (ch === '}') {
      return { next: index + 1, ok: true };
    }
    if (ch === ',') {
      index += 1;
      continue;
    }
    if (text.startsWith('...', index)) {
      const target = parseBindingTarget(text, index + 3, names);
      if (!target.ok) {
        return target;
      }
      index = target.next;
    } else {
      const element = parseObjectElement(text, index, names);
      if (!element.ok) {
        return element;
      }
      index = element.next;
    }
    index = skipWhitespace(text, index);
    if (text[index] === '=') {
      index = skipUntilPatternDelimiter(text, index + 1);
    }
    index = skipWhitespace(text, index);
    if (index >= text.length) {
      return { next: index, ok: false };
    }
    const delimiter = text[index] ?? '';
    if (delimiter !== ',' && delimiter !== '}') {
      return { next: index, ok: false };
    }
  }
}

function parseArrayPattern(text: string, start: number, names: Set<string>): PatternParseResult {
  let index = start + 1;
  while (true) {
    index = skipWhitespace(text, index);
    if (index >= text.length) {
      return { next: index, ok: false };
    }
    const ch = text[index] ?? '';
    if (ch === ']') {
      return { next: index + 1, ok: true };
    }
    if (ch === ',') {
      index += 1;
      continue;
    }
    const parsed = text.startsWith('...', index)
      ? parseBindingTarget(text, index + 3, names)
      : parseBindingTarget(text, index, names);
    if (!parsed.ok) {
      return parsed;
    }
    index = skipWhitespace(text, parsed.next);
    if (text[index] === '=') {
      index = skipUntilPatternDelimiter(text, index + 1);
    }
    index = skipWhitespace(text, index);
    if (index >= text.length) {
      return { next: index, ok: false };
    }
    const delimiter = text[index] ?? '';
    if (delimiter !== ',' && delimiter !== ']') {
      return { next: index, ok: false };
    }
  }
}

function isAcceptedFollower(text: string, end: number, kind: string): boolean {
  let cursor = end;
  while (cursor < text.length && ' \t\r'.includes(text[cursor] ?? '')) {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return kind !== 'const';
  }
  const ch = text[cursor] ?? '';
  if (ch === ':') {
    return true;
  }
  if (ch === '=') {
    const next = text[cursor + 1] ?? '';
    return next !== '=' && next !== '>';
  }
  if (ch === '\n') {
    const after = skipWhitespace(text, cursor);
    if (text[after] === ':') {
      return true;
    }
    if (text[after] === '=') {
      const next = text[after + 1] ?? '';
      if (next !== '=' && next !== '>') {
        return true;
      }
    }
    return kind !== 'const';
  }
  if (kind === 'const') {
    return false;
  }
  return ch === ',' || ch === ';' || ch === '!' || ch === ')' || ch === ']' || ch === '}';
}

interface CandidateAfterCommaResult {
  next: number | null;
  ambiguous: boolean;
}

function tryCandidateAfterComma(
  text: string,
  commaIndex: number,
  kind: string,
  names: Set<string>,
): CandidateAfterCommaResult {
  const start = skipWhitespace(text, commaIndex + 1);
  if (start >= text.length) {
    return { next: null, ambiguous: false };
  }
  const ch = text[start] ?? '';
  if (ch === '{' || ch === '[') {
    const tentative = new Set<string>();
    const parsed = parseBindingTarget(text, start, tentative);
    if (!parsed.ok) {
      return { next: null, ambiguous: isBackslashOrNonAscii(text, parsed.next) };
    }
    if (!isAcceptedFollower(text, parsed.next, kind)) {
      return { next: null, ambiguous: false };
    }
    for (const name of tentative) {
      names.add(name);
    }
    return { next: parsed.next, ambiguous: false };
  }
  if (isBackslashOrNonAscii(text, start)) {
    return { next: null, ambiguous: true };
  }
  const identifier = readIdentifier(text, start);
  if (identifier === null) {
    return { next: null, ambiguous: false };
  }
  if (isBackslashOrNonAscii(text, identifier.next)) {
    return { next: null, ambiguous: true };
  }
  if (!isAcceptedFollower(text, identifier.next, kind)) {
    return { next: null, ambiguous: false };
  }
  names.add(identifier.name);
  return { next: identifier.next, ambiguous: false };
}

function isStatementEndingNewline(text: string, index: number): boolean {
  const previous = previousNonWhitespace(text, index);
  if (previous === ',' || previous === '=') {
    return false;
  }
  let cursor = index + 1;
  while (cursor < text.length && ' \t\r'.includes(text[cursor] ?? '')) {
    cursor += 1;
  }
  const word = readIdentifier(text, cursor);
  return word !== null && STATEMENT_KEYWORDS.has(word.name);
}

interface ScanAfterTargetResult {
  targetNext: number | null;
  endIndex: number;
  ambiguous: boolean;
}

function scanAfterTarget(
  text: string,
  start: number,
  kind: string,
  names: Set<string>,
): ScanAfterTargetResult {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const literal = skipLiteralAt(text, index);
    if (literal !== null) {
      index = literal;
      continue;
    }
    const ch = text[index] ?? '';
    if (depth === 0 && ch === ',') {
      const candidate = tryCandidateAfterComma(text, index, kind, names);
      if (candidate.ambiguous) {
        return { targetNext: null, endIndex: index, ambiguous: true };
      }
      if (candidate.next !== null) {
        return { targetNext: candidate.next, endIndex: index, ambiguous: false };
      }
      index += 1;
      continue;
    }
    if (depth === 0 && ch === ';') {
      return { targetNext: null, endIndex: index, ambiguous: false };
    }
    if (depth === 0 && (ch === ')' || ch === ']' || ch === '}')) {
      return { targetNext: null, endIndex: index, ambiguous: false };
    }
    if (depth === 0 && ch === '\n' && isStatementEndingNewline(text, index)) {
      return { targetNext: null, endIndex: index, ambiguous: false };
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
    }
    index += 1;
  }
  return { targetNext: null, endIndex: index, ambiguous: false };
}

function isStatementStart(text: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && ' \t\r'.includes(text[cursor] ?? '')) {
    cursor -= 1;
  }
  if (cursor < 0) {
    return true;
  }
  const previous = text[cursor] ?? '';
  return previous === '\n' || previous === ';' || previous === '}';
}

export function extractExportedVariableNames(text: string): {
  names: Set<string>;
  ambiguous: boolean;
} {
  const names = new Set<string>();
  let ambiguous = false;
  let index = 0;
  while (index < text.length) {
    const literal = skipLiteralAt(text, index);
    if (literal !== null) {
      index = literal;
      continue;
    }
    const word = readIdentifier(text, index);
    if (word === null) {
      index += 1;
      continue;
    }
    if (word.name === 'export' && isStatementStart(text, index)) {
      let cursor = skipWhitespace(text, word.next);
      let keyword = readIdentifier(text, cursor);
      if (keyword?.name === 'declare') {
        cursor = skipWhitespace(text, keyword.next);
        keyword = readIdentifier(text, cursor);
      }
      if (
        keyword !== null &&
        (keyword.name === 'const' || keyword.name === 'let' || keyword.name === 'var')
      ) {
        if (keyword.name === 'const') {
          const afterWord = readIdentifier(text, skipWhitespace(text, keyword.next));
          if (afterWord?.name === 'enum') {
            index = keyword.next;
            continue;
          }
        }
        const first = parseBindingTarget(text, keyword.next, names);
        if (!first.ok) {
          ambiguous = true;
          index = first.next;
          continue;
        }
        let scan = scanAfterTarget(text, first.next, keyword.name, names);
        while (scan.targetNext !== null) {
          scan = scanAfterTarget(text, scan.targetNext, keyword.name, names);
        }
        if (scan.ambiguous) {
          ambiguous = true;
        }
        index = scan.endIndex;
        continue;
      }
    }
    index = word.next;
  }
  return { names, ambiguous };
}
