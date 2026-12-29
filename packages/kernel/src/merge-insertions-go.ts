/**
 * Go-aware support for combining independent insertions from two branches.
 *
 * This module is pure and fail-closed like the TypeScript/JavaScript path in
 * `merge-insertions.ts`: a Go-specific lexer skips comments and treats
 * interpreted strings, raw backtick strings, and rune literals as opaque
 * tokens, then a scanner registers only collision-relevant names — import
 * paths/aliases, top-level (fragment-level) declaration names, switch/select
 * case expressions, and map/struct keys or fields. Anything it cannot prove
 * independent is reported through the collision/balance result instead of
 * being silently combined by the caller.
 */

export interface GoSideAnalysis {
  balanced: boolean;
  collisions: ReadonlyMap<string, string>;
  fragmentStatementLines?: ReadonlySet<string>;
  startsWithCaseClause?: boolean;
  hasCaseClause?: boolean;
  hasContentBeforeFirstCaseClause?: boolean;
  endsWithFallthrough?: boolean;
}

export function isGoMergeInsertionsPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  return base.slice(dot).toLowerCase() === '.go';
}

type GoTokenKind = 'identifier' | 'string' | 'rawString' | 'rune' | 'number' | 'punct';

interface GoToken {
  kind: GoTokenKind;
  value: string;
  newlineBefore: boolean;
}

interface LexResult {
  tokens: GoToken[];
  lexicalBalanced: boolean;
}

const GO_KEYWORDS = new Set([
  'break',
  'case',
  'chan',
  'const',
  'continue',
  'default',
  'defer',
  'else',
  'fallthrough',
  'for',
  'func',
  'go',
  'goto',
  'if',
  'import',
  'interface',
  'map',
  'package',
  'range',
  'return',
  'select',
  'struct',
  'switch',
  'type',
  'var',
]);

const DECLARATION_KEYWORDS = new Set(['const', 'func', 'import', 'type', 'var']);

function charAt(text: string, index: number): string {
  return text[index] ?? '';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentifierStart(ch: string): boolean {
  return (
    (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch.charCodeAt(0) >= 0x80
  );
}

function isIdentifierPart(ch: string): boolean {
  return isIdentifierStart(ch) || isDigit(ch);
}

function isPlainIdentifier(value: string): boolean {
  if (value === '') {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const ch = charAt(value, index);
    if (index === 0 ? !isIdentifierStart(ch) : !isIdentifierPart(ch)) {
      return false;
    }
  }
  return true;
}

function lexGo(text: string): LexResult {
  const tokens: GoToken[] = [];
  let balanced = true;
  let newlinePending = false;
  let index = 0;

  const push = (kind: GoTokenKind, value: string): void => {
    tokens.push({ kind, value, newlineBefore: newlinePending });
    newlinePending = false;
  };

  while (index < text.length) {
    const ch = charAt(text, index);
    const next = charAt(text, index + 1);

    if (ch === '\n') {
      newlinePending = true;
      index += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      index += 2;
      while (index < text.length && charAt(text, index) !== '\n') {
        index += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      index += 2;
      let closed = false;
      while (index < text.length) {
        const current = charAt(text, index);
        if (current === '\n') {
          newlinePending = true;
        }
        if (current === '*' && charAt(text, index + 1) === '/') {
          closed = true;
          index += 2;
          break;
        }
        index += 1;
      }
      if (!closed) {
        balanced = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const kind: GoTokenKind = ch === '"' ? 'string' : 'rune';
      const start = index;
      index += 1;
      let closed = false;
      while (index < text.length) {
        const current = charAt(text, index);
        if (current === '\\') {
          index += 2;
          continue;
        }
        if (current === ch) {
          closed = true;
          break;
        }
        if (current === '\n') {
          break;
        }
        index += 1;
      }
      if (!closed) {
        balanced = false;
        push(kind, text.slice(start + 1, index));
        break;
      }
      const value = text.slice(start + 1, index);
      index += 1;
      push(kind, value);
      continue;
    }
    if (ch === '`') {
      const start = index;
      index += 1;
      let closed = false;
      while (index < text.length) {
        if (charAt(text, index) === '`') {
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        balanced = false;
        push('rawString', text.slice(start + 1, index));
        break;
      }
      const value = text.slice(start + 1, index);
      index += 1;
      push('rawString', value);
      continue;
    }
    if (isIdentifierStart(ch)) {
      const start = index;
      index += 1;
      while (index < text.length && isIdentifierPart(charAt(text, index))) {
        index += 1;
      }
      const value = text.slice(start, index);
      push('identifier', value);
      continue;
    }
    if (isDigit(ch) || (ch === '.' && isDigit(next))) {
      const start = index;
      index += 1;
      while (index < text.length) {
        const current = charAt(text, index);
        if (!isIdentifierPart(current) && current !== '.') {
          break;
        }
        index += 1;
      }
      const value = text.slice(start, index);
      push('number', value);
      continue;
    }
    // Go lexes `++`/`--` as single postfix operators, and automatic
    // semicolon insertion terminates the statement after them: `count++`
    // followed by a newline is a complete statement, not a binary `+`
    // continuation. Spaced `+ +` stays two tokens (binary plus unary).
    if ((ch === '+' || ch === '-') && next === ch) {
      push('punct', ch + ch);
      index += 2;
      continue;
    }
    push('punct', ch);
    index += 1;
  }

  return { tokens, lexicalBalanced: balanced };
}

function bracketsBalanced(tokens: GoToken[]): boolean {
  const stack: string[] = [];
  for (const token of tokens) {
    if (token.kind !== 'punct') {
      continue;
    }
    if (token.value === '(' || token.value === '[' || token.value === '{') {
      stack.push(token.value);
      continue;
    }
    if (token.value === ')' || token.value === ']' || token.value === '}') {
      const expected = token.value === ')' ? '(' : token.value === ']' ? '[' : '{';
      if (stack.pop() !== expected) {
        return false;
      }
    }
  }
  return stack.length === 0;
}

function isPunct(token: GoToken | undefined, value: string): boolean {
  return token?.kind === 'punct' && token.value === value;
}

function isIdentifierToken(token: GoToken | undefined, value?: string): boolean {
  return token?.kind === 'identifier' && (value === undefined || token.value === value);
}

function isStringToken(token: GoToken | undefined): boolean {
  return token?.kind === 'string' || token?.kind === 'rawString';
}

function isOpeningPunct(token: GoToken | undefined): boolean {
  return isPunct(token, '(') || isPunct(token, '[') || isPunct(token, '{');
}

function isClosingPunct(token: GoToken | undefined): boolean {
  return isPunct(token, ')') || isPunct(token, ']') || isPunct(token, '}');
}

function findClosingIndex(tokens: GoToken[], openIndex: number): number {
  const stack: string[] = [];
  for (let index = openIndex; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== 'punct') {
      continue;
    }
    if (isOpeningPunct(token)) {
      stack.push(token.value);
      continue;
    }
    if (isClosingPunct(token)) {
      const expected = token.value === ')' ? '(' : token.value === ']' ? '[' : '{';
      if (stack[stack.length - 1] === expected) {
        stack.pop();
        if (stack.length === 0) {
          return index;
        }
      } else if (stack.length === 1) {
        return index;
      }
    }
  }
  return tokens.length;
}

function addCollision(collisions: Map<string, string>, key: string, display: string): void {
  if (!collisions.has(key)) {
    collisions.set(key, display);
  }
}

function registerDeclaration(collisions: Map<string, string>, name: string): void {
  if (name !== '' && name !== '_') {
    addCollision(collisions, `decl:${name}`, name);
  }
}

function registerField(collisions: Map<string, string>, name: string): void {
  if (name !== '') {
    // A bare fragment-level name may be a field spec in one context and a
    // const/var declaration in another (for example inside a grouped block
    // whose header lies outside the fragment), so fields and declarations
    // share the declaration namespace as well as their own.
    addCollision(collisions, `field:${name}`, name);
    addCollision(collisions, `decl:${name}`, name);
  }
}

function derivedImportName(path: string): string | null {
  const segment = path.slice(path.lastIndexOf('/') + 1);
  if (isPlainIdentifier(segment)) {
    return segment;
  }
  const dot = segment.indexOf('.');
  if (dot > 0) {
    const head = segment.slice(0, dot);
    const tail = segment.slice(dot + 1);
    if (isPlainIdentifier(head) && /^v[0-9]+$/.test(tail)) {
      return head;
    }
  }
  return null;
}

function registerImport(
  collisions: Map<string, string>,
  alias: string | null,
  pathToken: GoToken,
): void {
  const path = pathToken.value;
  addCollision(collisions, `import-path:${path}`, path);
  const effectiveAlias = alias ?? derivedImportName(path);
  if (effectiveAlias !== null && effectiveAlias !== '_' && effectiveAlias !== '.') {
    addCollision(collisions, `import-alias:${effectiveAlias}`, effectiveAlias);
  }
}

function isEntryStart(tokens: GoToken[], index: number): boolean {
  if (index === 0) {
    return true;
  }
  const token = tokens[index];
  const previous = tokens[index - 1];
  if (!token || !previous) {
    return true;
  }
  if (
    isPunct(previous, ';') ||
    isPunct(previous, '{') ||
    isPunct(previous, '}') ||
    isPunct(previous, ',')
  ) {
    return true;
  }
  if (!token.newlineBefore) {
    return false;
  }
  // Postfix `++`/`--` terminate the statement (semicolon insertion), so
  // they are deliberately absent from the binary-continuation list below:
  // the next line starts a new entry.
  if (
    previous.kind === 'punct' &&
    [
      '(',
      '[',
      '{',
      ',',
      '.',
      '=',
      ':',
      '+',
      '-',
      '*',
      '/',
      '%',
      '&',
      '|',
      '^',
      '<',
      '>',
      '!',
    ].includes(previous.value)
  ) {
    return false;
  }
  return true;
}

function isDeclarationStart(tokens: GoToken[], index: number): boolean {
  if (index === 0) {
    return true;
  }
  if (isPunct(tokens[index - 1], ',')) {
    return false;
  }
  return isEntryStart(tokens, index);
}

interface NameList {
  names: string[];
  endIndex: number;
}

function readNameList(tokens: GoToken[], start: number): NameList | null {
  const first = tokens[start];
  if (!isIdentifierToken(first) || first === undefined || GO_KEYWORDS.has(first.value)) {
    return null;
  }
  const names = [first.value];
  let cursor = start + 1;
  while (isPunct(tokens[cursor], ',')) {
    const following = tokens[cursor + 1];
    if (!isIdentifierToken(following) || following === undefined) {
      break;
    }
    if (GO_KEYWORDS.has(following.value)) {
      break;
    }
    names.push(following.value);
    cursor += 2;
  }
  return { names, endIndex: cursor };
}

function isTypeStartAt(tokens: GoToken[], index: number): boolean {
  const token = tokens[index];
  if (isIdentifierToken(token)) {
    return true;
  }
  if (isPunct(token, '*')) {
    return true;
  }
  if (isPunct(token, '[')) {
    const closeIndex = findClosingIndex(tokens, index);
    const after = tokens[closeIndex + 1];
    return isIdentifierToken(after) || isPunct(after, '*') || isPunct(after, '[');
  }
  return false;
}

function skipGroupedEntry(tokens: GoToken[], start: number, closeIndex: number): number {
  let cursor = start;
  let depth = 0;
  while (cursor < closeIndex) {
    const token = tokens[cursor];
    if (!token) {
      break;
    }
    // A semicolon or newline terminates the spec even at the start
    // position: a bare spec (`Beta` in `const ( Alpha; Beta )`, or a bare
    // spec on its own line) has no remainder token to skip first, and a
    // newline after the spec name inserts a semicolon in Go.
    if (depth === 0 && (isPunct(token, ';') || token.newlineBefore)) {
      break;
    }
    if (isOpeningPunct(token)) {
      depth += 1;
    } else if (isClosingPunct(token) && depth > 0) {
      depth -= 1;
    }
    cursor += 1;
  }
  return cursor;
}

function parseGroupedDeclarations(
  tokens: GoToken[],
  openIndex: number,
  kind: 'const' | 'type' | 'var',
  collisions: Map<string, string>,
): number {
  const closeIndex = findClosingIndex(tokens, openIndex);
  let cursor = openIndex + 1;
  while (cursor < closeIndex) {
    const token = tokens[cursor];
    if (!token) {
      cursor += 1;
      continue;
    }
    const previous = tokens[cursor - 1];
    const specStart = cursor === openIndex + 1 || isPunct(previous, ';') || token.newlineBefore;
    if (!specStart || !isIdentifierToken(token) || GO_KEYWORDS.has(token.value)) {
      cursor += 1;
      continue;
    }
    if (kind === 'type') {
      registerDeclaration(collisions, token.value);
      cursor = skipGroupedEntry(tokens, cursor + 1, closeIndex);
      continue;
    }
    const list = readNameList(tokens, cursor);
    if (list === null) {
      cursor += 1;
      continue;
    }
    for (const name of list.names) {
      registerDeclaration(collisions, name);
    }
    cursor = skipGroupedEntry(tokens, list.endIndex, closeIndex);
  }
  return closeIndex + 1;
}

function parseImportGroup(
  tokens: GoToken[],
  openIndex: number,
  collisions: Map<string, string>,
): number {
  const closeIndex = findClosingIndex(tokens, openIndex);
  let cursor = openIndex + 1;
  while (cursor < closeIndex) {
    const token = tokens[cursor];
    const next = tokens[cursor + 1];
    if (isStringToken(token) && token !== undefined) {
      registerImport(collisions, null, token);
      cursor += 1;
      continue;
    }
    if (
      token !== undefined &&
      next !== undefined &&
      (isIdentifierToken(token) || isPunct(token, '.')) &&
      isStringToken(next)
    ) {
      registerImport(collisions, token.value, next);
      cursor += 2;
      continue;
    }
    cursor += 1;
  }
  return closeIndex + 1;
}

function formatExpression(expression: GoToken[]): string {
  let result = '';
  let previous: GoToken | null = null;
  for (const token of expression) {
    const piece = token.value;
    if (result === '') {
      result = piece;
    } else if (previous !== null && previous.kind !== 'punct' && token.kind !== 'punct') {
      result += ` ${piece}`;
    } else {
      result += piece;
    }
    previous = token;
  }
  return result;
}

function expressionKey(expression: GoToken[]): string {
  return expression
    .map((token) => {
      const kind = token.kind === 'rawString' ? 'string' : token.kind;
      return `${kind}:${token.value}`;
    })
    .join('\u0000');
}

interface CaseParse {
  expression: GoToken[];
  nextIndex: number;
}

function parseCaseExpression(tokens: GoToken[], start: number): CaseParse {
  const expression: GoToken[] = [];
  let cursor = start + 1;
  let depth = 0;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (!token) {
      break;
    }
    if (depth === 0 && isPunct(token, ':')) {
      if (isPunct(tokens[cursor + 1], '=')) {
        expression.push(token);
        const equals = tokens[cursor + 1];
        if (equals) {
          expression.push(equals);
        }
        cursor += 2;
        continue;
      }
      break;
    }
    if (depth === 0 && (isPunct(token, ';') || isPunct(token, '}'))) {
      break;
    }
    if (isOpeningPunct(token)) {
      depth += 1;
    } else if (isClosingPunct(token)) {
      if (depth === 0) {
        break;
      }
      depth -= 1;
    }
    expression.push(token);
    cursor += 1;
  }
  const nextIndex = isPunct(tokens[cursor], ':') ? cursor + 1 : cursor;
  return { expression, nextIndex };
}

type BraceKind = 'switch' | 'select' | 'func' | 'type' | 'literal' | 'other';

function classifyBrace(tokens: GoToken[], braceIndex: number): BraceKind {
  const before = tokens[braceIndex - 1];
  if (isIdentifierToken(before, 'struct') || isIdentifierToken(before, 'interface')) {
    return 'type';
  }
  const header: GoToken[] = [];
  for (let index = braceIndex - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (!token) {
      break;
    }
    if (isPunct(token, ';') || isPunct(token, '{') || isPunct(token, '}')) {
      break;
    }
    header.unshift(token);
    if (header.length >= 64) {
      break;
    }
  }
  if (header.length === 0) {
    return 'other';
  }
  const hasIdentifier = (value: string): boolean =>
    header.some((token) => isIdentifierToken(token, value));
  if (hasIdentifier('switch')) {
    return 'switch';
  }
  if (hasIdentifier('select')) {
    return 'select';
  }
  if (hasIdentifier('func')) {
    return 'func';
  }
  let segmentStart = 0;
  for (let index = 0; index < header.length; index += 1) {
    if (isPunct(header[index], ':') && !isPunct(header[index + 1], '=')) {
      segmentStart = index + 1;
    }
  }
  const segment = header.slice(segmentStart);
  const first = segment[0];
  if (
    isIdentifierToken(first, 'if') ||
    isIdentifierToken(first, 'for') ||
    isIdentifierToken(first, 'else')
  ) {
    return 'other';
  }
  if (isIdentifierToken(first, 'type')) {
    return 'type';
  }
  if (isIdentifierToken(first, 'return')) {
    return 'literal';
  }
  if (header.some((token) => isPunct(token, '='))) {
    return 'literal';
  }
  const typeLike = segment.every(
    (token) =>
      token.kind === 'identifier' ||
      token.kind === 'number' ||
      (token.kind === 'punct' &&
        (token.value === '.' ||
          token.value === '*' ||
          token.value === '[' ||
          token.value === ']' ||
          token.value === ',')),
  );
  if (typeLike) {
    return 'literal';
  }
  return 'other';
}

interface Frame {
  bracket: string;
  braceKind: BraceKind | null;
}

function popMatchingFrame(stack: Frame[], closing: string): void {
  const expected = closing === ')' ? '(' : closing === ']' ? '[' : '{';
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    if (stack[index]?.bracket === expected) {
      stack.length = index;
      return;
    }
  }
}

function registerKeyToken(collisions: Map<string, string>, token: GoToken): void {
  if (token.kind === 'string' || token.kind === 'rawString') {
    addCollision(collisions, `key:string:${token.value}`, token.value);
    return;
  }
  if (token.kind === 'rune') {
    addCollision(collisions, `key:rune:${token.value}`, token.value);
    return;
  }
  if (token.kind === 'number') {
    addCollision(collisions, `key:number:${token.value}`, token.value);
    return;
  }
  addCollision(collisions, `key:identifier:${token.value}`, token.value);
}

function isTerminatorAfter(tokens: GoToken[], index: number): boolean {
  const token = tokens[index];
  return token === undefined || isPunct(token, ';') || token.newlineBefore;
}

function canEndExpression(token: GoToken | undefined): boolean {
  if (!token) {
    return false;
  }
  if (token.kind !== 'punct') {
    return true;
  }
  return (
    token.value === ')' ||
    token.value === ']' ||
    token.value === '}' ||
    token.value === '++' ||
    token.value === '--'
  );
}

function scanKeyExpression(tokens: GoToken[], start: number): GoToken[] | null {
  const first = tokens[start];
  if (
    !first ||
    isPunct(first, ':') ||
    isPunct(first, ';') ||
    isPunct(first, ',') ||
    isClosingPunct(first)
  ) {
    return null;
  }
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      return null;
    }
    if (depth === 0 && index > start && isPunct(token, ':')) {
      if (isPunct(tokens[index + 1], '=')) {
        return null;
      }
      return tokens.slice(start, index);
    }
    if (depth === 0 && index > start) {
      if (
        isPunct(token, ';') ||
        isIdentifierToken(token, 'case') ||
        isIdentifierToken(token, 'default') ||
        isClosingPunct(token) ||
        (token.newlineBefore && canEndExpression(tokens[index - 1]))
      ) {
        return null;
      }
    }
    if (isOpeningPunct(token)) {
      depth += 1;
    } else if (isClosingPunct(token)) {
      depth -= 1;
    }
  }
  return null;
}

function registerKeyExpression(collisions: Map<string, string>, expression: GoToken[]): void {
  const first = expression[0];
  if (!first) {
    return;
  }
  if (
    expression.length === 1 &&
    (first.kind === 'identifier' ||
      first.kind === 'string' ||
      first.kind === 'rawString' ||
      first.kind === 'rune' ||
      first.kind === 'number')
  ) {
    registerKeyToken(collisions, first);
    return;
  }
  addCollision(collisions, `key-expr:${expressionKey(expression)}`, formatExpression(expression));
}

interface FragmentCaseInfo {
  startsWithCaseClause: boolean;
  hasCaseClause: boolean;
  hasContentBeforeFirstCaseClause: boolean;
  endsWithFallthrough: boolean;
}

function isCaseClauseToken(tokens: GoToken[], index: number): boolean {
  if (isIdentifierToken(tokens[index], 'case')) {
    return true;
  }
  return (
    isIdentifierToken(tokens[index], 'default') &&
    isPunct(tokens[index + 1], ':') &&
    !isPunct(tokens[index + 2], '=')
  );
}

function fragmentCaseInfo(tokens: GoToken[]): FragmentCaseInfo {
  const depthsBefore: number[] = [];
  let depth = 0;
  let hasCaseClause = false;
  let hasContentBeforeFirstCaseClause = false;
  let seenCaseClause = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    depthsBefore.push(depth);
    if (!token) {
      continue;
    }
    const clause = depth === 0 && isCaseClauseToken(tokens, index);
    if (isCaseClauseToken(tokens, index)) {
      hasCaseClause = true;
    }
    if (clause) {
      seenCaseClause = true;
    } else if (!seenCaseClause && depth === 0 && !isPunct(token, ';')) {
      hasContentBeforeFirstCaseClause = true;
    }
    if (isOpeningPunct(token)) {
      depth += 1;
    } else if (isClosingPunct(token)) {
      depth -= 1;
    }
  }
  let first = 0;
  while (first < tokens.length && isPunct(tokens[first], ';')) {
    first += 1;
  }
  let last = tokens.length - 1;
  while (last >= 0 && isPunct(tokens[last], ';')) {
    last -= 1;
  }
  return {
    startsWithCaseClause: first < tokens.length && isCaseClauseToken(tokens, first),
    hasCaseClause,
    hasContentBeforeFirstCaseClause,
    endsWithFallthrough:
      last >= 0 &&
      isIdentifierToken(tokens[last], 'fallthrough') &&
      (depthsBefore[last] ?? 0) === 0,
  };
}

function fragmentStatementLines(lines: string[]): Set<string> {
  const result = new Set<string>();
  let depth = 0;
  let inBlockComment = false;
  let inRawString = false;
  let inCaseBody = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const depthAtStart = depth;
    const startsInCommentOrRawString = inBlockComment || inRawString;
    const caseBodyAtStart = inCaseBody;
    let code = '';
    let index = 0;
    while (index < line.length) {
      const ch = charAt(line, index);
      const next = charAt(line, index + 1);
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          index += 2;
        } else {
          index += 1;
        }
        continue;
      }
      if (inRawString) {
        if (ch === '`') {
          inRawString = false;
          code += ch;
        }
        index += 1;
        continue;
      }
      if (ch === '/' && next === '/') {
        break;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        code += ' ';
        index += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        code += ch;
        index += 1;
        while (index < line.length) {
          const current = charAt(line, index);
          code += current;
          index += 1;
          if (current === '\\') {
            const escaped = charAt(line, index);
            if (escaped !== '') {
              code += escaped;
              index += 1;
            }
          } else if (current === ch) {
            break;
          }
        }
        continue;
      }
      if (ch === '`') {
        inRawString = true;
        code += ch;
        index += 1;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
      }
      code += ch;
      index += 1;
    }

    const codeTrimmed = code.trim();
    const isCaseClauseLine =
      !startsInCommentOrRawString && depthAtStart === 0 && /^(?:case|default)\b/.test(trimmed);
    const depthAtEnd = depth;
    if (depth < 0) {
      depth = 0;
      inCaseBody = false;
    } else if (isCaseClauseLine) {
      inCaseBody = true;
    }
    if (
      startsInCommentOrRawString ||
      caseBodyAtStart ||
      isCaseClauseLine ||
      depthAtStart !== 0 ||
      depthAtEnd !== 0 ||
      codeTrimmed === '' ||
      !/[A-Za-z0-9_"'`]/.test(codeTrimmed) ||
      '.,:;)]}'.includes(codeTrimmed[0] ?? '')
    ) {
      continue;
    }
    if (codeTrimmed.endsWith('++') || codeTrimmed.endsWith('--')) {
      result.add(trimmed);
      continue;
    }
    const last = codeTrimmed[codeTrimmed.length - 1] ?? '';
    if (!'([{:=.+-*/%<>&|^!'.includes(last)) {
      result.add(trimmed);
    }
  }
  return result;
}

export function goHasDuplicateFragmentStatement(
  ours: GoSideAnalysis,
  theirs: GoSideAnalysis,
): boolean {
  const oursLines = ours.fragmentStatementLines;
  const theirsLines = theirs.fragmentStatementLines;
  if (!oursLines || !theirsLines) {
    return false;
  }
  return [...theirsLines].some((line) => oursLines.has(line));
}

export function goHasCaseOrderHazard(ours: GoSideAnalysis, theirs: GoSideAnalysis): boolean {
  const looseAgainstCase =
    (ours.startsWithCaseClause && theirs.hasContentBeforeFirstCaseClause) ||
    (theirs.startsWithCaseClause && ours.hasContentBeforeFirstCaseClause);
  const fallthroughIntoCase =
    (ours.endsWithFallthrough && theirs.hasCaseClause) ||
    (theirs.endsWithFallthrough && ours.hasCaseClause);
  return Boolean(looseAgainstCase || fallthroughIntoCase);
}

export function analyzeGoSide(lines: string[]): GoSideAnalysis {
  const { tokens, lexicalBalanced } = lexGo(lines.join('\n'));
  const balanced = lexicalBalanced && bracketsBalanced(tokens);
  const collisions = new Map<string, string>();
  const stack: Frame[] = [];
  let index = 0;
  let inFragmentCaseBody = false;

  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) {
      index += 1;
      continue;
    }

    if (token.kind === 'punct' && isOpeningPunct(token)) {
      const preSingleBraceKind =
        stack.length === 1 && stack[0]?.bracket === '{' ? (stack[0]?.braceKind ?? null) : null;
      const preInKeyScope =
        stack.length === 0 ||
        preSingleBraceKind === 'literal' ||
        preSingleBraceKind === 'switch' ||
        preSingleBraceKind === 'select' ||
        preSingleBraceKind === 'type';
      if (
        preInKeyScope &&
        !(stack.length === 0 && inFragmentCaseBody) &&
        isEntryStart(tokens, index)
      ) {
        const keyExpression = scanKeyExpression(tokens, index);
        if (keyExpression !== null && keyExpression.length > 0) {
          registerKeyExpression(collisions, keyExpression);
        }
      }
      if (token.value === '{') {
        stack.push({ bracket: '{', braceKind: classifyBrace(tokens, index) });
      } else {
        stack.push({ bracket: token.value, braceKind: null });
      }
      index += 1;
      continue;
    }
    if (token.kind === 'punct' && isClosingPunct(token)) {
      if (token.value === '}' && stack.length === 0) {
        inFragmentCaseBody = false;
      }
      popMatchingFrame(stack, token.value);
      index += 1;
      continue;
    }

    const fragmentLevel = stack.length === 0;
    const singleBraceKind =
      stack.length === 1 && stack[0]?.bracket === '{' ? (stack[0]?.braceKind ?? null) : null;
    const entryStart = isEntryStart(tokens, index);

    if (
      fragmentLevel &&
      isIdentifierToken(token) &&
      DECLARATION_KEYWORDS.has(token.value) &&
      isDeclarationStart(tokens, index)
    ) {
      if (token.value === 'import') {
        if (isPunct(tokens[index + 1], '(')) {
          index = parseImportGroup(tokens, index + 1, collisions);
        } else if (isStringToken(tokens[index + 1])) {
          const pathToken = tokens[index + 1];
          if (pathToken) {
            registerImport(collisions, null, pathToken);
          }
          index += 2;
        } else if (
          (isIdentifierToken(tokens[index + 1]) || isPunct(tokens[index + 1], '.')) &&
          isStringToken(tokens[index + 2])
        ) {
          const alias = tokens[index + 1];
          const pathToken = tokens[index + 2];
          if (alias && pathToken) {
            registerImport(collisions, alias.value, pathToken);
          }
          index += 3;
        } else {
          index += 1;
        }
        continue;
      }
      if (token.value === 'func') {
        const following = tokens[index + 1];
        if (isIdentifierToken(following) && following !== undefined) {
          registerDeclaration(collisions, following.value);
          index += 2;
        } else if (isPunct(following, '(')) {
          const afterReceiver = findClosingIndex(tokens, index + 1) + 1;
          const methodName = tokens[afterReceiver];
          if (isIdentifierToken(methodName) && methodName !== undefined) {
            registerDeclaration(collisions, methodName.value);
            index = afterReceiver + 1;
          } else {
            index = afterReceiver;
          }
        } else {
          index += 1;
        }
        continue;
      }
      if (token.value === 'type') {
        if (isPunct(tokens[index + 1], '(')) {
          index = parseGroupedDeclarations(tokens, index + 1, 'type', collisions);
        } else {
          const nameToken = tokens[index + 1];
          if (isIdentifierToken(nameToken) && nameToken !== undefined) {
            registerDeclaration(collisions, nameToken.value);
          }
          index += 1;
        }
        continue;
      }
      // const / var
      if (isPunct(tokens[index + 1], '(')) {
        index = parseGroupedDeclarations(
          tokens,
          index + 1,
          token.value === 'const' ? 'const' : 'var',
          collisions,
        );
      } else {
        const list = readNameList(tokens, index + 1);
        if (list !== null) {
          for (const name of list.names) {
            registerDeclaration(collisions, name);
          }
          index = list.endIndex;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (
      isIdentifierToken(token, 'case') &&
      (fragmentLevel || singleBraceKind === 'switch' || singleBraceKind === 'select')
    ) {
      const parsed = parseCaseExpression(tokens, index);
      if (parsed.expression.length > 0) {
        // Register each top-level comma-separated expression so `case 1, 2:`
        // collides with a later `case 2:` from the other side.
        const segments: GoToken[][] = [];
        let segment: GoToken[] = [];
        let segmentDepth = 0;
        for (const expressionToken of parsed.expression) {
          if (segmentDepth === 0 && isPunct(expressionToken, ',')) {
            segments.push(segment);
            segment = [];
            continue;
          }
          if (isOpeningPunct(expressionToken)) {
            segmentDepth += 1;
          } else if (isClosingPunct(expressionToken) && segmentDepth > 0) {
            segmentDepth -= 1;
          }
          segment.push(expressionToken);
        }
        segments.push(segment);
        for (const part of segments) {
          if (part.length > 0) {
            addCollision(collisions, `case:${expressionKey(part)}`, formatExpression(part));
          }
        }
      }
      if (fragmentLevel) {
        inFragmentCaseBody = true;
      }
      index = parsed.nextIndex;
      continue;
    }

    if (
      fragmentLevel &&
      isIdentifierToken(token, 'default') &&
      isPunct(tokens[index + 1], ':') &&
      !isPunct(tokens[index + 2], '=')
    ) {
      // Go allows only one default clause per switch/select.
      addCollision(collisions, 'case:identifier:default', 'default');
      inFragmentCaseBody = true;
      index += 2;
      continue;
    }

    if (fragmentLevel && entryStart && !inFragmentCaseBody) {
      // Bare import spec: a lone string, or alias/dot followed by a string.
      if (isStringToken(token) && isTerminatorAfter(tokens, index + 1)) {
        registerImport(collisions, null, token);
        index += 1;
        continue;
      }
      if (
        (isIdentifierToken(token) || isPunct(token, '.')) &&
        isStringToken(tokens[index + 1]) &&
        isTerminatorAfter(tokens, index + 2)
      ) {
        const pathToken = tokens[index + 1];
        if (pathToken) {
          registerImport(collisions, token.value, pathToken);
        }
        index += 2;
        continue;
      }
      // Embedded field: `pkg.Type` or `*pkg.Type` on its own line.
      if (
        isIdentifierToken(token) &&
        token !== undefined &&
        isPunct(tokens[index + 1], '.') &&
        isIdentifierToken(tokens[index + 2]) &&
        isTerminatorAfter(tokens, index + 3)
      ) {
        const second = tokens[index + 2];
        if (second) {
          // An embedded `pkg.Type` field is named after the type alone.
          registerField(collisions, second.value);
        }
        index += 3;
        continue;
      }
      if (isPunct(token, '*') && isIdentifierToken(tokens[index + 1])) {
        const embedded = tokens[index + 1];
        if (embedded && isTerminatorAfter(tokens, index + 2)) {
          registerField(collisions, embedded.value);
          index += 2;
          continue;
        }
        if (
          embedded &&
          isPunct(tokens[index + 2], '.') &&
          isIdentifierToken(tokens[index + 3]) &&
          isTerminatorAfter(tokens, index + 4)
        ) {
          const second = tokens[index + 3];
          if (second) {
            registerField(collisions, second.value);
          }
          index += 4;
          continue;
        }
      }
    }

    const inKeyScope =
      fragmentLevel ||
      singleBraceKind === 'literal' ||
      singleBraceKind === 'switch' ||
      singleBraceKind === 'select' ||
      singleBraceKind === 'type';
    if (
      inKeyScope &&
      entryStart &&
      !(fragmentLevel && inFragmentCaseBody) &&
      !(token.kind === 'identifier' && GO_KEYWORDS.has(token.value))
    ) {
      const keyExpression = scanKeyExpression(tokens, index);
      if (keyExpression !== null && keyExpression.length > 0) {
        registerKeyExpression(collisions, keyExpression);
        index += 1;
        continue;
      }
    }

    if (
      fragmentLevel &&
      entryStart &&
      !inFragmentCaseBody &&
      isIdentifierToken(token) &&
      token !== undefined
    ) {
      const list = readNameList(tokens, index);
      if (list !== null) {
        const after = tokens[list.endIndex];
        // Interface method signature with results: `Release() error`. A call
        // statement cannot be followed by a bare result type, so this pattern
        // is a declaration rather than a call. Without results, `Close()` is
        // ambiguous with a call, so it shares the declaration namespace too:
        // paired with `Close() error` the insertion point is an interface.
        if (list.names.length === 1 && isPunct(after, '(')) {
          const closeIndex = findClosingIndex(tokens, list.endIndex);
          if (
            isTypeStartAt(tokens, closeIndex + 1) ||
            isPunct(tokens[closeIndex + 1], '(') ||
            isTerminatorAfter(tokens, closeIndex + 1)
          ) {
            registerDeclaration(collisions, list.names[0] ?? '');
            index = list.endIndex;
            continue;
          }
        }
        if (isPunct(after, ':') && isPunct(tokens[list.endIndex + 1], '=')) {
          for (const name of list.names) {
            registerDeclaration(collisions, name);
          }
          index = list.endIndex;
          continue;
        }
        if (isPunct(after, '=') && !isPunct(tokens[list.endIndex + 1], '=')) {
          for (const name of list.names) {
            registerDeclaration(collisions, name);
          }
          index = list.endIndex;
          continue;
        }
        if (isTypeStartAt(tokens, list.endIndex)) {
          for (const name of list.names) {
            registerField(collisions, name);
          }
          index = list.endIndex;
          continue;
        }
        if (isTerminatorAfter(tokens, list.endIndex)) {
          for (const name of list.names) {
            registerField(collisions, name);
          }
          index = list.endIndex;
          continue;
        }
      }
    }

    index += 1;
  }

  const caseInfo = fragmentCaseInfo(tokens);
  return {
    balanced,
    collisions,
    fragmentStatementLines: fragmentStatementLines(lines),
    startsWithCaseClause: caseInfo.startsWithCaseClause,
    hasCaseClause: caseInfo.hasCaseClause,
    hasContentBeforeFirstCaseClause: caseInfo.hasContentBeforeFirstCaseClause,
    endsWithFallthrough: caseInfo.endsWithFallthrough,
  };
}

export function goConflictingNames(ours: GoSideAnalysis, theirs: GoSideAnalysis): string[] {
  const names = new Set<string>();
  for (const [key, display] of ours.collisions) {
    if (theirs.collisions.has(key)) {
      names.add(display);
    }
  }
  return [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}
