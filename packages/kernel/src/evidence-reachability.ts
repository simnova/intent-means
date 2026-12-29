/**
 * Evidence tiers and static file-level reachability from declared entrypoints.
 *
 * The only runtime imports are node:fs and node:path because
 * scripts/integrate-parallel.mjs loads this module directly from source
 * through Node type stripping when the built kernel dist is stale or missing.
 *
 * Limits, honestly: analysis is file-level, so an imported-but-never-called
 * function, a barrel re-export, or a type-only import counts as reachable.
 * Computed specifiers and tsconfig path aliases are not resolved.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';

export type EvidenceTier = 'unit' | 'integration' | 'e2e';

export const EVIDENCE_TIER_RANK: Record<EvidenceTier, number> = {
  unit: 1,
  integration: 2,
  e2e: 3,
};

export interface VerificationTierConfig {
  id: string;
  tier: EvidenceTier;
  command: string;
  parser?: string;
  min_test_count?: number;
  required?: boolean;
}

export interface ReachabilityConfig {
  mode: 'warn' | 'block';
  ignore_paths?: string[];
}

export interface EvidenceTierRun {
  id: string;
  tier: EvidenceTier;
  passed: boolean;
  test_count?: number;
}

export interface EvidenceSummary {
  highest_tier: EvidenceTier | 'none';
  tiers_run: EvidenceTierRun[];
  unit_only_warning: boolean;
}

export function summarizeEvidenceTiers(runs: readonly EvidenceTierRun[]): EvidenceSummary {
  let highest: EvidenceTier | 'none' = 'none';
  let bestRank = 0;
  for (const run of runs) {
    if (!run.passed || run.test_count === 0) {
      continue;
    }
    const rank = EVIDENCE_TIER_RANK[run.tier];
    if (rank > bestRank) {
      bestRank = rank;
      highest = run.tier;
    }
  }
  return {
    highest_tier: highest,
    tiers_run: [...runs],
    unit_only_warning: highest === 'unit',
  };
}

export interface ReachabilityFinding {
  file: string;
  reason: 'unreachable_from_entrypoints';
  entrypoints_checked: string[];
}

export interface ReachabilityResult {
  checked: boolean;
  entrypoints_checked: string[];
  reachable_files: string[];
  unreachable_files: ReachabilityFinding[];
  ignored_files: string[];
}

const JS_EXTENSIONS: readonly string[] = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];
const JS_EXTENSION_SET: ReadonlySet<string> = new Set(JS_EXTENSIONS);
const SUPPORTED_EXTENSION_SET: ReadonlySet<string> = new Set([...JS_EXTENSIONS, '.go', '.py']);
const BUILD_DIR_NAMES: ReadonlySet<string> = new Set(['dist', 'build', 'lib', 'out']);
const NON_RUNTIME_SEGMENTS: ReadonlySet<string> = new Set([
  '__tests__',
  'tests',
  'test',
  'fixtures',
  '__fixtures__',
  'docs',
  'scripts',
]);

function getExtension(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return '';
  }
  return base.slice(dot).toLowerCase();
}

function replaceExtension(relPath: string, nextExtension: string): string {
  const ext = getExtension(relPath);
  if (ext === '') {
    return `${relPath}${nextExtension}`;
  }
  return `${relPath.slice(0, relPath.length - ext.length)}${nextExtension}`;
}

export function isTestOrNonRuntimePath(relPath: string): boolean {
  let normalized = relPath.replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  const segments = normalized.split('/').filter((segment) => segment !== '' && segment !== '.');
  const base = segments[segments.length - 1] ?? '';
  if (segments.some((segment) => NON_RUNTIME_SEGMENTS.has(segment))) {
    return true;
  }
  if (/\.(test|spec)\./.test(base)) {
    return true;
  }
  if (base.endsWith('_test.go')) {
    return true;
  }
  if (base === 'conftest.py') {
    return true;
  }
  if (base.endsWith('_test.py')) {
    return true;
  }
  if (base.startsWith('test_') && base.endsWith('.py')) {
    return true;
  }
  if (base.endsWith('.md') || base.endsWith('.mdx') || base.endsWith('.json')) {
    return true;
  }
  if (base.endsWith('.d.ts') || base.endsWith('.d.mts') || base.endsWith('.d.cts')) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// JavaScript-family extraction
// ---------------------------------------------------------------------------

type TemplateFrame = { kind: 'template' } | { kind: 'substitution'; depth: number };

const REGEX_ALLOWED_KEYWORDS: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'instanceof',
  'case',
  'throw',
  'yield',
  'await',
  'new',
]);
const OPERAND_KEYWORDS: ReadonlySet<string> = new Set(['this', 'super', 'true', 'false', 'null']);
const DECLARATION_KEYWORDS: ReadonlySet<string> = new Set([
  'const',
  'let',
  'var',
  'function',
  'class',
  'extends',
  'for',
  'if',
  'while',
  'switch',
  'catch',
  'with',
  'else',
  'do',
  'try',
  'finally',
  'import',
  'export',
  'default',
]);
const BLOCK_BRACE_KEYWORDS: ReadonlySet<string> = new Set(['else', 'do', 'try', 'finally']);

function isIdStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === '$';
}

function isIdChar(ch: string): boolean {
  return isIdStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function maskJavaScript(content: string): string {
  const masked = content.split('');
  const blank = (index: number): void => {
    const ch = masked[index];
    if (ch !== undefined && ch !== '\n' && ch !== '\r') {
      masked[index] = ' ';
    }
  };
  const length = content.length;
  let i = 0;
  let prevCanEnd = false;
  let prevChar = '';
  let prevWord = '';
  const braceStack: boolean[] = [];
  const stack: TemplateFrame[] = [];

  while (i < length) {
    const top = stack[stack.length - 1];
    const ch = content[i] ?? '';

    if (top?.kind === 'template') {
      if (ch === '\\') {
        blank(i);
        if (i + 1 < length) {
          blank(i + 1);
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i += 1;
        prevCanEnd = true;
        prevChar = '`';
        prevWord = '';
        continue;
      }
      if (ch === '$' && content[i + 1] === '{') {
        stack.push({ kind: 'substitution', depth: 0 });
        i += 2;
        prevCanEnd = false;
        prevChar = '{';
        prevWord = '';
        continue;
      }
      blank(i);
      i += 1;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    if (ch === '/' && content[i + 1] === '/') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < length && content[i] !== '\n') {
        blank(i);
        i += 1;
      }
      continue;
    }

    if (ch === '/' && content[i + 1] === '*') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < length) {
        if (content[i] === '*' && content[i + 1] === '/') {
          blank(i);
          blank(i + 1);
          i += 2;
          break;
        }
        blank(i);
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < length) {
        const current = content[i] ?? '';
        if (current === '\\') {
          blank(i);
          if (i + 1 < length) {
            blank(i + 1);
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (current === '\n' || current === '\r') {
          break;
        }
        if (current === quote) {
          i += 1;
          break;
        }
        blank(i);
        i += 1;
      }
      prevCanEnd = true;
      prevChar = quote;
      prevWord = '';
      continue;
    }

    if (ch === '`') {
      stack.push({ kind: 'template' });
      i += 1;
      prevCanEnd = false;
      prevChar = '`';
      prevWord = '';
      continue;
    }

    if (ch === '/') {
      if (!prevCanEnd) {
        let j = i + 1;
        let inClass = false;
        let classPos = 0;
        let classCaret = false;
        let closed = false;
        while (j < length) {
          const current = content[j] ?? '';
          if (current === '\\') {
            blank(j);
            if (j + 1 < length) {
              blank(j + 1);
              j += 2;
            } else {
              j += 1;
            }
            if (inClass) {
              classPos += 1;
            }
            continue;
          }
          if (current === '\n' || current === '\r') {
            break;
          }
          if (inClass) {
            if (current === ']' && classPos > 0 && !(classPos === 1 && classCaret)) {
              inClass = false;
              blank(j);
              j += 1;
              continue;
            }
            if (classPos === 0 && current === '^') {
              classCaret = true;
            }
            classPos += 1;
            blank(j);
            j += 1;
            continue;
          }
          if (current === '[') {
            inClass = true;
            classPos = 0;
            classCaret = false;
            blank(j);
            j += 1;
            continue;
          }
          if (current === '/') {
            j += 1;
            closed = true;
            break;
          }
          blank(j);
          j += 1;
        }
        if (closed) {
          while (j < length && isIdChar(content[j] ?? '')) {
            j += 1;
          }
        }
        i = j;
        prevCanEnd = true;
        prevChar = '/';
        prevWord = '';
        continue;
      }
      i += 1;
      prevCanEnd = false;
      prevChar = '/';
      prevWord = '';
      continue;
    }

    if (ch === '{') {
      if (top?.kind === 'substitution') {
        top.depth += 1;
      } else {
        const arrow = prevChar === '>' && i >= 2 && content[i - 2] === '=';
        const isObject =
          !prevCanEnd &&
          prevChar !== '' &&
          prevChar !== ';' &&
          prevChar !== '}' &&
          !arrow &&
          !BLOCK_BRACE_KEYWORDS.has(prevWord);
        braceStack.push(isObject);
      }
      i += 1;
      prevCanEnd = false;
      prevChar = '{';
      prevWord = '';
      continue;
    }

    if (ch === '}') {
      if (top?.kind === 'substitution') {
        if (top.depth === 0) {
          stack.pop();
          i += 1;
          prevCanEnd = false;
          prevChar = '}';
          prevWord = '';
          continue;
        }
        top.depth -= 1;
        prevCanEnd = true;
      } else {
        const isObject = braceStack.pop() ?? false;
        prevCanEnd = isObject;
      }
      i += 1;
      prevChar = '}';
      prevWord = '';
      continue;
    }

    if (ch === '(' || ch === '[') {
      i += 1;
      prevCanEnd = false;
      prevChar = ch;
      prevWord = '';
      continue;
    }

    if (ch === ')' || ch === ']') {
      i += 1;
      prevCanEnd = true;
      prevChar = ch;
      prevWord = '';
      continue;
    }

    if (isIdStart(ch)) {
      let j = i + 1;
      while (j < length && isIdChar(content[j] ?? '')) {
        j += 1;
      }
      const word = content.slice(i, j);
      prevWord = word;
      prevChar = content[j - 1] ?? ch;
      if (REGEX_ALLOWED_KEYWORDS.has(word) || DECLARATION_KEYWORDS.has(word)) {
        prevCanEnd = false;
      } else if (OPERAND_KEYWORDS.has(word)) {
        prevCanEnd = true;
      } else {
        prevCanEnd = true;
      }
      i = j;
      continue;
    }

    if (isDigit(ch)) {
      let j = i + 1;
      while (j < length) {
        const current = content[j] ?? '';
        if (isIdChar(current)) {
          j += 1;
          continue;
        }
        if (current === '.' && isDigit(content[j + 1] ?? '')) {
          j += 1;
          continue;
        }
        break;
      }
      prevCanEnd = true;
      prevChar = content[j - 1] ?? ch;
      prevWord = '';
      i = j;
      continue;
    }

    if ((ch === '+' || ch === '-') && content[i + 1] === ch) {
      const wasCanEnd = prevCanEnd;
      prevChar = ch;
      prevWord = '';
      prevCanEnd = wasCanEnd;
      i += 2;
      continue;
    }

    i += 1;
    prevCanEnd = false;
    prevChar = ch;
    prevWord = '';
  }
  return masked.join('');
}

interface StringLiteralAt {
  value: string;
  end: number;
}

function extractJavaScriptDependencies(content: string): string[] {
  const masked = maskJavaScript(content);
  const length = masked.length;
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    if (value !== '' && !seen.has(value)) {
      seen.add(value);
      results.push(value);
    }
  };
  const skipWs = (pos: number): number => {
    let p = pos;
    while (p < length && /\s/.test(masked[p] ?? '')) {
      p += 1;
    }
    return p;
  };
  const readWord = (pos: number): { word: string; end: number } => {
    let end = pos + 1;
    while (end < length && isIdChar(masked[end] ?? '')) {
      end += 1;
    }
    return { word: masked.slice(pos, end), end };
  };
  const readStringAt = (pos: number): StringLiteralAt | undefined => {
    const quote = masked[pos] ?? '';
    if (quote === "'" || quote === '"') {
      let end = pos + 1;
      while (end < length) {
        const current = masked[end] ?? '';
        if (current === quote) {
          return { value: content.slice(pos + 1, end), end: end + 1 };
        }
        if (current === '\n' || current === '\r') {
          return undefined;
        }
        end += 1;
      }
      return undefined;
    }
    if (quote === '`') {
      let end = pos + 1;
      while (end < length) {
        if (masked[end] === '$' && masked[end + 1] === '{') {
          return undefined;
        }
        if (masked[end] === '`') {
          return { value: content.slice(pos + 1, end), end: end + 1 };
        }
        end += 1;
      }
      return undefined;
    }
    return undefined;
  };
  const isCallArgumentEnd = (end: number): boolean => {
    const next = skipWs(end);
    const ch = masked[next] ?? '';
    return ch === ',' || ch === ')';
  };
  const findFromSpecifier = (start: number): string | undefined => {
    let p = start;
    let depth = 0;
    while (p < length) {
      const ch = masked[p] ?? '';
      if (/\s/.test(ch)) {
        p += 1;
        continue;
      }
      if (ch === ';') {
        break;
      }
      if (ch === "'" || ch === '"') {
        const literal = readStringAt(p);
        if (literal === undefined) {
          break;
        }
        p = literal.end;
        continue;
      }
      if (ch === '`') {
        break;
      }
      if (isIdStart(ch)) {
        const { word, end } = readWord(p);
        if (word === 'from' && depth === 0) {
          const literal = readStringAt(skipWs(end));
          return literal?.value;
        }
        if (word === 'import' || word === 'export') {
          break;
        }
        p = end;
        continue;
      }
      if (ch === '{') {
        depth += 1;
        p += 1;
        continue;
      }
      if (ch === '}') {
        if (depth > 0) {
          depth -= 1;
        }
        p += 1;
        continue;
      }
      if (ch === ',' || ch === '*') {
        p += 1;
        continue;
      }
      break;
    }
    return undefined;
  };
  const handleCallArgument = (wordEnd: number): void => {
    const open = skipWs(wordEnd);
    if (masked[open] !== '(') {
      return;
    }
    const literal = readStringAt(skipWs(open + 1));
    if (literal !== undefined && isCallArgumentEnd(literal.end)) {
      add(literal.value);
    }
  };

  let i = 0;
  let prevSig = '';
  while (i < length) {
    const ch = masked[i] ?? '';
    if (isIdStart(ch)) {
      const { word, end } = readWord(i);
      // `a.require(...)` is a member call; `...require(...)` is a spread.
      const member = prevSig === '.' && !/\.\.\.\s*$/.test(masked.slice(Math.max(0, i - 8), i));
      if (word === 'import' && !member) {
        const next = skipWs(end);
        const nextChar = masked[next] ?? '';
        if (nextChar === '(') {
          handleCallArgument(end);
        } else if (nextChar === "'" || nextChar === '"') {
          const literal = readStringAt(next);
          if (literal !== undefined) {
            add(literal.value);
          }
        } else if (nextChar !== '.') {
          const specifier = findFromSpecifier(next);
          if (specifier !== undefined) {
            add(specifier);
          }
        }
      } else if (word === 'export' && !member) {
        const specifier = findFromSpecifier(skipWs(end));
        if (specifier !== undefined) {
          add(specifier);
        }
      } else if (word === 'require' && !member) {
        handleCallArgument(end);
      } else if (word === 'new') {
        const urlPos = skipWs(end);
        if (isIdStart(masked[urlPos] ?? '')) {
          const urlWord = readWord(urlPos);
          if (urlWord.word === 'URL') {
            const open = skipWs(urlWord.end);
            if (masked[open] === '(') {
              const literal = readStringAt(skipWs(open + 1));
              if (literal !== undefined) {
                let p = skipWs(literal.end);
                if (masked[p] === ',') {
                  p = skipWs(p + 1);
                  if (isIdStart(masked[p] ?? '')) {
                    const importWord = readWord(p);
                    if (importWord.word === 'import') {
                      let q = skipWs(importWord.end);
                      if (masked[q] === '.') {
                        q = skipWs(q + 1);
                        if (isIdStart(masked[q] ?? '')) {
                          const metaWord = readWord(q);
                          if (metaWord.word === 'meta') {
                            q = skipWs(metaWord.end);
                            if (masked[q] === '.') {
                              q = skipWs(q + 1);
                              if (isIdStart(masked[q] ?? '')) {
                                const urlProp = readWord(q);
                                if (urlProp.word === 'url') {
                                  // URL references are relative even without './'.
                                  add(
                                    /^(?:[./]|[a-z][a-z0-9+.-]*:)/i.test(literal.value)
                                      ? literal.value
                                      : `./${literal.value}`,
                                  );
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
      prevSig = masked[end - 1] ?? ch;
      i = end;
      continue;
    }
    if (!/\s/.test(ch)) {
      prevSig = ch;
    }
    i += 1;
  }
  return results;
}

// ---------------------------------------------------------------------------
// Go extraction
// ---------------------------------------------------------------------------

function isGoIdStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
}

function isGoIdChar(ch: string): boolean {
  return isGoIdStart(ch) || isDigit(ch);
}

function maskGo(content: string): string {
  const masked = content.split('');
  const blank = (index: number): void => {
    const ch = masked[index];
    if (ch !== undefined && ch !== '\n' && ch !== '\r') {
      masked[index] = ' ';
    }
  };
  const length = content.length;
  let i = 0;
  while (i < length) {
    const ch = content[i] ?? '';
    if (ch === '/' && content[i + 1] === '/') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < length && content[i] !== '\n') {
        blank(i);
        i += 1;
      }
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < length) {
        if (content[i] === '*' && content[i + 1] === '/') {
          blank(i);
          blank(i + 1);
          i += 2;
          break;
        }
        blank(i);
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < length) {
        const current = content[i] ?? '';
        if (current === '\\') {
          blank(i);
          if (i + 1 < length) {
            blank(i + 1);
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (current === '\n' || current === '\r') {
          break;
        }
        if (current === quote) {
          i += 1;
          break;
        }
        blank(i);
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < length) {
        const current = content[i] ?? '';
        if (current === '`') {
          i += 1;
          break;
        }
        blank(i);
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return masked.join('');
}

function decodeGoInterpreted(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? '';
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      i += 1;
      continue;
    }
    const next = raw[i + 1] ?? '';
    if (next === 'n') {
      out += '\n';
      i += 2;
    } else if (next === 't') {
      out += '\t';
      i += 2;
    } else if (next === 'r') {
      out += '\r';
      i += 2;
    } else if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 4), 16));
      i += 4;
    } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 6), 16));
      i += 6;
    } else {
      out += next;
      i += 2;
    }
  }
  return out;
}

function extractGoDependencies(content: string): string[] {
  const masked = maskGo(content);
  const length = masked.length;
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    if (value !== '' && !seen.has(value)) {
      seen.add(value);
      results.push(value);
    }
  };
  const skipWs = (pos: number): number => {
    let p = pos;
    while (p < length && /\s/.test(masked[p] ?? '')) {
      p += 1;
    }
    return p;
  };
  const readWord = (pos: number): number => {
    let end = pos + 1;
    while (end < length && isGoIdChar(masked[end] ?? '')) {
      end += 1;
    }
    return end;
  };
  const readStringAt = (pos: number): StringLiteralAt | undefined => {
    const quote = masked[pos] ?? '';
    if (quote === '"') {
      let end = pos + 1;
      while (end < length) {
        const current = masked[end] ?? '';
        if (current === '"') {
          return { value: decodeGoInterpreted(content.slice(pos + 1, end)), end: end + 1 };
        }
        if (current === '\n' || current === '\r') {
          return undefined;
        }
        end += 1;
      }
      return undefined;
    }
    if (quote === '`') {
      let end = pos + 1;
      while (end < length && masked[end] !== '`') {
        end += 1;
      }
      if (end >= length) {
        return undefined;
      }
      return { value: content.slice(pos + 1, end), end: end + 1 };
    }
    return undefined;
  };

  let i = 0;
  while (i < length) {
    const ch = masked[i] ?? '';
    if (isGoIdStart(ch)) {
      const end = readWord(i);
      const word = masked.slice(i, end);
      if (word === 'import') {
        let p = skipWs(end);
        const first = masked[p] ?? '';
        if (first === '(') {
          p += 1;
          while (p < length) {
            p = skipWs(p);
            const current = masked[p] ?? '';
            if (current === '') {
              break;
            }
            if (current === ')') {
              break;
            }
            if (current === '"' || current === '`') {
              const literal = readStringAt(p);
              if (literal === undefined) {
                break;
              }
              add(literal.value);
              p = literal.end;
              continue;
            }
            if (current === '.') {
              p += 1;
              continue;
            }
            if (isGoIdStart(current)) {
              p = readWord(p);
              continue;
            }
            p += 1;
          }
        } else if (first === '"' || first === '`') {
          const literal = readStringAt(p);
          if (literal !== undefined) {
            add(literal.value);
          }
        } else if (first === '.' || isGoIdStart(first)) {
          p = first === '.' ? p + 1 : readWord(p);
          const literal = readStringAt(skipWs(p));
          if (literal !== undefined) {
            add(literal.value);
          }
        }
      }
      i = end;
      continue;
    }
    i += 1;
  }
  return results;
}

// ---------------------------------------------------------------------------
// Python extraction
// ---------------------------------------------------------------------------

function isPythonIdStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
}

function isPythonIdChar(ch: string): boolean {
  return isPythonIdStart(ch) || isDigit(ch);
}

function isPythonStringPrefix(word: string): boolean {
  const lower = word.toLowerCase();
  return /^[rbuf]{1,2}$/.test(lower);
}

function maskPython(content: string): string {
  const masked = content.split('');
  const blank = (index: number): void => {
    const ch = masked[index];
    if (ch !== undefined && ch !== '\n' && ch !== '\r') {
      masked[index] = ' ';
    }
  };
  const length = content.length;
  const scanString = (start: number): number => {
    const quote = content[start] ?? '';
    const triple = content[start + 1] === quote && content[start + 2] === quote;
    let j = start;
    if (triple) {
      blank(j);
      blank(j + 1);
      blank(j + 2);
      j += 3;
      while (j < length) {
        if (content[j] === '\\') {
          blank(j);
          if (j + 1 < length) {
            blank(j + 1);
            j += 2;
          } else {
            j += 1;
          }
          continue;
        }
        if (content[j] === quote && content[j + 1] === quote && content[j + 2] === quote) {
          blank(j);
          blank(j + 1);
          blank(j + 2);
          j += 3;
          break;
        }
        blank(j);
        j += 1;
      }
      return j;
    }
    blank(j);
    j += 1;
    while (j < length) {
      const current = content[j] ?? '';
      if (current === '\\') {
        blank(j);
        if (j + 1 < length) {
          blank(j + 1);
          j += 2;
        } else {
          j += 1;
        }
        continue;
      }
      if (current === '\n' || current === '\r') {
        break;
      }
      if (current === quote) {
        blank(j);
        j += 1;
        break;
      }
      blank(j);
      j += 1;
    }
    return j;
  };

  let i = 0;
  while (i < length) {
    const ch = content[i] ?? '';
    if (ch === '#') {
      while (i < length && content[i] !== '\n') {
        blank(i);
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = scanString(i);
      continue;
    }
    if (isPythonIdStart(ch)) {
      let j = i + 1;
      while (j < length && isPythonIdChar(content[j] ?? '')) {
        j += 1;
      }
      const word = content.slice(i, j);
      const next = content[j] ?? '';
      if (isPythonStringPrefix(word) && (next === "'" || next === '"')) {
        for (let k = i; k < j; k += 1) {
          blank(k);
        }
        i = j;
        continue;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return masked.join('');
}

interface DottedName {
  text: string;
  segments: string[];
  end: number;
}

function extractPythonDependencies(content: string): string[] {
  const masked = maskPython(content);
  const length = masked.length;
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    if (value !== '' && !seen.has(value)) {
      seen.add(value);
      results.push(value);
    }
  };
  const skipInline = (pos: number, allowNewline: boolean): number => {
    let p = pos;
    while (p < length) {
      const ch = masked[p] ?? '';
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
        p += 1;
        continue;
      }
      if (ch === '\\') {
        if (masked[p + 1] === '\n') {
          p += 2;
          continue;
        }
        if (masked[p + 1] === '\r') {
          p += 2;
          if (masked[p] === '\n') {
            p += 1;
          }
          continue;
        }
        break;
      }
      if (ch === '\n' && allowNewline) {
        p += 1;
        continue;
      }
      break;
    }
    return p;
  };
  const readIdent = (pos: number): { word: string; end: number } | undefined => {
    if (!isPythonIdStart(masked[pos] ?? '')) {
      return undefined;
    }
    let end = pos + 1;
    while (end < length && isPythonIdChar(masked[end] ?? '')) {
      end += 1;
    }
    return { word: masked.slice(pos, end), end };
  };
  const parseDotted = (pos: number): DottedName => {
    let p = pos;
    let dots = 0;
    while (masked[p] === '.') {
      dots += 1;
      p += 1;
    }
    p = skipInline(p, false);
    const segments: string[] = [];
    const first = readIdent(p);
    if (first !== undefined) {
      segments.push(first.word);
      p = first.end;
      for (;;) {
        const afterDotSkip = skipInline(p, false);
        if (masked[afterDotSkip] !== '.') {
          break;
        }
        const afterDot = skipInline(afterDotSkip + 1, false);
        const next = readIdent(afterDot);
        if (next === undefined) {
          break;
        }
        segments.push(next.word);
        p = next.end;
      }
    }
    const text = `${'.'.repeat(dots)}${segments.join('.')}`;
    return { text, segments, end: p };
  };

  const parsePlainImport = (start: number): number => {
    let p = start;
    let depth = 0;
    while (p < length) {
      p = skipInline(p, depth > 0);
      const ch = masked[p] ?? '';
      if (ch === '') {
        break;
      }
      if (ch === '\n' || ch === ';') {
        if (depth > 0) {
          p += 1;
          continue;
        }
        break;
      }
      if (ch === '(') {
        depth += 1;
        p += 1;
        continue;
      }
      if (ch === ')') {
        if (depth > 0) {
          depth -= 1;
        }
        p += 1;
        continue;
      }
      if (ch === ',') {
        p += 1;
        continue;
      }
      if (ch === '.' || isPythonIdStart(ch)) {
        if (isPythonIdStart(ch)) {
          const ident = readIdent(p);
          if (ident?.word === 'as') {
            const aliasPos = skipInline(ident.end, depth > 0);
            const alias = readIdent(aliasPos);
            p = alias?.end ?? ident.end;
            continue;
          }
        }
        const dotted = parseDotted(p);
        if (dotted.end <= p) {
          break;
        }
        if (dotted.text !== '') {
          add(dotted.text);
        }
        p = dotted.end;
        continue;
      }
      break;
    }
    return p;
  };

  const parseFromImport = (start: number): number => {
    let p = skipInline(start, false);
    let dots = 0;
    while (masked[p] === '.') {
      dots += 1;
      p += 1;
    }
    p = skipInline(p, false);
    let segments: string[] = [];
    const peek = readIdent(p);
    if (peek !== undefined && peek.word !== 'import') {
      const dotted = parseDotted(p);
      segments = dotted.segments;
      p = dotted.end;
    }
    const base = dots > 0 ? `${'.'.repeat(dots)}${segments.join('.')}` : segments.join('.');
    p = skipInline(p, false);
    const importWord = readIdent(p);
    if (importWord === undefined || importWord.word !== 'import') {
      // `yield from x` and `raise X from err` are not imports.
      return p;
    }
    if (base !== '') {
      add(base);
    }
    p = importWord.end;
    let depth = 0;
    while (p < length) {
      p = skipInline(p, depth > 0);
      const ch = masked[p] ?? '';
      if (ch === '') {
        break;
      }
      if (ch === '\n' || ch === ';') {
        if (depth > 0) {
          p += 1;
          continue;
        }
        break;
      }
      if (ch === '(') {
        depth += 1;
        p += 1;
        continue;
      }
      if (ch === ')') {
        if (depth > 0) {
          depth -= 1;
        }
        p += 1;
        continue;
      }
      if (ch === ',' || ch === '*') {
        p += 1;
        continue;
      }
      if (isPythonIdStart(ch)) {
        const ident = readIdent(p);
        if (ident === undefined) {
          break;
        }
        if (ident.word === 'as') {
          const aliasPos = skipInline(ident.end, depth > 0);
          const alias = readIdent(aliasPos);
          p = alias?.end ?? ident.end;
          continue;
        }
        if (base !== '') {
          if (segments.length > 0) {
            add(`${base}.${ident.word}`);
          } else if (dots > 0) {
            add(`${'.'.repeat(dots)}${ident.word}`);
          }
        }
        p = ident.end;
        continue;
      }
      break;
    }
    return p;
  };

  let i = 0;
  while (i < length) {
    const ch = masked[i] ?? '';
    if (isPythonIdStart(ch)) {
      const ident = readIdent(i);
      if (ident === undefined) {
        i += 1;
        continue;
      }
      if (ident.word === 'import') {
        i = parsePlainImport(ident.end);
        continue;
      }
      if (ident.word === 'from') {
        i = parseFromImport(ident.end);
        continue;
      }
      i = ident.end;
      continue;
    }
    i += 1;
  }
  return results;
}

export function extractStaticDependencies(relPath: string, content: string): string[] {
  const ext = getExtension(relPath);
  if (JS_EXTENSION_SET.has(ext)) {
    return extractJavaScriptDependencies(content);
  }
  if (ext === '.go') {
    return extractGoDependencies(content);
  }
  if (ext === '.py') {
    return extractPythonDependencies(content);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Glob / ignore-path matching (mirrors pathMatchesPattern in repo-manifest.ts)
// ---------------------------------------------------------------------------

function segmentMatches(patternSegment: string, textSegment: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let starText = 0;
  while (t < textSegment.length) {
    const pc = patternSegment[p] ?? '';
    if (pc !== '' && (pc === '?' || pc === textSegment[t])) {
      p += 1;
      t += 1;
    } else if (pc === '*') {
      star = p;
      p += 1;
      starText = t;
    } else if (star !== -1) {
      p = star + 1;
      starText += 1;
      t = starText;
    } else {
      return false;
    }
  }
  while (patternSegment[p] === '*') {
    p += 1;
  }
  return p === patternSegment.length;
}

function globMatches(pattern: string, filePath: string): boolean {
  const patternSegments = pattern.split('/');
  const pathSegments = filePath === '' ? [] : filePath.split('/');
  const n = pathSegments.length;
  let next: boolean[] = Array.from({ length: n + 1 }, (_value, index) => index === n);
  for (let p = patternSegments.length - 1; p >= 0; p -= 1) {
    const segment = patternSegments[p] ?? '';
    const current: boolean[] = Array.from({ length: n + 1 }, () => false);
    for (let s = n; s >= 0; s -= 1) {
      if (segment === '**') {
        current[s] = (next[s] ?? false) || (s < n && (current[s + 1] ?? false));
      } else {
        current[s] =
          s < n && segmentMatches(segment, pathSegments[s] ?? '') && (next[s + 1] ?? false);
      }
    }
    next = current;
  }
  return next[0] ?? false;
}

function pathMatchesPattern(pattern: string, filePath: string): boolean {
  const normalizedPattern = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
  if (normalizedPattern.includes('*') || normalizedPattern.includes('?')) {
    return globMatches(normalizedPattern, filePath);
  }
  return filePath === normalizedPattern || filePath.startsWith(`${normalizedPattern}/`);
}

function normalizeIgnorePattern(pattern: string): string {
  let normalized = pattern.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Reachability analysis
// ---------------------------------------------------------------------------

const NODE_BUILTIN_NAMES: ReadonlySet<string> = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'test',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectStringLeaves(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringLeaves(item, out);
    }
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      collectStringLeaves(item, out);
    }
  }
}

function collectMatchingExports(exportsValue: unknown, subpath: string): string[] {
  const out: string[] = [];
  if (typeof exportsValue === 'string' || Array.isArray(exportsValue)) {
    if (subpath === '') {
      collectStringLeaves(exportsValue, out);
    }
    return out;
  }
  if (!isRecord(exportsValue)) {
    return out;
  }
  const keys = Object.keys(exportsValue);
  const dotKeys = keys.filter((key) => key.startsWith('.'));
  const requestKey = subpath === '' ? '.' : `./${subpath}`;
  if (dotKeys.length > 0) {
    for (const key of dotKeys) {
      const value = exportsValue[key];
      if (key.includes('*')) {
        const parts = key.split('*');
        if (parts.length !== 2) {
          continue;
        }
        const prefix = parts[0] ?? '';
        const suffix = parts[1] ?? '';
        if (
          requestKey.startsWith(prefix) &&
          requestKey.endsWith(suffix) &&
          requestKey.length >= prefix.length + suffix.length
        ) {
          const capture = requestKey.slice(prefix.length, requestKey.length - suffix.length);
          const leaves: string[] = [];
          collectStringLeaves(value, leaves);
          for (const leaf of leaves) {
            out.push(leaf.replace('*', capture));
          }
        }
      } else if (key === requestKey) {
        collectStringLeaves(value, out);
      }
    }
    return out;
  }
  if (subpath === '') {
    collectStringLeaves(exportsValue, out);
  }
  return out;
}

function joinRelSegments(baseSegments: readonly string[], spec: string): string | undefined {
  const segments: string[] = spec.startsWith('/') ? [] : [...baseSegments];
  for (const segment of spec.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (segments.length === 0) {
        return undefined;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

function dirnameRel(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  if (slash < 0) {
    return '';
  }
  return relPath.slice(0, slash);
}

function joinDirRel(dirRel: string, name: string): string {
  if (dirRel === '' || dirRel === '.') {
    return name;
  }
  return `${dirRel}/${name}`;
}

interface PackageInfo {
  dir: string;
  data: Record<string, unknown>;
}

interface QueueItem {
  file: string;
  depth: number;
}

export function analyzeReachability(options: {
  repoRoot: string;
  entrypoints: string[];
  changedFiles: string[];
  ignorePaths?: string[];
  maxDepth?: number;
}): ReachabilityResult {
  const repoRootAbs = path.resolve(options.repoRoot);
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  let repoRootReal = repoRootAbs;
  try {
    repoRootReal = realpathSync(repoRootAbs);
  } catch {
    repoRootReal = repoRootAbs;
  }
  const isRealInsideRoot = (absReal: string): boolean => {
    const rel = path.relative(repoRootReal, absReal);
    return (
      rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
    );
  };

  const normalizeRepoRelative = (input: string): string | undefined => {
    const trimmed = input.trim();
    if (trimmed === '') {
      return undefined;
    }
    const raw = trimmed.replace(/\\/g, '/');
    if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) {
      const abs = path.resolve(repoRootAbs, raw);
      const rel = path.relative(repoRootAbs, abs);
      if (rel === '') {
        return '.';
      }
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        try {
          const real = realpathSync(abs);
          if (isRealInsideRoot(real)) {
            const realRel = path.relative(repoRootReal, real);
            return realRel === '' ? '.' : realRel.split(path.sep).join('/');
          }
        } catch {
          return undefined;
        }
        return undefined;
      }
      return rel.split(path.sep).join('/');
    }
    const segments: string[] = [];
    for (const segment of raw.split('/')) {
      if (segment === '' || segment === '.') {
        continue;
      }
      if (segment === '..') {
        if (segments.length === 0) {
          return undefined;
        }
        segments.pop();
        continue;
      }
      segments.push(segment);
    }
    return segments.length === 0 ? '.' : segments.join('/');
  };

  type StatKind = 'file' | 'dir' | 'other' | 'missing';
  const statCache = new Map<string, StatKind>();
  const statRel = (rel: string): StatKind => {
    const key = rel === '.' ? '' : rel;
    const cached = statCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let kind: StatKind;
    try {
      const abs = path.join(repoRootAbs, key);
      const stats = statSync(abs);
      if (!isRealInsideRoot(realpathSync(abs))) {
        kind = 'missing';
      } else {
        kind = stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : 'other';
      }
    } catch {
      kind = 'missing';
    }
    statCache.set(key, kind);
    return kind;
  };
  const isFileRel = (rel: string): boolean => statRel(rel) === 'file';

  const readCache = new Map<string, string | undefined>();
  const readRel = (rel: string): string | undefined => {
    const key = rel === '.' ? '' : rel;
    if (readCache.has(key)) {
      return readCache.get(key);
    }
    let text: string | undefined;
    if (isFileRel(key)) {
      try {
        text = readFileSync(path.join(repoRootAbs, key), 'utf8');
      } catch {
        text = undefined;
      }
    }
    readCache.set(key, text);
    return text;
  };

  const dirCache = new Map<string, string[]>();
  const listDir = (rel: string): string[] => {
    const key = rel === '.' ? '' : rel;
    const cached = dirCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let names: string[] = [];
    if (statRel(key) !== 'dir') {
      dirCache.set(key, names);
      return names;
    }
    try {
      names = readdirSync(path.join(repoRootAbs, key))
        .filter((name) => typeof name === 'string')
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    } catch {
      names = [];
    }
    dirCache.set(key, names);
    return names;
  };

  const readJsonRel = (rel: string): Record<string, unknown> | undefined => {
    const text = readRel(rel);
    if (text === undefined) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  let workspaceCache: Map<string, PackageInfo> | undefined;
  const loadWorkspacePackages = (): Map<string, PackageInfo> => {
    if (workspaceCache !== undefined) {
      return workspaceCache;
    }
    const packages = new Map<string, PackageInfo>();
    const consider = (dir: string): void => {
      const data = readJsonRel(joinDirRel(dir, 'package.json'));
      if (data === undefined) {
        return;
      }
      const name = data.name;
      if (typeof name === 'string' && name !== '' && !packages.has(name)) {
        packages.set(name, { dir, data });
      }
    };
    consider('');
    const skippedDirs: ReadonlySet<string> = new Set([
      'node_modules',
      '.git',
      'dist',
      'build',
      '.next',
      '.turbo',
    ]);
    const walk = (dir: string, depth: number): void => {
      consider(dir);
      if (depth >= 4) {
        return;
      }
      for (const child of listDir(dir)) {
        if (skippedDirs.has(child)) {
          continue;
        }
        const childDir = joinDirRel(dir, child);
        if (statRel(childDir) === 'dir') {
          walk(childDir, depth + 1);
        }
      }
    };
    for (const container of ['packages', 'apps', 'libs', 'services']) {
      if (statRel(container) === 'dir') {
        walk(container, 0);
      }
    }
    workspaceCache = packages;
    return packages;
  };

  const probeExtensionVariants = (candidateRaw: string, out: Set<string>): void => {
    const candidate = candidateRaw === '.' ? '' : candidateRaw;
    const addIfFile = (rel: string): void => {
      if (rel !== '' && isFileRel(rel)) {
        out.add(rel);
      }
    };
    if (candidate.endsWith('.d.ts')) {
      const stem = candidate.slice(0, -'.d.ts'.length);
      addIfFile(candidate);
      addIfFile(`${stem}.ts`);
      addIfFile(`${stem}.tsx`);
    } else if (candidate.endsWith('.d.mts')) {
      const stem = candidate.slice(0, -'.d.mts'.length);
      addIfFile(candidate);
      addIfFile(`${stem}.mts`);
    } else if (candidate.endsWith('.d.cts')) {
      const stem = candidate.slice(0, -'.d.cts'.length);
      addIfFile(candidate);
      addIfFile(`${stem}.cts`);
    } else {
      addIfFile(candidate);
      const ext = getExtension(candidate);
      if (ext === '.js') {
        addIfFile(replaceExtension(candidate, '.ts'));
        addIfFile(replaceExtension(candidate, '.tsx'));
        addIfFile(replaceExtension(candidate, '.jsx'));
      } else if (ext === '.mjs') {
        addIfFile(replaceExtension(candidate, '.mts'));
      } else if (ext === '.cjs') {
        addIfFile(replaceExtension(candidate, '.cts'));
      } else if (ext === '.jsx') {
        addIfFile(replaceExtension(candidate, '.tsx'));
      } else if (!JS_EXTENSION_SET.has(ext)) {
        for (const jsExt of JS_EXTENSIONS) {
          addIfFile(`${candidate}${jsExt}`);
        }
      }
    }
    const indexBase = candidate === '' ? 'index' : `${candidate}/index`;
    for (const jsExt of JS_EXTENSIONS) {
      addIfFile(`${indexBase}${jsExt}`);
    }
  };

  const expandPackageTarget = (candidate: string, out: Set<string>, pkgDir: string): void => {
    const segments = candidate === '' ? [] : candidate.split('/');
    const start = pkgDir === '' ? 0 : pkgDir.split('/').length;
    const mapped = new Set<string>();
    for (let index = start; index < segments.length; index += 1) {
      if (!BUILD_DIR_NAMES.has(segments[index] ?? '')) {
        continue;
      }
      const before = segments.slice(0, index);
      const after = segments.slice(index + 1);
      const srcCandidate = [...before, 'src', ...after].join('/');
      probeExtensionVariants(srcCandidate, mapped);
      if ((segments[index] ?? '') === 'dist') {
        const srcExt = getExtension(srcCandidate);
        if (srcExt === '.js' || srcExt === '.mjs' || srcExt === '.cjs') {
          const stem = srcCandidate.slice(0, srcCandidate.length - srcExt.length);
          for (const srcExtension of ['.ts', '.tsx', '.mts', '.js', '.mjs']) {
            const rel = `${stem}${srcExtension}`;
            if (isFileRel(rel)) {
              mapped.add(rel);
            }
          }
        }
      }
      probeExtensionVariants([...before, ...after].join('/'), mapped);
    }
    for (const file of mapped) {
      out.add(file);
    }
    // dist/ is only ever output, so found sources replace it; lib/, build/ and
    // out/ may hold hand-written source, so the declared target still counts.
    if (mapped.size === 0 || !segments.slice(start).includes('dist')) {
      probeExtensionVariants(candidate, out);
    }
  };

  const packageTargetCandidate = (pkgDir: string, targetRaw: string): string | undefined => {
    const target = (targetRaw.split('?')[0] ?? '').trim();
    if (target === '' || target.includes('://')) {
      return undefined;
    }
    const baseSegments = pkgDir === '' ? [] : pkgDir.split('/');
    return joinRelSegments(baseSegments, target.replace(/\\/g, '/'));
  };

  const resolveTargetStrings = (pkg: PackageInfo, targets: readonly string[]): Set<string> => {
    const out = new Set<string>();
    for (const target of targets) {
      const candidate = packageTargetCandidate(pkg.dir, target);
      if (candidate !== undefined) {
        expandPackageTarget(candidate, out, pkg.dir);
      }
    }
    return out;
  };

  const probePackageIndex = (pkgDir: string, out: Set<string>): void => {
    const baseSegments = pkgDir === '' ? [] : pkgDir.split('/');
    const srcIndex = joinRelSegments(baseSegments, 'src/index');
    if (srcIndex !== undefined) {
      probeExtensionVariants(srcIndex, out);
    }
    const rootIndex = joinRelSegments(baseSegments, 'index');
    if (rootIndex !== undefined) {
      probeExtensionVariants(rootIndex, out);
    }
  };

  const resolveBareSpecifier = (spec: string): string[] => {
    if (spec.startsWith('node:')) {
      return [];
    }
    const parts = spec.split('/');
    let packageName = '';
    let subpath = '';
    if (spec.startsWith('@')) {
      if (parts.length < 2) {
        return [];
      }
      packageName = `${parts[0] ?? ''}/${parts[1] ?? ''}`;
      subpath = parts.slice(2).join('/');
    } else {
      packageName = parts[0] ?? '';
      subpath = parts.slice(1).join('/');
    }
    if (packageName === '' || NODE_BUILTIN_NAMES.has(packageName)) {
      return [];
    }
    const pkg = loadWorkspacePackages().get(packageName);
    if (pkg === undefined) {
      return [];
    }
    const exportsValue: unknown = pkg.data.exports;
    let results: Set<string>;
    if (exportsValue !== undefined) {
      const leaves = collectMatchingExports(exportsValue, subpath);
      results = leaves.length > 0 ? resolveTargetStrings(pkg, leaves) : new Set<string>();
      if (results.size === 0 && subpath === '') {
        const fieldTargets: string[] = [];
        for (const field of ['main', 'module', 'types']) {
          const value = pkg.data[field];
          if (typeof value === 'string') {
            fieldTargets.push(value);
          }
        }
        results = resolveTargetStrings(pkg, fieldTargets);
        if (results.size === 0) {
          const indexResults = new Set<string>();
          probePackageIndex(pkg.dir, indexResults);
          results = indexResults;
        }
      }
    } else if (subpath === '') {
      const fieldTargets: string[] = [];
      for (const field of ['main', 'module', 'types']) {
        const value = pkg.data[field];
        if (typeof value === 'string') {
          fieldTargets.push(value);
        }
      }
      results = resolveTargetStrings(pkg, fieldTargets);
      if (results.size === 0) {
        const indexResults = new Set<string>();
        probePackageIndex(pkg.dir, indexResults);
        results = indexResults;
      }
    } else {
      results = new Set<string>();
      const baseSegments = pkg.dir === '' ? [] : pkg.dir.split('/');
      const direct = joinRelSegments(baseSegments, subpath);
      if (direct !== undefined) {
        probeExtensionVariants(direct, results);
      }
      const srcDirect = joinRelSegments(baseSegments, `src/${subpath}`);
      if (srcDirect !== undefined) {
        probeExtensionVariants(srcDirect, results);
      }
    }
    return [...results];
  };

  const resolveJavaScript = (importerRel: string, rawSpec: string): string[] => {
    const spec = rawSpec.split('?')[0] ?? '';
    if (spec === '') {
      return [];
    }
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const dir = dirnameRel(importerRel);
      const baseSegments = dir === '' ? [] : dir.split('/');
      const candidate = joinRelSegments(baseSegments, spec);
      if (candidate === undefined) {
        return [];
      }
      const out = new Set<string>();
      probeExtensionVariants(candidate, out);
      return [...out];
    }
    return resolveBareSpecifier(spec);
  };

  const listGoFiles = (dirRel: string): string[] => {
    const out: string[] = [];
    for (const name of listDir(dirRel)) {
      if (!name.endsWith('.go') || name.endsWith('_test.go')) {
        continue;
      }
      const rel = joinDirRel(dirRel, name);
      if (isFileRel(rel)) {
        out.push(rel);
      }
    }
    return out.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  };

  const resolveGo = (importerRel: string, spec: string): string[] => {
    let dir = dirnameRel(importerRel);
    let modulePath: string | undefined;
    let moduleDir = '';
    for (;;) {
      const modRel = joinDirRel(dir, 'go.mod');
      if (isFileRel(modRel)) {
        const text = readRel(modRel);
        if (text !== undefined) {
          for (const rawLine of text.split('\n')) {
            const line = rawLine.trim();
            const match = /^module\s+(\S+)/.exec(line);
            if (match?.[1] !== undefined) {
              modulePath = match[1];
              moduleDir = dir;
              break;
            }
          }
        }
        break;
      }
      if (dir === '') {
        break;
      }
      dir = dirnameRel(dir);
    }
    if (modulePath === undefined) {
      return [];
    }
    let suffix = '';
    if (spec === modulePath) {
      suffix = '';
    } else if (spec.startsWith(`${modulePath}/`)) {
      suffix = spec.slice(modulePath.length + 1);
    } else {
      return [];
    }
    const baseSegments = moduleDir === '' ? [] : moduleDir.split('/');
    const targetDir = joinRelSegments(baseSegments, suffix === '' ? '.' : suffix);
    if (targetDir === undefined) {
      return [];
    }
    return listGoFiles(targetDir);
  };

  const findPythonModule = (baseDir: string, segments: readonly string[]): string | undefined => {
    if (segments.length === 0) {
      const candidate = joinDirRel(baseDir, '__init__.py');
      return isFileRel(candidate) ? candidate : undefined;
    }
    const baseSegments = baseDir === '' ? [] : baseDir.split('/');
    const modSegments = [...baseSegments, ...segments];
    const modPath = modSegments.join('/');
    const pyFile = `${modPath}.py`;
    if (isFileRel(pyFile)) {
      return pyFile;
    }
    const initFile = `${modPath}/__init__.py`;
    if (isFileRel(initFile)) {
      return initFile;
    }
    return undefined;
  };

  const pythonParentInits = (
    baseDir: string,
    segments: readonly string[],
    includeBase: boolean,
  ): string[] => {
    const out: string[] = [];
    const pushIfExists = (rel: string): void => {
      if (isFileRel(rel) && !out.includes(rel)) {
        out.push(rel);
      }
    };
    if (includeBase && baseDir !== '') {
      pushIfExists(joinDirRel(baseDir, '__init__.py'));
    }
    for (let count = 1; count < segments.length; count += 1) {
      const prefixSegments = segments.slice(0, count);
      const dirSegments = [...(baseDir === '' ? [] : baseDir.split('/')), ...prefixSegments];
      pushIfExists(`${dirSegments.join('/')}/__init__.py`);
    }
    return out;
  };

  const resolvePython = (importerRel: string, spec: string): string[] => {
    let dots = 0;
    while (dots < spec.length && spec[dots] === '.') {
      dots += 1;
    }
    const rest = spec.slice(dots);
    const segments = rest === '' ? [] : rest.split('.').filter((segment) => segment !== '');
    if (dots > 0) {
      const importerDir = dirnameRel(importerRel);
      let baseSegments = importerDir === '' ? [] : importerDir.split('/');
      for (let level = 1; level < dots; level += 1) {
        if (baseSegments.length === 0) {
          return [];
        }
        baseSegments = baseSegments.slice(0, -1);
      }
      const candidateBase = baseSegments.join('/');
      const target = findPythonModule(candidateBase, segments);
      if (target === undefined) {
        return [];
      }
      const parents = pythonParentInits(candidateBase, segments, true);
      return [target, ...parents.filter((parent) => parent !== target)];
    }
    if (segments.length === 0) {
      return [];
    }
    const bases: string[] = [];
    const addBase = (base: string): void => {
      if (!bases.includes(base)) {
        bases.push(base);
      }
    };
    addBase('');
    addBase('src');
    const importerDir = dirnameRel(importerRel);
    if (importerDir !== '') {
      const dirSegments = importerDir.split('/');
      for (let count = 1; count <= dirSegments.length; count += 1) {
        addBase(dirSegments.slice(0, count).join('/'));
      }
    }
    for (const base of bases) {
      const target = findPythonModule(base, segments);
      if (target !== undefined) {
        const parents = pythonParentInits(base, segments, false);
        return [target, ...parents.filter((parent) => parent !== target)];
      }
    }
    return [];
  };

  // Normalise and dedupe entrypoints, preserving given order.
  const normalizedEntrypoints: string[] = [];
  const seenEntrypoints = new Set<string>();
  for (const entrypoint of options.entrypoints) {
    const normalized = normalizeRepoRelative(entrypoint);
    if (normalized !== undefined && !seenEntrypoints.has(normalized)) {
      seenEntrypoints.add(normalized);
      normalizedEntrypoints.push(normalized);
    }
  }
  const visited = new Set<string>();
  const queue: QueueItem[] = [];
  const enqueue = (file: string, depth: number): void => {
    if (depth > maxDepth || visited.has(file)) {
      return;
    }
    visited.add(file);
    queue.push({ file, depth });
  };

  const seedDirectory = (dirRaw: string): number => {
    const dir = dirRaw === '.' ? '' : dirRaw;
    const names = listDir(dir);
    const candidates = new Set<string>();
    const goFiles = names.filter((name) => {
      if (!name.endsWith('.go') || name.endsWith('_test.go')) {
        return false;
      }
      return isFileRel(joinDirRel(dir, name));
    });
    if (goFiles.length > 0) {
      for (const name of goFiles) {
        candidates.add(joinDirRel(dir, name));
      }
    } else {
      for (const name of names) {
        if (name.startsWith('index.') && JS_EXTENSION_SET.has(getExtension(name))) {
          const rel = joinDirRel(dir, name);
          if (isFileRel(rel)) {
            candidates.add(rel);
          }
        }
      }
      for (const pythonName of ['__main__.py', '__init__.py']) {
        const rel = joinDirRel(dir, pythonName);
        if (isFileRel(rel)) {
          candidates.add(rel);
        }
      }
      if (candidates.size === 0) {
        for (const name of names) {
          const rel = joinDirRel(dir, name);
          if (!isFileRel(rel) || !SUPPORTED_EXTENSION_SET.has(getExtension(rel))) {
            continue;
          }
          if (isTestOrNonRuntimePath(name)) {
            continue;
          }
          candidates.add(rel);
        }
      }
    }
    for (const rel of candidates) {
      enqueue(rel, 0);
    }
    return candidates.size;
  };

  const entrypointsChecked: string[] = [];
  for (const entrypoint of normalizedEntrypoints) {
    const kind = statRel(entrypoint);
    if (kind === 'file' || kind === 'other') {
      entrypointsChecked.push(entrypoint);
      if (kind === 'file') {
        enqueue(entrypoint, 0);
      }
    } else if (kind === 'dir' && seedDirectory(entrypoint) > 0) {
      entrypointsChecked.push(entrypoint);
    }
  }
  const checked = entrypointsChecked.length > 0;

  let head = 0;
  while (head < queue.length) {
    const item = queue[head] ?? { file: '', depth: 0 };
    head += 1;
    if (item.file === '' || item.depth >= maxDepth) {
      continue;
    }
    // Imported assets (models, images, styles) are reachable but never read.
    const ext = getExtension(item.file);
    if (!SUPPORTED_EXTENSION_SET.has(ext)) {
      continue;
    }
    const content = readRel(item.file);
    if (content === undefined) {
      continue;
    }
    if (JS_EXTENSION_SET.has(ext)) {
      for (const specifier of extractStaticDependencies(item.file, content)) {
        for (const target of resolveJavaScript(item.file, specifier)) {
          enqueue(target, item.depth + 1);
        }
      }
    } else if (ext === '.go') {
      for (const specifier of extractStaticDependencies(item.file, content)) {
        for (const target of resolveGo(item.file, specifier)) {
          enqueue(target, item.depth + 1);
        }
      }
      for (const sibling of listGoFiles(dirnameRel(item.file))) {
        enqueue(sibling, item.depth + 1);
      }
    } else if (ext === '.py') {
      for (const specifier of extractStaticDependencies(item.file, content)) {
        for (const target of resolvePython(item.file, specifier)) {
          enqueue(target, item.depth + 1);
        }
      }
    }
  }

  const ignorePatterns = (options.ignorePaths ?? [])
    .map((pattern) => normalizeIgnorePattern(pattern))
    .filter((pattern) => pattern !== '');

  const normalizedChanged: string[] = [];
  const seenChanged = new Set<string>();
  for (const changed of options.changedFiles) {
    const normalized = normalizeRepoRelative(changed);
    if (normalized !== undefined && !seenChanged.has(normalized)) {
      seenChanged.add(normalized);
      normalizedChanged.push(normalized);
    }
  }

  const ignoredFiles: string[] = [];
  const unreachableFiles: ReachabilityFinding[] = [];
  for (const file of normalizedChanged) {
    if (statRel(file) === 'missing') {
      continue;
    }
    if (seenEntrypoints.has(file) || visited.has(file)) {
      continue;
    }
    const ignored =
      ignorePatterns.some((pattern) => pathMatchesPattern(pattern, file)) ||
      isTestOrNonRuntimePath(file) ||
      !SUPPORTED_EXTENSION_SET.has(getExtension(file));
    if (ignored) {
      ignoredFiles.push(file);
      continue;
    }
    if (!checked) {
      continue;
    }
    unreachableFiles.push({
      file,
      reason: 'unreachable_from_entrypoints',
      entrypoints_checked: [...entrypointsChecked],
    });
  }

  ignoredFiles.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  unreachableFiles.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  return {
    checked,
    entrypoints_checked: entrypointsChecked,
    reachable_files: [...visited].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    unreachable_files: unreachableFiles,
    ignored_files: ignoredFiles,
  };
}
