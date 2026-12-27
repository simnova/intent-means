/**
 * Shared diff3 parsing for combining independent insertions.
 *
 * Pure types and helpers used by both the code and JSON combiners, kept
 * separate so neither combiner needs to import from the other.
 */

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

export function joinContent(lines: string[], trailingNewline: boolean): string {
  const text = lines.join('\n');
  return trailingNewline && lines.length > 0 ? `${text}\n` : text;
}

export function stripTrailingCarriageReturn(line: string): string {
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

export function hasNonBlankLine(lines: string[]): boolean {
  return lines.some((line) => line.trim() !== '');
}

export function linesEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}
