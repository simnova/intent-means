/**
 * Opt-in combining of independent insertions from two parallel branches.
 *
 * This module is pure: it parses diff3 conflict text and decides, per
 * conflict section, whether both sides can be kept. It never runs git and
 * never resolves a section it cannot prove is an independent insertion:
 * sections with a non-empty base, duplicate declarations, duplicate
 * declaration/statement lines, duplicate exported names (for example in a
 * barrel re-export list), or unbalanced brackets/strings are left
 * conflicted, markers intact. JSON files are dispatched to the JSON
 * combiner, which is all-or-nothing.
 */

import {
  type CombinedSectionResult,
  type CombineInsertionsOptions,
  type CombineInsertionsResult,
  type CombineOrder,
  type CombineReason,
  hasNonBlankLine,
  joinContent,
  linesEqual,
  type ParseDiff3Result,
  type ParsedConflictSection,
  parseDiff3Conflicts,
} from './merge-insertions-diff3.js';
import {
  extractExportedVariableNames,
  isRegexStart,
  skipRegex,
} from './merge-insertions-exports.js';
import {
  analyzeGoSide,
  goConflictingNames,
  goHasCaseOrderHazard,
  goHasDuplicateFragmentStatement,
  isGoMergeInsertionsPath,
} from './merge-insertions-go.js';
import { combineJsonDiff3Insertions, isJsonMergeInsertionsPath } from './merge-insertions-json.js';

export {
  type CombinedSectionResult,
  type CombineInsertionsOptions,
  type CombineInsertionsResult,
  type CombineOrder,
  type CombineReason,
  type ParseDiff3Result,
  type ParsedConflictSection,
  parseDiff3Conflicts,
};

const SUPPORTED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.cts',
  '.mjs',
  '.cjs',
  '.go',
]);

export function isSupportedMergeInsertionsPath(filePath: string): boolean {
  if (isJsonMergeInsertionsPath(filePath)) {
    return true;
  }
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  return SUPPORTED_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

const IDENTIFIER = '[A-Za-z_$][A-Za-z0-9_$]*';
const IDENTIFIER_AT_START = new RegExp(`^(${IDENTIFIER})`);

function addName(names: Set<string>, name: string | undefined): void {
  if (name === undefined) {
    return;
  }
  const trimmed = name.trim();
  if (new RegExp(`^${IDENTIFIER}$`).test(trimmed)) {
    names.add(trimmed);
  }
}

function addImportClauseNames(clause: string, names: Set<string>): void {
  const namespaceMatch = new RegExp(`\\*\\s+as\\s+(${IDENTIFIER})`).exec(clause);
  if (namespaceMatch) {
    addName(names, namespaceMatch[1]);
  }

  const braceStart = clause.indexOf('{');
  const braceEnd = clause.lastIndexOf('}');
  const beforeBrace = braceStart >= 0 ? clause.slice(0, braceStart) : clause;
  const head = beforeBrace
    .replace(new RegExp(`\\*\\s+as\\s+${IDENTIFIER}`), '')
    .replace(/,+\s*$/, '')
    .trim()
    .replace(/^type\s+/, '')
    .trim();
  const defaultMatch = IDENTIFIER_AT_START.exec(head);
  if (defaultMatch && defaultMatch[1] !== 'type') {
    addName(names, defaultMatch[1]);
  }

  if (braceStart >= 0 && braceEnd > braceStart) {
    const inner = clause.slice(braceStart + 1, braceEnd);
    for (const rawSpecifier of inner.split(',')) {
      let specifier = rawSpecifier.trim();
      if (specifier === '') {
        continue;
      }
      specifier = specifier.replace(/^type\s+(?=[A-Za-z_$])/, '').trim();
      const parts = specifier.split(/\s+as\s+/);
      const local = (parts.length > 1 ? parts[parts.length - 1] : parts[0]) ?? '';
      const localMatch = IDENTIFIER_AT_START.exec(local.trim().replace(/^type\s+/, ''));
      addName(names, localMatch?.[1]);
    }
  }
}

function addImportNames(text: string, names: Set<string>): void {
  const importFrom = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s*['"][^'"]+['"]/g;
  for (const match of text.matchAll(importFrom)) {
    addImportClauseNames(match[1] ?? '', names);
  }
  const importEquals = new RegExp(`\\bimport\\s+(${IDENTIFIER})\\s*=`, 'g');
  for (const match of text.matchAll(importEquals)) {
    addName(names, match[1]);
  }
}

interface BindingPatternResult {
  next: number;
  ok: boolean;
}

function skipBindingWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && /\s/.test(text[index] ?? '')) {
    index += 1;
  }
  return index;
}

function readBindingIdentifier(text: string, start: number): { name: string; next: number } | null {
  const match = IDENTIFIER_AT_START.exec(text.slice(start));
  if (match?.[1] === undefined) {
    return null;
  }
  return { name: match[1], next: start + match[1].length };
}

function isBindingNameTerminatorProblem(text: string, index: number): boolean {
  if (index >= text.length) {
    return false;
  }
  const ch = text[index] ?? '';
  return ch === '\\' || ch.charCodeAt(0) > 127;
}

function skipQuotedBindingLiteral(text: string, start: number): number {
  const quote = text[start] ?? '';
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index] ?? '';
    if (ch === '\\') {
      index += 2;
    } else if (ch === quote || ch === '\n') {
      return ch === quote ? index + 1 : index;
    } else {
      index += 1;
    }
  }
  return index;
}

function skipBindingLiteralAt(text: string, index: number): number | null {
  const ch = text[index] ?? '';
  if (ch === "'" || ch === '"') {
    return skipQuotedBindingLiteral(text, index);
  }
  if (ch === '`') {
    return skipTemplateBindingLiteral(text, index);
  }
  if (ch === '/' && isRegexStart(text, index)) {
    return skipRegex(text, index);
  }
  return null;
}

function skipTemplateBindingExpression(text: string, start: number): number {
  let depth = 1;
  let index = start;
  while (index < text.length) {
    const literal = skipBindingLiteralAt(text, index);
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

function skipTemplateBindingLiteral(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index] ?? '';
    if (ch === '\\') {
      index += 2;
    } else if (ch === '`') {
      return index + 1;
    } else if (ch === '$' && text[index + 1] === '{') {
      index = skipTemplateBindingExpression(text, index + 2);
    } else {
      index += 1;
    }
  }
  return index;
}

function skipBalancedBindingBracket(text: string, start: number): BindingPatternResult {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const literal = skipBindingLiteralAt(text, index);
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

function skipUntilBindingPatternDelimiter(text: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const literal = skipBindingLiteralAt(text, index);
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
      depth = Math.max(0, depth - 1);
    }
    index += 1;
  }
  return index;
}

function parseBindingTarget(text: string, start: number, names: Set<string>): BindingPatternResult {
  const index = skipBindingWhitespace(text, start);
  if (index >= text.length) {
    return { next: index, ok: false };
  }
  const ch = text[index] ?? '';
  if (ch === '{') {
    return parseObjectBindingPattern(text, index, names);
  }
  if (ch === '[') {
    return parseArrayBindingPattern(text, index, names);
  }
  const identifier = readBindingIdentifier(text, index);
  if (identifier === null || isBindingNameTerminatorProblem(text, identifier.next)) {
    return { next: identifier?.next ?? index, ok: false };
  }
  names.add(identifier.name);
  return { next: identifier.next, ok: true };
}

function parseObjectBindingElement(
  text: string,
  start: number,
  names: Set<string>,
): BindingPatternResult {
  const ch = text[start] ?? '';
  if (ch === "'" || ch === '"') {
    const cursor = skipBindingWhitespace(text, skipQuotedBindingLiteral(text, start));
    if (text[cursor] !== ':') {
      return { next: cursor, ok: false };
    }
    return parseBindingTarget(text, cursor + 1, names);
  }
  if (ch === '[') {
    const balanced = skipBalancedBindingBracket(text, start);
    if (!balanced.ok) {
      return balanced;
    }
    const cursor = skipBindingWhitespace(text, balanced.next);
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
    const cursor = skipBindingWhitespace(text, start + match[0].length);
    if (text[cursor] !== ':') {
      return { next: cursor, ok: false };
    }
    return parseBindingTarget(text, cursor + 1, names);
  }
  const identifier = readBindingIdentifier(text, start);
  if (identifier === null || isBindingNameTerminatorProblem(text, identifier.next)) {
    return { next: identifier?.next ?? start, ok: false };
  }
  const cursor = skipBindingWhitespace(text, identifier.next);
  if (text[cursor] === ':') {
    return parseBindingTarget(text, cursor + 1, names);
  }
  names.add(identifier.name);
  return { next: identifier.next, ok: true };
}

function parseObjectBindingPattern(
  text: string,
  start: number,
  names: Set<string>,
): BindingPatternResult {
  let index = start + 1;
  while (true) {
    index = skipBindingWhitespace(text, index);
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
    const parsed = text.startsWith('...', index)
      ? parseBindingTarget(text, index + 3, names)
      : parseObjectBindingElement(text, index, names);
    if (!parsed.ok) {
      return parsed;
    }
    index = skipBindingWhitespace(text, parsed.next);
    if (text[index] === '=') {
      index = skipUntilBindingPatternDelimiter(text, index + 1);
    }
    index = skipBindingWhitespace(text, index);
    if (index >= text.length) {
      return { next: index, ok: false };
    }
    const delimiter = text[index] ?? '';
    if (delimiter !== ',' && delimiter !== '}') {
      return { next: index, ok: false };
    }
  }
}

function parseArrayBindingPattern(
  text: string,
  start: number,
  names: Set<string>,
): BindingPatternResult {
  let index = start + 1;
  while (true) {
    index = skipBindingWhitespace(text, index);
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
    index = skipBindingWhitespace(text, parsed.next);
    if (text[index] === '=') {
      index = skipUntilBindingPatternDelimiter(text, index + 1);
    }
    index = skipBindingWhitespace(text, index);
    if (index >= text.length) {
      return { next: index, ok: false };
    }
    const delimiter = text[index] ?? '';
    if (delimiter !== ',' && delimiter !== ']') {
      return { next: index, ok: false };
    }
  }
}

function isBindingFollower(text: string, end: number): boolean {
  let cursor = end;
  while (cursor < text.length && ' \t\r'.includes(text[cursor] ?? '')) {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return true;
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
    const after = skipBindingWhitespace(text, cursor);
    if (after >= text.length) {
      return true;
    }
    const afterCh = text[after] ?? '';
    if (afterCh === ':') {
      return true;
    }
    if (afterCh === '=') {
      const next = text[after + 1] ?? '';
      return next !== '=' && next !== '>';
    }
    // Automatic semicolon insertion ends this declarator.
    return true;
  }
  return ch === ',' || ch === ';' || ch === '!' || ch === ')' || ch === ']' || ch === '}';
}

function looksLikeBindingDeclarator(text: string, start: number): boolean {
  const tentative = new Set<string>();
  const parsed = parseBindingTarget(text, start, tentative);
  if (!parsed.ok) {
    return false;
  }
  return isBindingFollower(text, parsed.next);
}

const DECLARATION_STATEMENT_KEYWORDS = new Set([
  'abstract',
  'async',
  'class',
  'const',
  'declare',
  'enum',
  'export',
  'function',
  'import',
  'interface',
  'let',
  'namespace',
  'type',
  'var',
]);

function isStatementStartAfterNewline(text: string, index: number): boolean {
  const cursor = skipBindingWhitespace(text, index + 1);
  const word = readBindingIdentifier(text, cursor);
  return word !== null && DECLARATION_STATEMENT_KEYWORDS.has(word.name);
}

interface DeclaratorTailResult {
  nextDeclarator: boolean;
  index: number;
}

function scanDeclaratorTail(text: string, start: number): DeclaratorTailResult {
  let depth = 0;
  let angleDepth = 0;
  let seenInitializer = false;
  let index = start;
  while (index < text.length) {
    const literal = skipBindingLiteralAt(text, index);
    if (literal !== null) {
      index = literal;
      continue;
    }
    const ch = text[index] ?? '';
    const previous = index > 0 ? (text[index - 1] ?? '') : '';
    if (depth === 0 && angleDepth === 0) {
      if (ch === ',') {
        const candidateStart = skipBindingWhitespace(text, index + 1);
        if (candidateStart < text.length && looksLikeBindingDeclarator(text, candidateStart)) {
          return { nextDeclarator: true, index };
        }
        index += 1;
        continue;
      }
      if (ch === ';') {
        return { nextDeclarator: false, index };
      }
      if (ch === '\n' && isStatementStartAfterNewline(text, index)) {
        return { nextDeclarator: false, index };
      }
      if (ch === '=') {
        const next = text[index + 1] ?? '';
        if (next !== '=' && next !== '>' && !'<>!'.includes(previous)) {
          seenInitializer = true;
        }
      }
    }
    if (!seenInitializer && depth === 0) {
      if (ch === '<') {
        angleDepth += 1;
      } else if (ch === '>' && angleDepth > 0 && previous !== '=') {
        angleDepth -= 1;
      }
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) {
        return { nextDeclarator: false, index };
      }
      depth -= 1;
    }
    index += 1;
  }
  return { nextDeclarator: false, index };
}

interface BindingPatternRange {
  start: number;
  end: number;
}

function parseVariableDeclaration(
  text: string,
  start: number,
  kind: string,
  names: Set<string>,
  patternRanges?: BindingPatternRange[],
): number {
  const firstWord = readBindingIdentifier(text, skipBindingWhitespace(text, start));
  if (kind === 'const' && firstWord?.name === 'enum') {
    return start;
  }
  let index = start;
  while (true) {
    const tentative = new Set<string>();
    const targetStart = skipBindingWhitespace(text, index);
    const parsed = parseBindingTarget(text, index, tentative);
    if (!parsed.ok) {
      return parsed.next;
    }
    const targetCh = text[targetStart] ?? '';
    if ((targetCh === '{' || targetCh === '[') && patternRanges !== undefined) {
      patternRanges.push({ start: targetStart, end: parsed.next });
    }
    if (!isBindingFollower(text, parsed.next)) {
      return parsed.next;
    }
    for (const name of tentative) {
      names.add(name);
    }
    const tail = scanDeclaratorTail(text, parsed.next);
    if (!tail.nextDeclarator) {
      return tail.index;
    }
    index = tail.index + 1;
  }
}

function isVariableDeclarationStart(text: string, start: number): boolean {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const beforeOnLine = text.slice(lineStart, start);
  if (/^[ \t\r]*$/.test(beforeOnLine)) {
    return true;
  }
  let cursor = start - 1;
  while (cursor >= lineStart && ' \t\r'.includes(text[cursor] ?? '')) {
    cursor -= 1;
  }
  if (cursor < lineStart) {
    return true;
  }
  const ch = text[cursor] ?? '';
  if (ch === ';' || ch === '}') {
    return true;
  }
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let wordStart = cursor;
    while (wordStart >= lineStart && /[A-Za-z0-9_$]/.test(text[wordStart] ?? '')) {
      wordStart -= 1;
    }
    const word = text.slice(wordStart + 1, cursor + 1);
    return word === 'export' || word === 'declare';
  }
  return false;
}

// Only bindings at the top level of the inserted text can clash when both
// sides are kept: a `const { x } = ...` inside each side's own function body
// (brace depth above zero here) is scoped to that body. Destructured
// bindings count by the names they actually bind, and a declarator needs no
// initializer (`let a: number;`) to redeclare a name. Patterns are parsed at
// any depth so their ranges can be reported (their continuation lines are
// binding elements, not member declarations); only top-level names commit.
function addTopLevelVariableNames(
  text: string,
  names: Set<string>,
  patternRanges: BindingPatternRange[],
): void {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let index = 0;
  while (index < text.length) {
    const literal = skipBindingLiteralAt(text, index);
    if (literal !== null) {
      index = literal;
      continue;
    }
    const ch = text[index] ?? '';
    if (/[A-Za-z_$]/.test(ch)) {
      const word = readBindingIdentifier(text, index);
      if (word === null) {
        index += 1;
        continue;
      }
      if (
        (word.name === 'const' || word.name === 'let' || word.name === 'var') &&
        isVariableDeclarationStart(text, index)
      ) {
        const atTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
        index = parseVariableDeclaration(
          text,
          word.next,
          word.name,
          atTopLevel ? names : new Set<string>(),
          patternRanges,
        );
        continue;
      }
      index = word.next;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    }
    index += 1;
  }
}

const MEMBER_KEYWORDS = new Set([
  'abstract',
  'accessor',
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'declare',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'for',
  'from',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'namespace',
  'new',
  'of',
  'override',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'try',
  'type',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

const MEMBER_MODIFIERS = [
  'export',
  'default',
  'declare',
  'abstract',
  'async',
  'readonly',
  'static',
  'public',
  'private',
  'protected',
  'override',
  'accessor',
];

function addMemberNameFromLine(rawLine: string, names: Set<string>): void {
  let rest = rawLine.trimStart();
  if (rest.startsWith('//') || rest.startsWith('/*') || rest.startsWith('*')) {
    return;
  }

  const getSetMatch = new RegExp(`^(?:get|set)\\s+(${IDENTIFIER})\\s*\\(`).exec(rest);
  if (getSetMatch) {
    addName(names, getSetMatch[1]);
    return;
  }

  let strippedModifier = false;
  let changed = true;
  while (changed) {
    changed = false;
    for (const modifier of MEMBER_MODIFIERS) {
      const modifierMatch = new RegExp(`^${modifier}\\s+`).exec(rest);
      if (modifierMatch) {
        rest = rest.slice(modifierMatch[0].length).trimStart();
        strippedModifier = true;
        changed = true;
        break;
      }
    }
  }

  const quotedMatch = /^(['"])([^'"]+)\1\s*\??\s*[:(]/.exec(rest);
  if (quotedMatch) {
    const quoted = quotedMatch[2] ?? '';
    if (quoted !== '') {
      names.add(quoted);
    }
    return;
  }

  const memberMatch = new RegExp(
    `^#?(${IDENTIFIER})\\s*\\??\\s*(?:<[^>]*>)?\\s*\\??\\s*[:\\(]`,
  ).exec(rest);
  if (memberMatch) {
    const name = memberMatch[1] ?? '';
    if (!MEMBER_KEYWORDS.has(name)) {
      addName(names, name);
    }
    return;
  }

  if (strippedModifier) {
    const bareMatch = new RegExp(`^#?(${IDENTIFIER})\\b`).exec(rest);
    const name = bareMatch?.[1] ?? '';
    if (name !== '' && !MEMBER_KEYWORDS.has(name)) {
      addName(names, name);
    }
  }
}

function stripCommentsPreservingStrings(text: string): string {
  type CommentScanContext =
    'code' | 'single' | 'double' | 'template' | 'lineComment' | 'blockComment';
  const contexts: CommentScanContext[] = ['code'];
  const brackets: string[] = [];
  let result = '';
  let index = 0;

  while (index < text.length) {
    const ch = text[index] ?? '';
    const next = text[index + 1] ?? '';
    const context = contexts[contexts.length - 1] ?? 'code';

    if (context === 'lineComment') {
      if (ch === '\n') {
        contexts.pop();
        result += ch;
      }
      index += 1;
      continue;
    }
    if (context === 'blockComment') {
      if (ch === '*' && next === '/') {
        contexts.pop();
        index += 2;
      } else {
        if (ch === '\n') {
          result += ch;
        }
        index += 1;
      }
      continue;
    }
    if (context === 'single' || context === 'double') {
      result += ch;
      const quote = context === 'single' ? "'" : '"';
      if (ch === '\\' && index + 1 < text.length) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === quote || ch === '\n') {
        contexts.pop();
      }
      index += 1;
      continue;
    }
    if (context === 'template') {
      result += ch;
      if (ch === '\\' && index + 1 < text.length) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === '`') {
        contexts.pop();
      } else if (ch === '$' && next === '{') {
        result += next;
        contexts.push('code');
        brackets.push('${');
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    if (ch === '/' && next !== '/' && next !== '*' && isRegexStart(result, result.length)) {
      const end = skipRegex(text, index);
      result += text.slice(index, end);
      index = end;
      continue;
    }
    if (ch === '/' && next === '/') {
      contexts.push('lineComment');
      result += ' ';
      index += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      contexts.push('blockComment');
      result += ' ';
      index += 2;
      continue;
    }

    result += ch;
    if (ch === "'") {
      contexts.push('single');
    } else if (ch === '"') {
      contexts.push('double');
    } else if (ch === '`') {
      contexts.push('template');
    } else if (ch === '(' || ch === '[' || ch === '{') {
      brackets.push(ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const expected = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      if (brackets[brackets.length - 1] === expected) {
        brackets.pop();
      } else if (ch === '}' && brackets[brackets.length - 1] === '${') {
        brackets.pop();
        contexts.pop();
      }
    }
    index += 1;
  }

  return result;
}

function blankExportLists(text: string): string {
  return text.replace(/\bexport(?:\s+type)?\s*\{[\s\S]*?\}/g, (match) =>
    match.replace(/[^\n]/g, ' '),
  );
}

interface ExportNameToken {
  name: string;
  quoted: boolean;
  next: number;
}

function parseExportNameToken(text: string, start: number): ExportNameToken | null {
  let index = start;
  while (index < text.length && /\s/.test(text[index] ?? '')) {
    index += 1;
  }
  if (index >= text.length) {
    return null;
  }
  const ch = text[index] ?? '';
  if (ch === "'" || ch === '"') {
    let name = '';
    index += 1;
    while (index < text.length) {
      const current = text[index] ?? '';
      if (current === '\\' && index + 1 < text.length) {
        name += text[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (current === ch) {
        return { name, quoted: true, next: index + 1 };
      }
      name += current;
      index += 1;
    }
    return { name, quoted: true, next: index };
  }
  const match = IDENTIFIER_AT_START.exec(text.slice(index));
  const name = match?.[1];
  if (name === undefined) {
    return null;
  }
  return { name, quoted: false, next: index + name.length };
}

function addExportListNames(inner: string, names: Set<string>): void {
  let index = 0;
  while (index < inner.length) {
    while (index < inner.length && (inner[index] === ',' || /\s/.test(inner[index] ?? ''))) {
      index += 1;
    }
    if (index >= inner.length) {
      break;
    }
    const first = parseExportNameToken(inner, index);
    if (first === null) {
      index += 1;
      continue;
    }
    let source = first;
    let cursor = first.next;
    const peek = parseExportNameToken(inner, cursor);
    if (
      !source.quoted &&
      source.name === 'type' &&
      peek !== null &&
      (peek.quoted || peek.name !== 'as')
    ) {
      source = peek;
      cursor = peek.next;
    }
    let exportedName = source.name;
    const alias = parseExportNameToken(inner, cursor);
    if (alias !== null && !alias.quoted && alias.name === 'as') {
      const aliasTarget = parseExportNameToken(inner, alias.next);
      if (aliasTarget !== null) {
        exportedName = aliasTarget.name;
        cursor = aliasTarget.next;
      } else {
        cursor = alias.next;
      }
    }
    if (exportedName !== '') {
      names.add(exportedName);
    }
    index = cursor;
  }
}

function extractExportedNames(lines: string[]): {
  names: Set<string>;
  ambiguous: boolean;
  hasExport: boolean;
} {
  const names = new Set<string>();
  const text = stripCommentsPreservingStrings(lines.join('\n'));
  const listPattern = /\bexport(?:\s+type)?\s*\{([\s\S]*?)\}/g;
  for (const match of text.matchAll(listPattern)) {
    addExportListNames(match[1] ?? '', names);
  }
  const namespacePattern =
    /\bexport(?:\s+type)?\s*\*\s*as\s+(?:"([^"\n]+)"|'([^'\n]+)'|([A-Za-z_$][A-Za-z0-9_$]*))/g;
  for (const match of text.matchAll(namespacePattern)) {
    const exportedName = match[1] ?? match[2] ?? match[3];
    if (exportedName !== undefined && exportedName !== '') {
      names.add(exportedName);
    }
  }
  // A bare `export * from` re-exports an unknown symbol set; the '*'
  // sentinel collides with another bare wildcard on the other side.
  if (/\bexport(?:\s+type)?\s*\*\s*from\b/.test(text)) {
    names.add('*');
  }
  // An exported declaration also exports its declared name, so it collides
  // with a re-export of that name from the other side. (`export default`
  // exports only `default`, even when the declaration itself is named.)
  // Identical exported declarations on both sides are still reported by
  // the declared-name scan first, as duplicate declarations.
  const lineExport = `(?:^|[\\n;}])[ \\t]*export`;
  const declarationPatterns = [
    new RegExp(
      `${lineExport}(?:\\s+declare|\\s+async)*\\s+function\\s*\\*?\\s*(${IDENTIFIER})`,
      'g',
    ),
    new RegExp(`${lineExport}(?:\\s+declare|\\s+abstract)*\\s+class\\s+(${IDENTIFIER})`, 'g'),
    new RegExp(`${lineExport}(?:\\s+declare)?\\s+const\\s+enum\\s+(${IDENTIFIER})`, 'g'),
    new RegExp(
      `${lineExport}\\s+(?:declare\\s+)?(?:interface|type|enum|namespace)\\s+(${IDENTIFIER})`,
      'g',
    ),
  ];
  for (const pattern of declarationPatterns) {
    for (const match of text.matchAll(pattern)) {
      addName(names, match[1]);
    }
  }
  const variableNames = extractExportedVariableNames(text);
  for (const name of variableNames.names) {
    names.add(name);
  }
  const ambiguous = variableNames.ambiguous;
  if (/(?:^|[\n;}])[ \t]*export\s+default\b/.test(text)) {
    names.add('default');
  }
  return { names, ambiguous, hasExport: /\bexport\b/.test(text) };
}

function extractDeclaredNames(lines: string[]): Set<string> {
  const names = new Set<string>();
  const text = stripCommentsPreservingStrings(lines.join('\n'));
  // Names inside an export list are export specifiers, not declarations in
  // this file: a multiline `type Bar,` line must not be read as a local
  // `type Bar` declaration, and a specifier's local/source name must not
  // collide merely because both sides mention it. Blank export lists for
  // the declaration-pattern scans; their exported names are tracked
  // separately by extractExportedNames.
  const declarationText = blankExportLists(text);

  addImportNames(text, names);

  const modifierPrefix = '(?:(?:export|default|declare|abstract|async)\\s+)*';
  const declarationPatterns = [
    new RegExp(`(?:^|\\n)[ \\t]*${modifierPrefix}function\\s*\\*?\\s*(${IDENTIFIER})`, 'g'),
    new RegExp(`(?:^|\\n)[ \\t]*${modifierPrefix}class\\s+(${IDENTIFIER})`, 'g'),
    new RegExp(
      `(?:^|\\n)[ \\t]*(?:(?:export|declare)\\s+)*(?:type|interface|enum)\\s+(${IDENTIFIER})`,
      'g',
    ),
  ];
  for (const pattern of declarationPatterns) {
    for (const match of declarationText.matchAll(pattern)) {
      addName(names, match[1]);
    }
  }

  const patternRanges: BindingPatternRange[] = [];
  addTopLevelVariableNames(declarationText, names, patternRanges);

  const lineDepths = braceDepthsAtLineStarts(lines);
  let lineOffset = 0;
  lines.forEach((line, lineIndex) => {
    // A continuation line of a destructuring pattern holds binding
    // elements (`a: b,`), not member declarations, even though it starts
    // with an identifier followed by a colon. Member names also only count
    // at the top level of the inserted text: a method or statement inside
    // each side's own function or class body is scoped to that body.
    const inPattern = patternRanges.some(
      (range) => lineOffset > range.start && lineOffset < range.end,
    );
    const nested = lineDepths !== null && (lineDepths[lineIndex] ?? 0) > 0;
    if (!inPattern && !nested) {
      addMemberNameFromLine(line, names);
    }
    lineOffset += line.length + 1;
  });

  return names;
}

function isMemberDeclarationLine(trimmed: string): boolean {
  if (new RegExp(`^(?:get|set)\\s+${IDENTIFIER}\\s*\\(`).test(trimmed)) {
    return true;
  }

  let rest = trimmed;
  let changed = true;
  while (changed) {
    changed = false;
    for (const modifier of MEMBER_MODIFIERS) {
      const modifierMatch = new RegExp(`^${modifier}\\s+`).exec(rest);
      if (modifierMatch) {
        rest = rest.slice(modifierMatch[0].length).trimStart();
        changed = true;
        break;
      }
    }
  }

  if (/^(['"])[^'"]+\1\s*\??\s*[:(]/.test(rest)) {
    return true;
  }

  const memberMatch = new RegExp(
    `^#?(${IDENTIFIER})\\s*\\??\\s*(?:<[^>]*>)?\\s*\\??\\s*[:\\(]`,
  ).exec(rest);
  const name = memberMatch?.[1] ?? '';
  return name !== '' && !MEMBER_KEYWORDS.has(name);
}

function isBlockingDuplicateLine(trimmed: string): boolean {
  // Import/export clause scaffolding is not a complete declaration; the
  // bindings on the lines between it are checked by name above.
  if (/^(?:import|export)(?:\s+type)?\s*\{\s*$/.test(trimmed)) {
    return false;
  }

  // An opening destructuring line is scaffolding too: the names it binds
  // are checked by the variable scan, and identical `const {` lines with
  // disjoint bindings combine cleanly.
  if (/^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s*[{[]\s*(?:\/\/.*)?$/.test(trimmed)) {
    return false;
  }

  if (/^import\b/.test(trimmed)) {
    return true;
  }

  const modifierPrefix = '(?:(?:export|default|declare|abstract|async)\\s+)*';
  if (new RegExp(`^${modifierPrefix}(?:const|let|var|function|class)\\b`).test(trimmed)) {
    return true;
  }
  if (/^(?:(?:export|declare)\s+)*(?:type|interface|enum)\b/.test(trimmed)) {
    return true;
  }

  if (isMemberDeclarationLine(trimmed)) {
    return true;
  }

  // A complete statement starts with an identifier or keyword and ends with
  // a semicolon. Lines starting with punctuation (JSX attributes or props,
  // ternary continuations, closers) are fragments, not statements.
  return IDENTIFIER_AT_START.test(trimmed) && trimmed.endsWith(';');
}

function braceDepthsAtLineStarts(lines: string[]): number[] | null {
  const text = stripCommentsPreservingStrings(lines.join('\n'));
  const depths: number[] = [];
  let depth = 0;
  let index = 0;
  while (index < text.length) {
    depths.push(depth);
    while (index < text.length && text[index] !== '\n') {
      const literal = skipBindingLiteralAt(text, index);
      if (literal !== null) {
        const segment = text.slice(index, literal);
        const newlineCount = segment.split('\n').length - 1;
        for (let count = 0; count < newlineCount; count += 1) {
          depths.push(depth);
        }
        index = literal;
        continue;
      }
      const ch = text[index] ?? '';
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
      }
      index += 1;
    }
    index += 1;
  }
  if (text.endsWith('\n') || text.length === 0) {
    depths.push(depth);
  }
  return depths.length === lines.length ? depths : null;
}

function duplicateLineIntersection(ours: string[], theirs: string[]): boolean {
  const blockingLines = (lines: string[]): Set<string> => {
    const normalized = new Set<string>();
    // Only lines at the top level of the inserted text can duplicate each
    // other when both sides are kept; the same line inside each side's own
    // function body (for example `return x;`) is scoped to that body.
    const depths = braceDepthsAtLineStarts(lines);
    lines.forEach((line, lineIndex) => {
      if (depths !== null && (depths[lineIndex] ?? 0) > 0) {
        return;
      }
      const trimmed = line.trim();
      if (trimmed !== '' && isBlockingDuplicateLine(trimmed)) {
        normalized.add(trimmed);
      }
    });
    return normalized;
  };
  const oursLines = blockingLines(ours);
  return [...blockingLines(theirs)].some((line) => oursLines.has(line));
}

type ScanContext = 'code' | 'single' | 'double' | 'template' | 'lineComment' | 'blockComment';

function isBalancedSide(lines: string[]): boolean {
  const text = lines.join('\n');
  const contexts: ScanContext[] = ['code'];
  const brackets: string[] = [];
  let index = 0;

  while (index < text.length) {
    const ch = text[index] ?? '';
    const next = text[index + 1] ?? '';
    const context = contexts[contexts.length - 1] ?? 'code';

    if (context === 'lineComment') {
      if (ch === '\n') {
        contexts.pop();
      }
      index += 1;
      continue;
    }
    if (context === 'blockComment') {
      if (ch === '*' && next === '/') {
        contexts.pop();
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (context === 'single' || context === 'double') {
      const quote = context === 'single' ? "'" : '"';
      if (ch === '\\') {
        index += 2;
      } else if (ch === quote) {
        contexts.pop();
        index += 1;
      } else if (ch === '\n') {
        return false;
      } else {
        index += 1;
      }
      continue;
    }
    if (context === 'template') {
      if (ch === '\\') {
        index += 2;
      } else if (ch === '`') {
        contexts.pop();
        index += 1;
      } else if (ch === '$' && next === '{') {
        contexts.push('code');
        brackets.push('${');
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      contexts.push('lineComment');
      index += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      contexts.push('blockComment');
      index += 2;
      continue;
    }
    if (ch === "'") {
      contexts.push('single');
      index += 1;
      continue;
    }
    if (ch === '"') {
      contexts.push('double');
      index += 1;
      continue;
    }
    if (ch === '`') {
      contexts.push('template');
      index += 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      brackets.push(ch);
      index += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const expected = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      const top = brackets[brackets.length - 1];
      if (top === expected) {
        brackets.pop();
        index += 1;
        continue;
      }
      if (ch === '}' && top === '${') {
        brackets.pop();
        contexts.pop();
        if ((contexts[contexts.length - 1] ?? '') !== 'template') {
          return false;
        }
        index += 1;
        continue;
      }
      return false;
    }
    index += 1;
  }

  if (contexts.length === 2 && contexts[1] === 'lineComment') {
    contexts.pop();
  }
  return contexts.length === 1 && brackets.length === 0;
}

function firstNonBlankLine(lines: string[]): string | null {
  for (const line of lines) {
    if (line.trim() !== '') {
      return line;
    }
  }
  return null;
}

function compareSidesForAuto(ours: string[], theirs: string[]): number {
  const oursFirst = firstNonBlankLine(ours);
  const theirsFirst = firstNonBlankLine(theirs);
  if (oursFirst !== null && theirsFirst !== null && oursFirst !== theirsFirst) {
    return oursFirst < theirsFirst ? -1 : 1;
  }
  const sharedLength = Math.min(ours.length, theirs.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const oursLine = ours[index] ?? '';
    const theirsLine = theirs[index] ?? '';
    if (oursLine !== theirsLine) {
      return oursLine < theirsLine ? -1 : 1;
    }
  }
  if (ours.length !== theirs.length) {
    return ours.length < theirs.length ? -1 : 1;
  }
  return 0;
}

interface SectionDecision {
  resolved: boolean;
  reason: CombineReason;
  replacement: string[];
  conflictingNames: string[];
}

function decideSection(
  section: ParsedConflictSection,
  unsupported: boolean,
  order: CombineOrder,
  isGo: boolean,
): SectionDecision {
  const unresolved = (reason: CombineReason, conflictingNames: string[] = []): SectionDecision => ({
    resolved: false,
    reason,
    replacement: [],
    conflictingNames,
  });

  if (unsupported) {
    return unresolved('unsupported-file-type');
  }
  if (!section.complete) {
    return unresolved('malformed-conflict');
  }
  if (!section.hasBase) {
    return unresolved('missing-base');
  }
  if (section.base.length > 0) {
    return unresolved('base-non-empty');
  }
  if (!hasNonBlankLine(section.ours) || !hasNonBlankLine(section.theirs)) {
    return unresolved('empty-side');
  }
  if (linesEqual(section.ours, section.theirs)) {
    return {
      resolved: true,
      reason: 'identical',
      replacement: [...section.ours],
      conflictingNames: [],
    };
  }

  if (isGo) {
    const oursAnalysis = analyzeGoSide(section.ours);
    const theirsAnalysis = analyzeGoSide(section.theirs);
    const conflictingGoNames = goConflictingNames(oursAnalysis, theirsAnalysis);
    if (conflictingGoNames.length > 0) {
      return unresolved('duplicate-declaration', conflictingGoNames);
    }
    if (!oursAnalysis.balanced || !theirsAnalysis.balanced) {
      return unresolved('unbalanced');
    }
    if (
      goHasDuplicateFragmentStatement(oursAnalysis, theirsAnalysis) ||
      goHasCaseOrderHazard(oursAnalysis, theirsAnalysis)
    ) {
      return unresolved('duplicate-declaration');
    }
  } else {
    const oursNames = extractDeclaredNames(section.ours);
    const theirsNames = extractDeclaredNames(section.theirs);
    const conflictingNames = [...theirsNames]
      .filter((name) => oursNames.has(name))
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (conflictingNames.length > 0) {
      return unresolved('duplicate-declaration', conflictingNames);
    }
    // Exported names are tracked separately from declared names: an alias
    // registers only the name it exports, so `foo as alpha` and
    // `foo as beta` can coexist while `foo as shared` and `bar as shared`
    // cannot. Checking this before the duplicate-line scan also gives
    // barrel collisions their specific reason when the colliding export
    // line happens to be identical on both sides.
    const oursExported = extractExportedNames(section.ours);
    const theirsExported = extractExportedNames(section.theirs);
    const conflictingExportedNames = [...theirsExported.names]
      .filter((name) => oursExported.names.has(name))
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (conflictingExportedNames.length > 0) {
      return unresolved('conflicting-names', conflictingExportedNames);
    }
    let ambiguousNames: string[] | null = null;
    if (oursExported.ambiguous && theirsExported.ambiguous) {
      ambiguousNames = [...new Set([...oursExported.names, ...theirsExported.names])].sort(
        (left, right) => (left < right ? -1 : left > right ? 1 : 0),
      );
    } else if (oursExported.ambiguous) {
      const otherNames = new Set([...theirsExported.names, ...theirsNames]);
      if (theirsExported.hasExport || otherNames.size > 0) {
        ambiguousNames = [...otherNames].sort((left, right) =>
          left < right ? -1 : left > right ? 1 : 0,
        );
      }
    } else if (theirsExported.ambiguous) {
      const otherNames = new Set([...oursExported.names, ...oursNames]);
      if (oursExported.hasExport || otherNames.size > 0) {
        ambiguousNames = [...otherNames].sort((left, right) =>
          left < right ? -1 : left > right ? 1 : 0,
        );
      }
    }
    if (ambiguousNames !== null) {
      return unresolved('conflicting-names', ambiguousNames);
    }
    if (duplicateLineIntersection(section.ours, section.theirs)) {
      return unresolved('duplicate-declaration');
    }
    if (!isBalancedSide(section.ours) || !isBalancedSide(section.theirs)) {
      return unresolved('unbalanced');
    }
  }

  let replacement: string[];
  if (order === 'ours-first') {
    replacement = [...section.ours, ...section.theirs];
  } else if (order === 'theirs-first') {
    replacement = [...section.theirs, ...section.ours];
  } else {
    replacement =
      compareSidesForAuto(section.ours, section.theirs) <= 0
        ? [...section.ours, ...section.theirs]
        : [...section.theirs, ...section.ours];
  }

  return {
    resolved: true,
    reason: 'independent-insertions',
    replacement,
    conflictingNames: [],
  };
}

export function combineDiff3Insertions(
  content: string,
  options: CombineInsertionsOptions = {},
): CombineInsertionsResult {
  if (options.filePath !== undefined && isJsonMergeInsertionsPath(options.filePath)) {
    return combineJsonDiff3Insertions(content, options);
  }
  const order = options.order ?? 'auto';
  const unsupported =
    options.filePath !== undefined && !isSupportedMergeInsertionsPath(options.filePath);
  const isGo = options.filePath !== undefined && isGoMergeInsertionsPath(options.filePath);
  const parsed = parseDiff3Conflicts(content);
  const outputLines: string[] = [];
  const sections: CombinedSectionResult[] = [];
  let cursor = 0;

  for (const section of parsed.sections) {
    const startIndex = section.startLine - 1;
    for (let index = cursor; index < startIndex; index += 1) {
      const line = parsed.lines[index];
      if (line !== undefined) {
        outputLines.push(line);
      }
    }

    const decision = decideSection(section, unsupported, order, isGo);
    sections.push({
      index: section.index,
      startLine: section.startLine,
      endLine: section.endLine,
      resolved: decision.resolved,
      reason: decision.reason,
      ours: [...section.ours],
      theirs: [...section.theirs],
      base: [...section.base],
      conflictingNames: decision.conflictingNames,
    });

    if (decision.resolved) {
      outputLines.push(...decision.replacement);
    } else {
      for (let index = startIndex; index < section.endLine; index += 1) {
        const line = parsed.lines[index];
        if (line !== undefined) {
          outputLines.push(line);
        }
      }
    }
    cursor = section.endLine;
  }

  for (let index = cursor; index < parsed.lines.length; index += 1) {
    const line = parsed.lines[index];
    if (line !== undefined) {
      outputLines.push(line);
    }
  }

  const combinedContent = joinContent(outputLines, parsed.trailingNewline);
  const sectionsResolved = sections.filter((section) => section.resolved).length;
  return {
    content: combinedContent,
    changed: combinedContent !== content,
    hasConflicts: sections.some((section) => !section.resolved),
    sections,
    sectionsResolved,
    sectionsUnresolved: sections.length - sectionsResolved,
  };
}
