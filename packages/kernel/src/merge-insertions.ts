/**
 * Opt-in combining of independent insertions from two parallel branches.
 *
 * This module is pure: it parses diff3 conflict text and decides, per
 * conflict section, whether both sides can be kept. It never runs git and
 * never resolves a section it cannot prove is an independent insertion:
 * sections with a non-empty base, duplicate declarations, duplicate
 * declaration/statement lines, duplicate exported names (for example in a
 * barrel re-export list), or unbalanced brackets/strings are left
 * conflicted, markers intact.
 */

import {
  analyzeGoSide,
  goConflictingNames,
  goHasCaseOrderHazard,
  goHasDuplicateFragmentStatement,
  isGoMergeInsertionsPath,
} from './merge-insertions-go.js';

export type CombineOrder = 'auto' | 'ours-first' | 'theirs-first';

export type CombineReason =
  | 'identical'
  | 'independent-insertions'
  | 'base-non-empty'
  | 'empty-side'
  | 'duplicate-declaration'
  | 'conflicting-names'
  | 'unbalanced'
  | 'unsupported-file-type'
  | 'missing-base'
  | 'malformed-conflict';

export interface CombineInsertionsOptions {
  order?: CombineOrder;
  filePath?: string;
}

export interface ParsedConflictSection {
  index: number;
  startLine: number;
  endLine: number;
  oursLabel: string;
  baseLabel: string | null;
  theirsLabel: string;
  hasBase: boolean;
  complete: boolean;
  ours: string[];
  theirs: string[];
  base: string[];
}

export interface ParseDiff3Result {
  lines: string[];
  trailingNewline: boolean;
  sections: ParsedConflictSection[];
}

export interface CombinedSectionResult {
  index: number;
  startLine: number;
  endLine: number;
  resolved: boolean;
  reason: CombineReason;
  ours: string[];
  theirs: string[];
  base: string[];
  conflictingNames: string[];
}

export interface CombineInsertionsResult {
  content: string;
  changed: boolean;
  hasConflicts: boolean;
  sections: CombinedSectionResult[];
  sectionsResolved: number;
  sectionsUnresolved: number;
}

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
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  return SUPPORTED_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

interface SplitContent {
  lines: string[];
  trailingNewline: boolean;
}

function splitContent(content: string): SplitContent {
  if (content === '') {
    return { lines: [], trailingNewline: false };
  }
  const trailingNewline = content.endsWith('\n');
  const lines = content.split('\n');
  if (trailingNewline) {
    lines.pop();
  }
  return { lines, trailingNewline };
}

function joinContent(lines: string[], trailingNewline: boolean): string {
  const text = lines.join('\n');
  return trailingNewline && lines.length > 0 ? `${text}\n` : text;
}

function stripTrailingCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

const OURS_MARKER = /^<{7}(?:\s(.*))?$/;
const BASE_MARKER = /^\|{7}(?:\s(.*))?$/;
const THEIRS_MARKER = /^>{7}(?:\s(.*))?$/;
const SEPARATOR_MARKER = /^={7}\s*$/;

function markerLabel(match: RegExpExecArray | null): string {
  return (match?.[1] ?? '').trim();
}

export function parseDiff3Conflicts(content: string): ParseDiff3Result {
  const { lines, trailingNewline } = splitContent(content);
  const sections: ParsedConflictSection[] = [];
  let current: ParsedConflictSection | null = null;
  let state: 'outside' | 'ours' | 'base' | 'theirs' = 'outside';

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    const line = stripTrailingCarriageReturn(rawLine);
    const lineNumber = index + 1;

    if (state === 'outside') {
      const oursMatch = OURS_MARKER.exec(line);
      if (oursMatch) {
        current = {
          index: sections.length,
          startLine: lineNumber,
          endLine: lineNumber,
          oursLabel: markerLabel(oursMatch),
          baseLabel: null,
          theirsLabel: '',
          hasBase: false,
          complete: false,
          ours: [],
          theirs: [],
          base: [],
        };
        state = 'ours';
      }
      continue;
    }

    if (current === null) {
      state = 'outside';
      continue;
    }

    if (state === 'ours') {
      const baseMatch = BASE_MARKER.exec(line);
      if (baseMatch) {
        current.hasBase = true;
        current.baseLabel = markerLabel(baseMatch);
        state = 'base';
      } else if (SEPARATOR_MARKER.test(line)) {
        state = 'theirs';
      } else {
        current.ours.push(rawLine);
      }
      continue;
    }

    if (state === 'base') {
      if (SEPARATOR_MARKER.test(line)) {
        state = 'theirs';
      } else {
        current.base.push(rawLine);
      }
      continue;
    }

    const theirsMatch = THEIRS_MARKER.exec(line);
    if (theirsMatch) {
      current.theirsLabel = markerLabel(theirsMatch);
      current.endLine = lineNumber;
      current.complete = true;
      sections.push(current);
      current = null;
      state = 'outside';
    } else {
      current.theirs.push(rawLine);
    }
  }

  if (current !== null) {
    current.endLine = lines.length;
    sections.push(current);
  }

  return { lines, trailingNewline, sections };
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

function addVariableNamesFromLine(rawLine: string, names: Set<string>): void {
  const line = rawLine.trimStart();
  const declaration = /^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+/.exec(line);
  if (!declaration) {
    return;
  }
  const rest = line.slice(declaration[0].length);
  // Destructured bindings are not declarations for duplicate purposes:
  // `const { a, b } = ...` must not register a or b.
  if (rest.startsWith('{') || rest.startsWith('[')) {
    return;
  }
  const declarator = new RegExp(`(?:^|,)\\s*(${IDENTIFIER})\\s*(?::[^=,;]+)?=(?![=>])`, 'g');
  for (const match of rest.matchAll(declarator)) {
    addName(names, match[1]);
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

function extractExportedNames(lines: string[]): Set<string> {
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
  // An exported declaration also exports its declared name, so it collides
  // with a re-export of that name from the other side. (`export default`
  // exports only `default`, even when the declaration itself is named.)
  // Identical exported declarations on both sides are still reported by
  // the declared-name scan first, as duplicate declarations.
  const lineExport = `(?:^|\\n)[ \\t]*export`;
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
    new RegExp(
      `${lineExport}(?:\\s+declare)*\\s+(?:const|let|var)\\s+(?!enum\\s)(${IDENTIFIER})`,
      'g',
    ),
  ];
  for (const pattern of declarationPatterns) {
    for (const match of text.matchAll(pattern)) {
      addName(names, match[1]);
    }
  }
  if (/(?:^|\n)[ \t]*export\s+default\b/.test(text)) {
    names.add('default');
  }
  return names;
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

  for (const line of lines) {
    addVariableNamesFromLine(line, names);
    addMemberNameFromLine(line, names);
  }

  return names;
}

function hasNonBlankLine(lines: string[]): boolean {
  return lines.some((line) => line.trim() !== '');
}

function linesEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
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

function duplicateLineIntersection(ours: string[], theirs: string[]): boolean {
  const blockingLines = (lines: string[]): Set<string> => {
    const normalized = new Set<string>();
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed !== '' && isBlockingDuplicateLine(trimmed)) {
        normalized.add(trimmed);
      }
    }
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
    const conflictingNames = [...theirsNames].filter((name) => oursNames.has(name)).sort();
    if (conflictingNames.length > 0) {
      return unresolved('duplicate-declaration', conflictingNames);
    }
    // Exported names are tracked separately from declared names: an alias
    // registers only the name it exports, so `foo as alpha` and
    // `foo as beta` can coexist while `foo as shared` and `bar as shared`
    // cannot. Checking this before the duplicate-line scan also gives
    // barrel collisions their specific reason when the colliding export
    // line happens to be identical on both sides.
    const oursExportedNames = extractExportedNames(section.ours);
    const theirsExportedNames = extractExportedNames(section.theirs);
    const conflictingExportedNames = [...theirsExportedNames]
      .filter((name) => oursExportedNames.has(name))
      .sort();
    if (conflictingExportedNames.length > 0) {
      return unresolved('conflicting-names', conflictingExportedNames);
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
