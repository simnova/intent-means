/**
 * JSON combining of independent insertions from two parallel branches.
 *
 * Pure and fail-closed: a section resolves only when both sides prove to be
 * independent object keys or array items, and the assembled file is accepted
 * only if it is valid JSON with no duplicate keys in any object. Otherwise
 * the input is returned unchanged, markers intact.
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
  type ParsedConflictSection,
  parseDiff3Conflicts,
  stripTrailingCarriageReturn,
} from './merge-insertions-diff3.js';

export function isJsonMergeInsertionsPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const lower = base.toLowerCase();
  if (lower === 'package-lock.json' || lower === 'npm-shrinkwrap.json') {
    return false;
  }
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  return base.slice(dot).toLowerCase() === '.json';
}

function endsWithComma(line: string): boolean {
  return stripTrailingCarriageReturn(line).trimEnd().endsWith(',');
}

function withTrailingComma(line: string): string {
  const hasCarriageReturn = line.endsWith('\r');
  const core = hasCarriageReturn ? line.slice(0, -1) : line;
  return `${core},${hasCarriageReturn ? '\r' : ''}`;
}

function withoutTrailingComma(line: string): string {
  const hasCarriageReturn = line.endsWith('\r');
  const core = hasCarriageReturn ? line.slice(0, -1) : line;
  const trimmed = core.trimEnd();
  const without = trimmed.endsWith(',') ? trimmed.slice(0, -1) : trimmed;
  return hasCarriageReturn ? `${without}\r` : without;
}

function ensureCommaOnLastNonBlankLine(lines: string[]): string[] {
  const result = [...lines];
  for (let index = result.length - 1; index >= 0; index -= 1) {
    const line = result[index] ?? '';
    if (line.trim() === '') {
      continue;
    }
    const hasCarriageReturn = line.endsWith('\r');
    const core = hasCarriageReturn ? line.slice(0, -1) : line;
    const trimmed = core.trimEnd();
    if (!trimmed.endsWith(',')) {
      result[index] = `${trimmed},${hasCarriageReturn ? '\r' : ''}`;
    }
    break;
  }
  return result;
}

function isAppendSide(side: string[], base: string[]): boolean {
  if (side.length <= base.length) {
    return false;
  }
  for (let index = 0; index < base.length - 1; index += 1) {
    if (side[index] !== base[index]) {
      return false;
    }
  }
  const lastBaseLine = base[base.length - 1] ?? '';
  return side[base.length - 1] === withTrailingComma(lastBaseLine);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function parseWrapped(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type Fragment = { kind: 'object'; keys: string[] } | { kind: 'array'; items: unknown[] };

function parseFragment(lines: string[]): Fragment | null {
  const text = lines.join('\n').replace(/,\s*$/, '');
  const objectParsed = parseWrapped(`{${text}}`);
  if (typeof objectParsed === 'object' && objectParsed !== null && !Array.isArray(objectParsed)) {
    return { kind: 'object', keys: Object.keys(objectParsed) };
  }
  const arrayParsed = parseWrapped(`[${text}]`);
  if (Array.isArray(arrayParsed)) {
    return { kind: 'array', items: arrayParsed };
  }
  return null;
}

function matchesFollowingLines(shared: string[], following: string[]): boolean {
  if (shared.length !== following.length) {
    return false;
  }
  for (let index = 0; index < shared.length; index += 1) {
    const sharedLine = shared[index] ?? '';
    const followingLine = following[index] ?? '';
    if (index === shared.length - 1) {
      if (withoutTrailingComma(sharedLine) !== withoutTrailingComma(followingLine)) {
        return false;
      }
    } else if (sharedLine !== followingLine) {
      return false;
    }
  }
  return true;
}

function findDuplicateKeys(text: string): string[] {
  const duplicates = new Set<string>();
  const stack: Array<Set<string> | null> = [];
  const tokenPattern = /"(?:\\[\s\S]|[^"\\])*"|[{}[\]]/g;
  for (const match of text.matchAll(tokenPattern)) {
    const token = match[0];
    if (token === '{') {
      stack.push(new Set<string>());
      continue;
    }
    if (token === '[') {
      stack.push(null);
      continue;
    }
    if (token === '}' || token === ']') {
      stack.pop();
      continue;
    }
    let index = match.index + token.length;
    while (index < text.length) {
      const ch = text[index] ?? '';
      if (!/\s/.test(ch)) {
        break;
      }
      index += 1;
    }
    if (text[index] !== ':') {
      continue;
    }
    const top = stack[stack.length - 1];
    if (!top) {
      continue;
    }
    const decoded: unknown = parseWrapped(token);
    if (typeof decoded !== 'string') {
      continue;
    }
    if (top.has(decoded)) {
      duplicates.add(decoded);
    } else {
      top.add(decoded);
    }
  }
  return [...duplicates].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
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
  allLines: string[],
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

  let prefix: string[] = [];
  let oursAdded: string[];
  let theirsAdded: string[];
  let appendShape = false;

  if (section.base.length === 0) {
    oursAdded = section.ours;
    theirsAdded = section.theirs;
  } else {
    const lastBaseLine = section.base[section.base.length - 1] ?? '';
    if (
      endsWithComma(lastBaseLine) ||
      !isAppendSide(section.ours, section.base) ||
      !isAppendSide(section.theirs, section.base)
    ) {
      return unresolved('base-non-empty');
    }
    appendShape = true;
    prefix = section.ours.slice(0, section.base.length);
    oursAdded = section.ours.slice(section.base.length);
    theirsAdded = section.theirs.slice(section.base.length);
  }

  if (!hasNonBlankLine(oursAdded) || !hasNonBlankLine(theirsAdded)) {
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

  let chosenK = 0;
  let oursFragment: Fragment | null = null;
  let theirsFragment: Fragment | null = null;

  if (appendShape) {
    oursFragment = parseFragment(oursAdded);
    theirsFragment = parseFragment(theirsAdded);
  } else {
    const available = allLines.length - section.endLine;
    for (
      let k = 0;
      k < section.ours.length && k < section.theirs.length && k <= available;
      k += 1
    ) {
      let oursVirtual: string[];
      let theirsVirtual: string[];
      if (k === 0) {
        oursVirtual = oursAdded;
        theirsVirtual = theirsAdded;
      } else {
        const shared = section.ours.slice(0, k);
        if (!linesEqual(shared, section.theirs.slice(0, k))) {
          continue;
        }
        const lastSharedLine = shared[k - 1] ?? '';
        if (!endsWithComma(lastSharedLine)) {
          continue;
        }
        const following = allLines.slice(section.endLine, section.endLine + k);
        if (!matchesFollowingLines(shared, following)) {
          continue;
        }
        oursVirtual = [...section.ours.slice(k), ...following];
        theirsVirtual = [...section.theirs.slice(k), ...following];
      }
      const oursParsed = parseFragment(oursVirtual);
      const theirsParsed = parseFragment(theirsVirtual);
      if (oursParsed !== null && theirsParsed !== null) {
        chosenK = k;
        oursFragment = oursParsed;
        theirsFragment = theirsParsed;
        break;
      }
    }
  }

  if (oursFragment === null || theirsFragment === null) {
    return unresolved('unbalanced');
  }

  if (oursFragment.kind === 'object' && theirsFragment.kind === 'object') {
    const oursKeys = new Set(oursFragment.keys);
    const conflictingNames = [
      ...new Set(theirsFragment.keys.filter((key) => oursKeys.has(key))),
    ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (conflictingNames.length > 0) {
      return unresolved('conflicting-names', conflictingNames);
    }
  } else if (oursFragment.kind === 'array' && theirsFragment.kind === 'array') {
    const oursItems = new Set(oursFragment.items.map((item) => canonicalJson(item)));
    if (theirsFragment.items.some((item) => oursItems.has(canonicalJson(item)))) {
      return unresolved('duplicate-declaration');
    }
  } else {
    return unresolved('unbalanced');
  }

  let oursFirst: boolean;
  if (order === 'ours-first') {
    oursFirst = true;
  } else if (order === 'theirs-first') {
    oursFirst = false;
  } else {
    oursFirst = oursAdded.join('\n') <= theirsAdded.join('\n');
  }

  let replacement: string[];
  if (chosenK === 0) {
    const firstAdded = oursFirst ? oursAdded : theirsAdded;
    const secondAdded = oursFirst ? theirsAdded : oursAdded;
    replacement = [...prefix, ...ensureCommaOnLastNonBlankLine(firstAdded), ...secondAdded];
  } else {
    const firstSide = oursFirst ? section.ours : section.theirs;
    const secondSide = oursFirst ? section.theirs : section.ours;
    replacement = [...firstSide, ...secondSide];
  }

  return {
    resolved: true,
    reason: 'independent-insertions',
    replacement,
    conflictingNames: [],
  };
}

function buildSectionResult(
  section: ParsedConflictSection,
  resolved: boolean,
  reason: CombineReason,
  conflictingNames: string[],
): CombinedSectionResult {
  return {
    index: section.index,
    startLine: section.startLine,
    endLine: section.endLine,
    resolved,
    reason,
    ours: [...section.ours],
    theirs: [...section.theirs],
    base: [...section.base],
    conflictingNames: [...conflictingNames],
  };
}

export function combineJsonDiff3Insertions(
  content: string,
  options: CombineInsertionsOptions = {},
): CombineInsertionsResult {
  const order = options.order ?? 'auto';
  const parsed = parseDiff3Conflicts(content);

  if (parsed.sections.length === 0) {
    return {
      content,
      changed: false,
      hasConflicts: false,
      sections: [],
      sectionsResolved: 0,
      sectionsUnresolved: 0,
    };
  }

  const unsupported =
    options.filePath !== undefined && !isJsonMergeInsertionsPath(options.filePath);
  const decisions = parsed.sections.map((section) =>
    decideSection(section, unsupported, order, parsed.lines),
  );

  const outputLines: string[] = [];
  let cursor = 0;
  parsed.sections.forEach((section, sectionIndex) => {
    const startIndex = section.startLine - 1;
    for (let index = cursor; index < startIndex; index += 1) {
      const line = parsed.lines[index];
      if (line !== undefined) {
        outputLines.push(line);
      }
    }
    const decision = decisions[sectionIndex];
    if (decision?.resolved) {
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
  });
  for (let index = cursor; index < parsed.lines.length; index += 1) {
    const line = parsed.lines[index];
    if (line !== undefined) {
      outputLines.push(line);
    }
  }

  const combinedContent = joinContent(outputLines, parsed.trailingNewline);

  const refuseAll = (
    fineReason: CombineReason,
    fineNames: string[] = [],
  ): CombineInsertionsResult => {
    const sections = parsed.sections.map((section, index) => {
      const decision = decisions[index];
      if (decision === undefined || decision.resolved) {
        return buildSectionResult(section, false, fineReason, fineNames);
      }
      return buildSectionResult(section, false, decision.reason, decision.conflictingNames);
    });
    return {
      content,
      changed: false,
      hasConflicts: true,
      sections,
      sectionsResolved: 0,
      sectionsUnresolved: sections.length,
    };
  };

  if (!decisions.every((decision) => decision.resolved)) {
    return refuseAll('unbalanced');
  }

  try {
    JSON.parse(combinedContent);
  } catch {
    return refuseAll('unbalanced');
  }

  const duplicateKeys = findDuplicateKeys(combinedContent);
  if (duplicateKeys.length > 0) {
    return refuseAll('conflicting-names', duplicateKeys);
  }

  const sections = parsed.sections.map((section, index) => {
    const decision = decisions[index];
    if (decision === undefined) {
      return buildSectionResult(section, false, 'unbalanced', []);
    }
    return buildSectionResult(section, true, decision.reason, []);
  });
  return {
    content: combinedContent,
    changed: combinedContent !== content,
    hasConflicts: false,
    sections,
    sectionsResolved: sections.length,
    sectionsUnresolved: 0,
  };
}
