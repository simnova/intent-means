/**
 * Pure helpers for integrating parallel branches into one worktree.
 *
 * No I/O and no runtime imports: the CLI loads this file directly through
 * Node type stripping, so it must stay free of runtime imports, enums and
 * namespaces. The type-only import below is erased by type stripping.
 */

import type { ManifestCoChangeWarning } from './co-change.js';
import type { EvidenceSummary, ReachabilityResult } from './evidence-reachability.js';
import type { SemanticMismatchWarning } from './semantic-mismatch.js';
import { trimChars } from './trim-chars.js';

export type IntegrationMode = 'batch' | 'per-branch';
export type IntegrationOrder = 'auto' | 'ours-first' | 'theirs-first';

export interface ParallelIntegrationConfig {
  refs: string[];
  mode: IntegrationMode;
  prepareCommands?: string[];
  prepareParallel?: boolean;
  fullTestCommand?: string;
  lockPath?: string;
  lockTimeoutMs?: number;
  minTestCount?: number;
  order?: IntegrationOrder;
  commitMessagePrefix?: string;
  reportPath?: string;
  testCountPatterns?: string[];
}

export type RefStatus = 'pending' | 'merged' | 'combined' | 'already-merged' | 'failed';

export interface RefResolution {
  ref: string;
  sha: string;
  status: RefStatus;
  commit?: string;
  sectionsCombined?: number;
}

export interface PhaseTimings {
  mergeMs: number;
  combineMs: number;
  prepareMs: number;
  commitMs: number;
  lockWaitMs: number;
  fullTestMs: number;
  totalMs: number;
}

/**
 * What `count` actually counts. `file-count` evidence (the `spine-files`
 * tier and `vitest-files`) counts test *files* reported by a runner wrapper,
 * not individual tests; it is labelled as such so reports and the zero-test
 * guard never present it as a literal test count. `package-count` evidence
 * (`go-test-packages`) likewise counts Go *packages* with an `ok` summary
 * line, not individual tests.
 */
export type TestCountEvidence = 'test-count' | 'file-count' | 'package-count' | 'none';

export interface TestCountResult {
  detected: boolean;
  count: number;
  matchedPattern: string | null;
  evidence?: TestCountEvidence;
  /**
   * Per-runner breakdown of the detected result. Present whenever a
   * runner is detected (single-runner results included), with one entry
   * per runner that fired, ordered by first appearance in the output.
   * `count`/`matchedPattern`/`evidence` always describe the counted
   * total and keep their legacy values: only `test-count` entries (or
   * `file-count` entries for a file-count result, or the package count
   * for a package-only result) are summed into it, so a
   * `package-count` entry reported alongside another runner is never
   * mixed into the test total.
   */
  runners?: Array<{ matchedPattern: string; evidence: TestCountEvidence; count: number }>;
  timedOutPatterns?: string[];
}

interface RunnerEntry {
  matchedPattern: string;
  evidence: TestCountEvidence;
  count: number;
  firstIndex: number;
}

/**
 * Runs one custom pattern over the full test output and returns one raw count
 * token per match (the named `count` group, else the first participating
 * capture group, else ''), [] when nothing matched, or 'timeout' when
 * execution was cut off.
 */
export type CustomPatternMatcher = (
  source: string,
  flags: string,
  text: string,
) => readonly string[] | 'timeout';

export type IntegrationStage =
  | 'config'
  | 'preflight'
  | 'merge'
  | 'combine'
  | 'prepare'
  | 'commit'
  | 'lock'
  | 'full-test'
  | 'zero-test-guard'
  | 'co-change-check'
  | 'semantic-check'
  | 'reachability-check'
  | 'done';

export interface IntegrationReport {
  status: 'success' | 'failed' | 'dry-run' | 'running';
  exitCode: number | null;
  stage: IntegrationStage;
  mode: IntegrationMode;
  repo: string;
  branch?: string | null;
  baseSha: string | null;
  headSha: string | null;
  refs: RefResolution[];
  timings: PhaseTimings;
  tests:
    | (TestCountResult & {
        command: string;
        exitCode: number | null;
        minTestCount: number;
      })
    | null;
  conflictedFiles: string[];
  /**
   * Additive: present only when the repo manifest declares co-change pairs.
   * Empty when every declared pair was touched on both sides (or neither).
   */
  co_change_warnings?: ManifestCoChangeWarning[];
  /**
   * Additive: present when the semantic check ran (omitted only with
   * `--no-semantic-check`). Empty when no drift or contract violation
   * was found.
   */
  semantic_warnings?: SemanticMismatchWarning[];
  /**
   * Additive: present only when an evidence tier was configured (CLI or
   * manifest `test.evidence_tier`).
   */
  evidence?: EvidenceSummary;
  /**
   * Additive: present only when entrypoints were configured and the
   * reachability check ran.
   */
  reachability?: Pick<ReachabilityResult, 'checked' | 'entrypoints_checked' | 'unreachable_files'>;
  error: string | null;
  recoveryHint: string | null;
  startedAt: string;
  finishedAt: string | null;
}

const DEFAULT_COMMIT_MESSAGE_PREFIX = 'chore(integrate):';

const ALLOWED_CONFIG_KEYS = new Set([
  'commitMessagePrefix',
  'fullTestCommand',
  'lockPath',
  'lockTimeoutMs',
  'minTestCount',
  'mode',
  'order',
  'prepareCommands',
  'prepareParallel',
  'refs',
  'reportPath',
  'testCountPatterns',
]);

const MODE_VALUES: readonly string[] = ['batch', 'per-branch'];
const ORDER_VALUES: readonly string[] = ['auto', 'ours-first', 'theirs-first'];

// Lowercase needles (checked case-insensitively) paired with the spelling to
// show in error messages.
const HOOK_BYPASS_MARKERS: readonly (readonly [string, string])[] = [
  ['--no-verify', '--no-verify'],
  ['husky=0', 'HUSKY=0'],
  ['husky_skip_hooks=', 'HUSKY_SKIP_HOOKS='],
  ['core.hookspath', 'core.hooksPath'],
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasWhitespaceOrControl(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 32 || code === 127 || /\s/.test(ch)) {
      return true;
    }
  }
  return false;
}

function isShortFlagWithN(token: string): boolean {
  return (
    token.length > 1 && token.startsWith('-') && !token.startsWith('--') && token.includes('n')
  );
}

// `-n` only bypasses hooks as a short flag after `git ... commit`. Splitting
// into shell segments first keeps `head -n`, `sed -n` and `pytest -n` legal.
function hasGitCommitShortNFlag(text: string): boolean {
  const segments = text.split(/[;&|\n\r]+/);
  for (const segment of segments) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .filter((token) => token !== '');
    const gitIndex = tokens.findIndex((token) => token === 'git' || token.endsWith('/git'));
    if (gitIndex < 0) {
      continue;
    }
    const commitIndex = tokens.indexOf('commit', gitIndex + 1);
    if (commitIndex < 0) {
      continue;
    }
    for (const token of tokens.slice(commitIndex + 1)) {
      if (isShortFlagWithN(token)) {
        return true;
      }
    }
  }
  return false;
}

function collectHookBypassErrors(text: string, field: string, errors: string[]): void {
  const lower = text.toLowerCase();
  for (const [needle, display] of HOOK_BYPASS_MARKERS) {
    if (lower.includes(needle)) {
      errors.push(`${field} must not contain hook bypass "${display}"`);
    }
  }
  if (hasGitCommitShortNFlag(text)) {
    errors.push(`${field} must not use "git commit -n" (hook bypass)`);
  }
}

function validateRefs(value: unknown, errors: string[]): void {
  if (value === undefined) {
    errors.push('refs is required');
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('refs must be a non-empty array of strings');
    return;
  }
  if (value.length === 0) {
    errors.push('refs must be a non-empty array');
    return;
  }
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const field = `refs[${index}]`;
    const raw: unknown = value[index];
    if (typeof raw !== 'string') {
      errors.push(`${field} must be a string`);
      continue;
    }
    const ref = raw.trim();
    if (ref === '') {
      errors.push(`${field} must be a non-blank string`);
      continue;
    }
    if (ref.startsWith('-')) {
      errors.push(`${field} must not begin with "-"`);
    }
    if (hasWhitespaceOrControl(ref)) {
      errors.push(`${field} must not contain whitespace or control characters`);
    }
    if (seen.has(ref)) {
      errors.push(`${field} duplicates an earlier ref "${ref}"`);
    } else {
      seen.add(ref);
    }
    collectHookBypassErrors(ref, field, errors);
  }
}

function validateEnumField(
  value: unknown,
  field: string,
  allowed: readonly string[],
  required: boolean,
  errors: string[],
): void {
  if (value === undefined) {
    if (required) {
      errors.push(`${field} is required`);
    }
    return;
  }
  if (typeof value !== 'string' || !allowed.includes(value)) {
    errors.push(`${field} must be one of: ${allowed.join(', ')}`);
  }
}

function validateOptionalIntegerMin(
  value: unknown,
  field: string,
  min: number,
  errors: string[],
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    errors.push(`${field} must be an integer >= ${min}`);
  }
}

function validateOptionalStringField(
  value: unknown,
  field: string,
  errors: string[],
  singleLine = false,
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'string') {
    errors.push(`${field} must be a string`);
    return;
  }
  if (value.trim() === '') {
    errors.push(`${field} must be a non-blank string`);
    return;
  }
  if (singleLine && (value.includes('\n') || value.includes('\r'))) {
    errors.push(`${field} must be a single line without newlines`);
  }
}

function validatePrepareCommands(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('prepareCommands must be an array of non-blank strings');
    return;
  }
  for (let index = 0; index < value.length; index += 1) {
    const field = `prepareCommands[${index}]`;
    const raw: unknown = value[index];
    if (typeof raw !== 'string') {
      errors.push(`${field} must be a string`);
      continue;
    }
    if (raw.trim() === '') {
      errors.push(`${field} must be a non-blank string`);
      continue;
    }
    collectHookBypassErrors(raw, field, errors);
  }
}

function isCapturingParen(source: string, index: number): boolean {
  if (source[index + 1] !== '?') {
    return true;
  }
  // Named groups `(?<name>...)` capture; lookbehinds `(?<=...)`/`(?<!...)`
  // and every other `(?...` construct do not.
  return source[index + 2] === '<' && source[index + 3] !== '=' && source[index + 3] !== '!';
}

function hasCaptureGroup(source: string): boolean {
  let inClass = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index] ?? '';
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (ch === ']') {
        inClass = false;
      }
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(' && isCapturingParen(source, index)) {
      return true;
    }
  }
  return false;
}

const MAX_TEST_COUNT_PATTERN_LENGTH = 200;

interface RegexGroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
}

// Heuristic catastrophic-backtracking scan for config-supplied patterns: a
// group quantified with `*`, `+`, or a `{m,n}` whose upper bound exceeds 1,
// whose body itself contains a quantifier or an alternation, can backtrack
// exponentially (e.g. `(a+)+end`). Escape- and character-class-aware; it is a
// fail-closed first line of defence, not a proof of safety for every pattern.
function hasDangerousQuantifier(source: string): boolean {
  const root: RegexGroupFrame = { hasQuantifier: false, hasAlternation: false };
  const stack: RegexGroupFrame[] = [root];
  let lastGroup: RegexGroupFrame | null = null;
  let prevAtom: 'none' | 'atom' | 'groupEnd' | 'quantifier' | 'alternation' | 'open' = 'none';
  const current = (): RegexGroupFrame => stack[stack.length - 1] ?? root;
  const quantifierAt = (start: number): { strong: boolean; end: number } | null => {
    const ch = source[start] ?? '';
    if (ch === '*' || ch === '+') {
      return { strong: true, end: start + 1 };
    }
    if (ch === '?') {
      return { strong: false, end: start + 1 };
    }
    if (ch === '{') {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(start));
      if (!match) {
        return null;
      }
      const upper =
        match[2] === undefined ? Number(match[1]) : match[2] === '' ? Infinity : Number(match[2]);
      return { strong: upper > 1, end: start + match[0].length };
    }
    return null;
  };
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index] ?? '';
    if (ch === '\\') {
      index += 1;
      prevAtom = 'atom';
      continue;
    }
    if (ch === '[') {
      index += 1;
      while (index < source.length && source[index] !== ']') {
        if (source[index] === '\\') {
          index += 1;
        }
        index += 1;
      }
      prevAtom = 'atom';
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      if (source[index + 1] === '?') {
        index += 2;
        if (source[index] === '<' && source[index + 1] !== '=' && source[index + 1] !== '!') {
          while (index < source.length && source[index] !== '>') {
            index += 1;
          }
        } else if (source[index] === '<') {
          index += 1;
        }
      }
      prevAtom = 'open';
      continue;
    }
    if (ch === ')') {
      const frame = stack.length > 1 ? (stack.pop() ?? root) : root;
      lastGroup = frame;
      const parent = current();
      parent.hasQuantifier = parent.hasQuantifier || frame.hasQuantifier;
      parent.hasAlternation = parent.hasAlternation || frame.hasAlternation;
      prevAtom = 'groupEnd';
      continue;
    }
    if (ch === '|') {
      current().hasAlternation = true;
      prevAtom = 'alternation';
      continue;
    }
    const quantifier = quantifierAt(index);
    if (quantifier && (prevAtom === 'atom' || prevAtom === 'groupEnd')) {
      if (
        quantifier.strong &&
        prevAtom === 'groupEnd' &&
        lastGroup &&
        (lastGroup.hasQuantifier || lastGroup.hasAlternation)
      ) {
        return true;
      }
      current().hasQuantifier = true;
      index = quantifier.end - 1;
      if (source[index + 1] === '?') {
        index += 1;
      }
      prevAtom = 'quantifier';
      continue;
    }
    prevAtom = 'atom';
  }
  return false;
}

function validateTestCountPatterns(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('testCountPatterns must be an array of regex source strings');
    return;
  }
  for (let index = 0; index < value.length; index += 1) {
    const field = `testCountPatterns[${index}]`;
    const raw: unknown = value[index];
    if (typeof raw !== 'string') {
      errors.push(`${field} must be a string`);
      continue;
    }
    if (raw.trim() === '') {
      errors.push(`${field} must be a non-blank string`);
      continue;
    }
    let compiles = true;
    try {
      const compiled = new RegExp(raw);
      if (compiled.source === '') {
        compiles = false;
      }
    } catch {
      compiles = false;
    }
    if (!compiles) {
      errors.push(`${field} must be a valid regular expression`);
      continue;
    }
    if (!hasCaptureGroup(raw)) {
      errors.push(`${field} must contain a capture group for the executed count`);
    }
    if (raw.length > MAX_TEST_COUNT_PATTERN_LENGTH) {
      errors.push(
        `${field} must be at most ${MAX_TEST_COUNT_PATTERN_LENGTH} characters (backtracking risk)`,
      );
    }
    if (hasDangerousQuantifier(raw)) {
      errors.push(
        `${field} must not contain a quantified group whose body contains a quantifier or alternation (backtracking risk)`,
      );
    }
  }
}

export function validateIntegrationConfig(config: unknown): string[] {
  if (!isPlainObject(config)) {
    return ['config must be a plain object'];
  }
  const errors: string[] = [];

  for (const key of Object.keys(config)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      errors.push(`config has unknown key "${key}"`);
    }
  }

  validateRefs(config.refs, errors);
  validateEnumField(config.mode, 'mode', MODE_VALUES, true, errors);
  validateEnumField(config.order, 'order', ORDER_VALUES, false, errors);
  validateOptionalIntegerMin(config.lockTimeoutMs, 'lockTimeoutMs', 0, errors);
  validateOptionalIntegerMin(config.minTestCount, 'minTestCount', 1, errors);
  validateOptionalStringField(config.lockPath, 'lockPath', errors);
  validateOptionalStringField(config.reportPath, 'reportPath', errors);
  validateOptionalStringField(config.fullTestCommand, 'fullTestCommand', errors);
  validateOptionalStringField(config.commitMessagePrefix, 'commitMessagePrefix', errors, true);
  validatePrepareCommands(config.prepareCommands, errors);
  if (config.prepareParallel !== undefined && typeof config.prepareParallel !== 'boolean') {
    errors.push('prepareParallel must be a boolean');
  }
  validateTestCountPatterns(config.testCountPatterns, errors);

  const fullTestCommand: unknown = config.fullTestCommand;
  if (typeof fullTestCommand === 'string' && fullTestCommand.trim() !== '') {
    collectHookBypassErrors(fullTestCommand, 'fullTestCommand', errors);
  }
  const prefix: unknown = config.commitMessagePrefix;
  if (typeof prefix === 'string' && prefix.trim() !== '') {
    collectHookBypassErrors(prefix, 'commitMessagePrefix', errors);
  }

  return errors;
}

const ESCAPE = String.fromCharCode(27);
const BELL = String.fromCharCode(7);
const ANSI_PATTERN = new RegExp(
  `${ESCAPE}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BELL}${ESCAPE}]*(?:${BELL}|${ESCAPE}\\\\)|[ -/]*[@-~])`,
  'g',
);

function normalizeOutput(output: string): string {
  return output.replace(ANSI_PATTERN, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// Bounded, properly grouped count token. The previous `[\d,]*` shape is
// quadratic on long digit/comma chains; this form either consumes a valid
// grouped number or a plain digit run and rejects trailing commas.
const COUNT_TOKEN_SOURCE = String.raw`\d{1,3}(?:,\d{3})+|\d+`;
const MAX_COUNT_DIGITS = 15;

function parseCountToken(token: string | undefined): number {
  if (token === undefined) {
    return 0;
  }
  const digits = token.replace(/,/g, '');
  if (!/^\d+$/.test(digits) || digits.length > MAX_COUNT_DIGITS) {
    return 0;
  }
  const parsed = Number(digits);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function sumPassedAndFailed(text: string): number {
  const pattern = new RegExp(`(${COUNT_TOKEN_SOURCE})\\s+(passed|failed)\\b`, 'gi');
  let total = 0;
  for (const match of text.matchAll(pattern)) {
    total += parseCountToken(match[1]);
  }
  return total;
}

function countGenericPassed(text: string): number | null {
  const pattern = new RegExp(`(${COUNT_TOKEN_SOURCE})\\s+passed\\b`, 'gi');
  let total = 0;
  let found = false;
  for (const match of text.matchAll(pattern)) {
    found = true;
    total += parseCountToken(match[1]);
  }
  return found ? total : null;
}

function customPatternFlags(pattern: string | RegExp): string {
  const existing = pattern instanceof RegExp ? pattern.flags : '';
  const flags = new Set<string>(['g', 'm']);
  for (const flag of existing) {
    if (flag !== 'y') {
      flags.add(flag);
    }
  }
  return [...flags].join('');
}

function defaultCustomPatternMatcher(
  source: string,
  flags: string,
  text: string,
): readonly string[] {
  const regex = new RegExp(source, flags);
  const tokens: string[] = [];
  for (const match of text.matchAll(regex)) {
    // A named `count` group wins; otherwise the first capture group that
    // participated (alternation branches leave earlier groups undefined,
    // so reading only group 1 would report a detected zero).
    const named = match.groups?.count;
    const token = named !== undefined ? named : match.slice(1).find((group) => group !== undefined);
    tokens.push(token ?? '');
  }
  return tokens;
}

function parseWithCustomPatterns(
  text: string,
  patterns: readonly (string | RegExp)[],
  matchCustomPattern: CustomPatternMatcher | undefined,
  timedOutPatterns: string[],
): TestCountResult | null {
  const matcher = matchCustomPattern ?? defaultCustomPatternMatcher;
  for (const pattern of patterns) {
    const source = pattern instanceof RegExp ? pattern.source : pattern;
    // Defence in depth for direct API callers that bypass config validation:
    // never execute a pattern flagged as backtracking-prone.
    if (source.length > MAX_TEST_COUNT_PATTERN_LENGTH || hasDangerousQuantifier(source)) {
      continue;
    }
    const tokens = matcher(source, customPatternFlags(pattern), text);
    if (tokens === 'timeout') {
      timedOutPatterns.push(source);
      continue;
    }
    if (tokens.length > 0) {
      let count = 0;
      for (const token of tokens) {
        count += parseCountToken(token);
      }
      return {
        detected: true,
        count,
        matchedPattern: source,
        evidence: 'test-count',
        runners: [{ matchedPattern: source, evidence: 'test-count', count }],
      };
    }
  }
  return null;
}

// The rest of a line after a leading `name:task:`, or null without one. When the
// first word has more colons, the last pair counts.
function afterTaskPrefix(line: string): string | null {
  const word = /^\S+/.exec(line)?.[0] ?? '';
  const last = word.lastIndexOf(':');
  if (last < 3) {
    return null;
  }
  const first = word.lastIndexOf(':', last - 2);
  if (first < 1) {
    return null;
  }
  const rest = line.slice(word.indexOf(':', first + 2) + 1).trimStart();
  return /[\n\r\u2028\u2029]/.test(rest) ? null : rest;
}

// Turbo prefixes lines with the package and task, like `@scope/pkg:test: `.
// A Jest `Tests:` line has no inner colon, so it is kept intact.
function stripTurboPrefix(line: string): string {
  let result = line.trimStart();
  for (let count = 0; count < 3; count += 1) {
    const rest = afterTaskPrefix(result);
    if (rest === null) {
      break;
    }
    result = rest;
  }
  return result;
}

interface LineTierMatch {
  label: string;
  count: number;
  evidence: TestCountEvidence;
}

function isTestSummaryRest(rest: string): boolean {
  const trimmed = rest.trim();
  if (/^no tests\b/i.test(trimmed)) {
    return true;
  }
  return new RegExp(
    `^(?:${COUNT_TOKEN_SOURCE})\\s+(?:failed|passed|skipped|todo|total)\\b`,
    'i',
  ).test(trimmed);
}

function classifyTestsLine(line: string): LineTierMatch | null {
  const match = /\bTests(\s*:|\s)(.*)$/i.exec(line.trimEnd());
  if (!match) {
    return null;
  }
  const rest = match[2] ?? '';
  if (!isTestSummaryRest(rest)) {
    return null;
  }
  const separator = match[1] ?? '';
  const label = separator.includes(':') ? 'jest-tests' : 'vitest-tests';
  return { label, count: sumPassedAndFailed(rest), evidence: 'test-count' };
}

const NODE_TEST_LINE_PATTERN = new RegExp(
  `^(?:#\\s*|\\u2139\\uFE0F?\\s*)?(pass|fail)\\s+(${COUNT_TOKEN_SOURCE})$`,
  'iu',
);

const PYTEST_COUNT_WORDS = 'failed|passed|skipped|warnings?|errors?|xfailed|xpassed|deselected';

function parsePytestBody(body: string): number | null {
  const pattern = new RegExp(`(${COUNT_TOKEN_SOURCE})\\s+(${PYTEST_COUNT_WORDS})\\b`, 'gi');
  let count = 0;
  let found = false;
  for (const match of body.matchAll(pattern)) {
    found = true;
    const word = (match[2] ?? '').toLowerCase();
    if (word === 'passed' || word === 'failed') {
      count += parseCountToken(match[1]);
    }
  }
  if (!found) {
    return null;
  }
  const leftover = body.replace(
    new RegExp(`(?:${COUNT_TOKEN_SOURCE})\\s+(?:${PYTEST_COUNT_WORDS})\\b`, 'gi'),
    '',
  );
  if (/[^\s,]/.test(leftover)) {
    return null;
  }
  return count;
}

function parsePytestSummaryCount(line: string): number | null {
  const trimmed = line.trim();
  if (trimmed === '') {
    return null;
  }
  const decorated = trimmed.startsWith('=') || trimmed.endsWith('=');
  const undecorated = trimChars(trimmed, '=').trim();
  const inMatch = /\sin\s+[\d.]+\s*s$/i.exec(undecorated);
  const body = inMatch ? undecorated.slice(0, inMatch.index).trimEnd() : undecorated;
  if (!inMatch && !decorated) {
    return null;
  }
  return parsePytestBody(body);
}

// A source-location log prefix (`foo_test.go:10: --- PASS: fake ...`, as
// printed by `t.Log` under `go test -v`) is not a turbo prefix, even
// though stripTurboPrefix would strip it: letting it through would turn
// quoted log text into a summary line and over-count. Turbo prefixes
// are `pkg:task` with a non-numeric task segment, so they never match.
// A turbo prefix may precede the source location
// (`pkg:test: foo_test.go:10: ...`), so check for the source location
// after each single turbo-prefix strip (the same strip stripTurboPrefix
// applies) and before the strip that would eat the location itself.
// Applied at every tier (custom, Go JSON, test, file, package) so
// quoted `Test Files ...` or `ok <pkg> ...` text cannot manufacture
// evidence either. A line whose (possibly turbo-stripped) text starts
// with `{` is a Go JSON event candidate, never a source location: the
// timestamp inside compact JSON (`"Time":"...T01:00:00..."`) would
// otherwise match the location pattern.
function isSourceLocationLine(rawLine: string): boolean {
  let line = rawLine.trim();
  for (let count = 0; count < 4; count += 1) {
    if (line.startsWith('{')) {
      return false;
    }
    if (/^\S+:\d+:/.test(line)) {
      return true;
    }
    const rest = afterTaskPrefix(line);
    if (rest === null || rest === line) {
      return false;
    }
    line = rest.trimStart();
  }
  return !line.startsWith('{') && /^\S+:\d+:/.test(line);
}

function classifyTestLevelLine(rawLine: string): LineTierMatch | null {
  const line = stripTurboPrefix(rawLine).trim();
  if (line === '') {
    return null;
  }
  if (isSourceLocationLine(rawLine)) {
    return null;
  }
  const nodeMatch = NODE_TEST_LINE_PATTERN.exec(line);
  if (nodeMatch) {
    return { label: 'node-test', count: parseCountToken(nodeMatch[2]), evidence: 'test-count' };
  }
  const testsLine = classifyTestsLine(line);
  if (testsLine) {
    return testsLine;
  }
  const pytestCount = parsePytestSummaryCount(line);
  if (pytestCount !== null) {
    return { label: 'pytest', count: pytestCount, evidence: 'test-count' };
  }
  // `go test -v` prints one `--- PASS: <name> (<secs>s)` line per passing
  // test (subtests are indented and count too, as with `-json`); trimming
  // first is what lets the anchored pattern match indented subtests.
  if (/^--- PASS: \S+ \(\d+(?:\.\d+)?s\)$/.test(line)) {
    return { label: 'go-test-verbose', count: 1, evidence: 'test-count' };
  }
  return null;
}

function classifyFileLevelLine(rawLine: string): LineTierMatch | null {
  const line = stripTurboPrefix(rawLine).trim();
  if (line === '' || isSourceLocationLine(rawLine)) {
    return null;
  }
  const testFilesMatch = /\bTest Files(\s*:|\s)(.*)$/i.exec(line.trimEnd());
  if (testFilesMatch) {
    const rest = testFilesMatch[2] ?? '';
    if (isTestSummaryRest(rest)) {
      return { label: 'vitest-files', count: sumPassedAndFailed(rest), evidence: 'file-count' };
    }
  }
  return null;
}

interface GoTestEvent {
  passingTest: boolean;
}

// `go test -json` emits one JSON event per line. Try the raw trimmed line
// first, then the text starting at the first '{' (everything before it is a
// turbo prefix): applying stripTurboPrefix to the JSON itself would eat
// into the `{"Time":"2026-...:`field and corrupt the line. Only lines
// starting with '{' are parsed and malformed JSON is ignored. An event is
// an object with a string Action and a string Package or Test; it passes a
// test only when Action is 'pass' and Test is a non-empty string
// (subtests have their own pass events). Callers must drop event lines
// from every later built-in step: their Output text can contain misleading
// strings like "Tests  5 passed" or "--- PASS:".
function parseGoTestEvent(line: string): GoTestEvent | null {
  if (!line.includes('{')) {
    return null;
  }
  const trimmed = line.trim();
  const candidates: string[] = [];
  if (trimmed.startsWith('{')) {
    candidates.push(trimmed);
  }
  const braceIndex = line.indexOf('{');
  if (braceIndex > 0) {
    const afterPrefix = line.slice(braceIndex).trim();
    if (afterPrefix !== trimmed) {
      candidates.push(afterPrefix);
    }
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith('{')) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.Action !== 'string') {
      continue;
    }
    if (typeof record.Package !== 'string' && typeof record.Test !== 'string') {
      continue;
    }
    return {
      passingTest:
        record.Action === 'pass' && typeof record.Test === 'string' && record.Test !== '',
    };
  }
  return null;
}

// `go test` default output prints one `ok <pkg> <secs>` (or `(cached)`)
// summary line per package. A matching line that
// also says "[no tests to run]" is detected with count 0 for that package,
// so the guard still fires when no package actually ran a test. Lines
// like "?   pkg [no test files]" and FAIL summaries never match.
function parseGoTestPackages(
  lines: readonly string[],
): { result: TestCountResult; firstIndex: number } | null {
  let found = false;
  let count = 0;
  let firstIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    if (isSourceLocationLine(rawLine)) {
      continue;
    }
    const line = stripTurboPrefix(rawLine).trim();
    if (!/^ok\s+\S+\s+(?:[\d.]+s|\(cached\))/.test(line)) {
      continue;
    }
    if (!found) {
      firstIndex = index;
    }
    found = true;
    if (!line.includes('[no tests to run]')) {
      count += 1;
    }
  }
  if (!found) {
    return null;
  }
  return {
    result: {
      detected: true,
      count,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    },
    firstIndex,
  };
}

function nodeTestDotCandidate(line: string): string | null {
  // No leading indentation in the unprefixed line: an indented line is
  // rejected outright, while a turbo-prefixed line starts with its prefix.
  if (line === '' || /\s/.test(line.charAt(0))) {
    return null;
  }
  const stripped = stripTurboPrefix(line);
  return /^[.X]+$/.test(stripped) ? stripped : null;
}

/**
 * `node --test --test-reporter=dot` prints one '.' per pass and 'X' per
 * fail with no spaces, wraps after max(columns, 20) characters, and ends
 * with a newline (real output for 25 tests at minimum width is 20 dots,
 * newline, 5 dots, newline). Exact rule:
 * - Candidate line: after ANSI removal (done by normalizeOutput) and turbo
 *   prefix removal, the whole line is only [.X]+ (no spaces or other text,
 *   no leading indentation in the unprefixed line).
 * - A run is zero or more consecutive candidate lines of one equal width
 *   W >= 20, then optionally one shorter candidate line that ends the run.
 *   A candidate line of different, larger width starts a new run.
 * - A run counts only when it has at least 4 characters in total and at
 *   least one '.', so "...", "..", "." and "XXXX" never match. The count
 *   is the number of '.' characters. Runs sum.
 * Consequence: a dot-only suite with fewer than 4 tests is undetected and
 * the guard fails closed; use another reporter or a custom pattern.
 * (pytest -q dot lines like "....  [100%]" are not candidates and have a
 * summary line anyway.)
 */
function countNodeTestDot(lines: readonly string[]): { count: number; firstIndex: number } | null {
  let total = 0;
  let firstIndex = -1;
  let inRun = false;
  let runWidth: number | null = null;
  let runChars = 0;
  let runDots = 0;
  let runStartIndex = -1;
  const flushRun = (): void => {
    if (inRun && runChars >= 4 && runDots > 0) {
      if (firstIndex < 0) {
        firstIndex = runStartIndex;
      }
      total += runDots;
    }
    inRun = false;
    runWidth = null;
    runChars = 0;
    runDots = 0;
    runStartIndex = -1;
  };
  const addToRun = (candidate: string): void => {
    inRun = true;
    runChars += candidate.length;
    for (const ch of candidate) {
      if (ch === '.') {
        runDots += 1;
      }
    }
  };
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const candidate = nodeTestDotCandidate(lines[lineIndex] ?? '');
    if (candidate === null) {
      flushRun();
      continue;
    }
    const width = candidate.length;
    if (!inRun) {
      runStartIndex = lineIndex;
      if (width >= 20) {
        runWidth = width;
        addToRun(candidate);
      } else {
        // Zero full-width lines plus the one shorter line that ends a run.
        addToRun(candidate);
        flushRun();
      }
      continue;
    }
    const currentWidth: number = runWidth ?? 0;
    if (width === currentWidth) {
      addToRun(candidate);
    } else if (width < currentWidth) {
      addToRun(candidate);
      flushRun();
    } else {
      // A different, larger width starts a new run.
      flushRun();
      runStartIndex = lineIndex;
      runWidth = width;
      addToRun(candidate);
    }
  }
  flushRun();
  return firstIndex >= 0 ? { count: total, firstIndex } : null;
}

// Actual `pnpm spine` output (OpenClinXR): the runner prints only
// `<check> PASS <secs>` on stdout and discards child summaries, but its
// checks log per-check test *file* counts before passing, e.g.
// `unit: mode=full includedFiles=725 selectedTestFiles=725`,
// `admin-ui: @scope/pkg files=48 ranTestFiles=48 exit=0`, and
// `python: 35 files, 0 known red tests reported`. Summing those disjoint
// counters (725 + 48 + 15 + 3 + 35 = 826 on the C1 log) is file-count
// evidence, labelled `spine-files`/`file-count` — never a test count.
// Non-numeric values (`selectedTestFiles=unknown` in affected mode when the
// runner's own regexes miss) contribute nothing.
const SPINE_FILE_SOURCES: readonly string[] = [
  String.raw`\bselectedTestFiles=(${COUNT_TOKEN_SOURCE})\b`,
  String.raw`\branTestFiles=(${COUNT_TOKEN_SOURCE})\b`,
  String.raw`\bpython:\s*(${COUNT_TOKEN_SOURCE})\s+files\b`,
  String.raw`(${COUNT_TOKEN_SOURCE})\s+of\s+(?:${COUNT_TOKEN_SOURCE})\s+files\b`,
];

function countSpineFiles(lines: readonly string[]): { count: number; firstIndex: number } | null {
  const text = lines.join('\n');
  let total = 0;
  let found = false;
  for (const source of SPINE_FILE_SOURCES) {
    for (const match of text.matchAll(new RegExp(source, 'gi'))) {
      found = true;
      total += parseCountToken(match[1]);
    }
  }
  if (!found) {
    return null;
  }
  const firstIndex = lines.findIndex((line) =>
    SPINE_FILE_SOURCES.some((source) => new RegExp(source, 'i').test(line)),
  );
  return { count: total, firstIndex: Math.max(firstIndex, 0) };
}

function scanLinesForTier(
  lines: readonly string[],
  classify: (line: string) => LineTierMatch | null,
): TestCountResult & { firstIndex: number } {
  let label: string | null = null;
  let evidence: TestCountEvidence = 'none';
  let count = 0;
  let firstIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const match = classify(lines[index] ?? '');
    if (!match) {
      continue;
    }
    if (label === null) {
      label = match.label;
      evidence = match.evidence;
      firstIndex = index;
    }
    count += match.count;
  }
  if (label === null) {
    return { detected: false, count: 0, matchedPattern: null, evidence: 'none', firstIndex: -1 };
  }
  return { detected: true, count, matchedPattern: label, evidence, firstIndex };
}

const ZERO_TEST_MARKERS: readonly string[] = [
  'no test files found',
  'no tests found',
  'no tests ran',
];

function hasZeroTestMarker(lines: readonly string[]): boolean {
  return lines.some((line) => {
    const lower = line.toLowerCase();
    return ZERO_TEST_MARKERS.some((marker) => lower.includes(marker));
  });
}

export function parseExecutedTestCount(
  output: string,
  customPatterns?: readonly (string | RegExp)[],
  matchCustomPattern?: CustomPatternMatcher,
): TestCountResult {
  const text = normalizeOutput(output);
  const timedOutPatterns: string[] = [];
  const withTimedOutPatterns = (result: TestCountResult): TestCountResult => {
    if (timedOutPatterns.length > 0) {
      result.timedOutPatterns = [...timedOutPatterns];
    }
    return result;
  };

  // Custom patterns run on the same source-location-filtered text as
  // every built-in tier, so quoted log text cannot manufacture a count
  // here either.
  const patterns = customPatterns ?? [];
  const customText =
    patterns.length > 0
      ? text
          .split('\n')
          .filter((line) => !isSourceLocationLine(line))
          .join('\n')
      : text;
  const custom = parseWithCustomPatterns(
    customText,
    patterns,
    matchCustomPattern,
    timedOutPatterns,
  );
  if (custom !== null) {
    return withTimedOutPatterns(custom);
  }

  const lines = text.split('\n');

  // Test-level tier, scanned in line order so the first label wins and
  // evidence sums across runners in polyglot output. `go test -json`
  // event lines are consumed here (one count per passing test event) and
  // removed from `filteredLines`, so every later built-in step sees only
  // the remaining text and cannot be misled by an event's Output field.
  // Counts are accumulated per label so a polyglot aggregate can report
  // each runner separately in `runners`.
  let hasGoTestEvent = false;
  const filteredLines: string[] = [];
  const filteredIndices: number[] = [];
  const testEntriesByLabel = new Map<string, RunnerEntry>();
  const addTestEntry = (
    label: string,
    evidence: TestCountEvidence,
    count: number,
    firstIndex: number,
  ): void => {
    const existing = testEntriesByLabel.get(label);
    if (existing) {
      existing.count += count;
    } else {
      testEntriesByLabel.set(label, { matchedPattern: label, evidence, count, firstIndex });
    }
  };
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    // Drop source-location/quoted lines before Go JSON parsing and every
    // later tier (file, package, spine, dot, generic) so quoted summary
    // text in a log line cannot manufacture evidence at any tier, not
    // just the test tier. A source-location prefix before a JSON event
    // (`foo_test.go:10: {"Action":"pass",...}`) is quoted log text, not
    // an event.
    if (isSourceLocationLine(line)) {
      continue;
    }
    const goEvent = parseGoTestEvent(line);
    if (goEvent !== null) {
      hasGoTestEvent = true;
      if (goEvent.passingTest) {
        addTestEntry('go-test-json', 'test-count', 1, lineIndex);
      }
      continue;
    }
    filteredLines.push(line);
    filteredIndices.push(lineIndex);
    const match = classifyTestLevelLine(line);
    if (match !== null) {
      addTestEntry(match.label, match.evidence, match.count, lineIndex);
    }
  }
  const filteredText = filteredLines.join('\n');
  const originalIndex = (filteredIndex: number): number =>
    filteredIndices[filteredIndex] ?? filteredIndex;
  // `runners` always reports every runner that fired (single-runner
  // and same-tier multirunner results included), ordered by first
  // appearance in the output. Legacy `count`/`matchedPattern`/
  // `evidence` fields are unchanged.
  const runnersFor = (
    entries: readonly RunnerEntry[],
  ): Array<{ matchedPattern: string; evidence: TestCountEvidence; count: number }> =>
    entries.map((entry) => ({
      matchedPattern: entry.matchedPattern,
      evidence: entry.evidence,
      count: entry.count,
    }));

  // Node dot-reporter output has no summary line. It is a `test-count`
  // runner like the test-level lines above and its lines cannot overlap
  // theirs, so in polyglot output it aggregates with them (and still
  // comes before the file-level tier when it is the only evidence).
  const dot = countNodeTestDot(filteredLines);
  const countedEntries: RunnerEntry[] = [...testEntriesByLabel.values()];
  if (dot !== null) {
    countedEntries.push({
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
      count: dot.count,
      firstIndex: originalIndex(dot.firstIndex),
    });
  }
  countedEntries.sort((a, b) => a.firstIndex - b.firstIndex);

  // `go test` default summaries count packages, not tests. Alongside a
  // non-Go runner they are reported in `runners` but never added to the
  // counted test total. When a Go test-count runner is present the `ok`
  // lines are the summaries of that same Go run (verbose output ends
  // with them; json package passes are the same packages), so they are
  // suppressed entirely rather than double-presenting the same results.
  // A zero-pass go-json stream creates no entry above, so it neither
  // suppresses packages nor masks dot/test evidence from other runners.
  const goPackages = parseGoTestPackages(filteredLines);
  const hasGoTestCountEntry = countedEntries.some(
    (entry) =>
      entry.matchedPattern === 'go-test-json' || entry.matchedPattern === 'go-test-verbose',
  );
  const packagesEntry: RunnerEntry | null =
    goPackages !== null && !hasGoTestCountEntry
      ? {
          matchedPattern: 'go-test-packages',
          evidence: 'package-count',
          count: goPackages.result.count,
          firstIndex: originalIndex(goPackages.firstIndex),
        }
      : null;

  const firstCounted = countedEntries[0];
  if (firstCounted !== undefined) {
    const allEntries = packagesEntry
      ? [...countedEntries, packagesEntry].sort((a, b) => a.firstIndex - b.firstIndex)
      : countedEntries;
    const result: TestCountResult = {
      detected: true,
      count: countedEntries.reduce((sum, entry) => sum + entry.count, 0),
      matchedPattern: firstCounted.matchedPattern,
      evidence: firstCounted.evidence,
    };
    result.runners = runnersFor(allEntries);
    return withTimedOutPatterns(result);
  }

  const fileLevel = scanLinesForTier(filteredLines, classifyFileLevelLine);
  const spine = countSpineFiles(filteredLines);
  if (fileLevel.detected || spine !== null) {
    // Disjoint file-count evidence (vitest `Test Files` lines and spine
    // per-check file counters) sums; the spine label wins when present so
    // reports keep the `file-count` evidence explicit. Each source is
    // reported as its own runner. Go packages next to file-count
    // evidence are reported in `runners` only, never summed into the
    // file total (different units).
    const fileEntries: RunnerEntry[] = [];
    if (fileLevel.detected) {
      fileEntries.push({
        matchedPattern: fileLevel.matchedPattern ?? 'vitest-files',
        evidence: 'file-count',
        count: fileLevel.count,
        firstIndex: originalIndex(fileLevel.firstIndex),
      });
    }
    if (spine !== null) {
      fileEntries.push({
        matchedPattern: 'spine-files',
        evidence: 'file-count',
        count: spine.count,
        firstIndex: originalIndex(spine.firstIndex),
      });
    }
    fileEntries.sort((a, b) => a.firstIndex - b.firstIndex);
    const allEntries = packagesEntry
      ? [...fileEntries, packagesEntry].sort((a, b) => a.firstIndex - b.firstIndex)
      : fileEntries;
    const result: TestCountResult = {
      detected: true,
      count: fileEntries.reduce((sum, entry) => sum + entry.count, 0),
      matchedPattern: spine !== null ? 'spine-files' : (fileLevel.matchedPattern ?? 'none'),
      evidence: 'file-count',
      runners: runnersFor(allEntries),
    };
    return withTimedOutPatterns(result);
  }

  // `go test` default summaries alone: checked before the zero-test
  // markers so a `[no tests to run]` package is package-count evidence
  // with count 0 rather than a generic marker hit.
  if (goPackages !== null) {
    return withTimedOutPatterns({
      ...goPackages.result,
      runners: runnersFor([
        {
          matchedPattern: 'go-test-packages',
          evidence: 'package-count',
          count: goPackages.result.count,
          firstIndex: goPackages.firstIndex,
        },
      ]),
    });
  }

  if (hasGoTestEvent) {
    // Go events ran but no test passed and no other runner left test-level,
    // dot, file-level or package evidence in the non-event lines: detected
    // with count 0 so the zero-test guard fires, not undetected. This is
    // deliberately after the dot/file/package tiers above: a zero from
    // `go test -json` contributes nothing, so it must not mask executed
    // tests reported by another runner (e.g. node dot output) in the same
    // polyglot output. Event Output text stays filtered out above, so it
    // cannot manufacture that lower-tier evidence. Checked before the
    // zero markers and generic tier so a go-json zero still wins over
    // prose leftovers.
    return withTimedOutPatterns({
      detected: true,
      count: 0,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
      runners: [{ matchedPattern: 'go-test-json', evidence: 'test-count', count: 0 }],
    });
  }

  if (hasZeroTestMarker(filteredLines)) {
    return withTimedOutPatterns({
      detected: true,
      count: 0,
      matchedPattern: 'no-tests',
      evidence: 'test-count',
      runners: [{ matchedPattern: 'no-tests', evidence: 'test-count', count: 0 }],
    });
  }

  const genericCount = countGenericPassed(filteredText);
  if (genericCount !== null) {
    return withTimedOutPatterns({
      detected: true,
      count: genericCount,
      matchedPattern: 'generic-passed',
      evidence: 'test-count',
      runners: [{ matchedPattern: 'generic-passed', evidence: 'test-count', count: genericCount }],
    });
  }

  return withTimedOutPatterns({
    detected: false,
    count: 0,
    matchedPattern: null,
    evidence: 'none',
  });
}

function buildSubject(prefix: string | undefined, action: string): string {
  const resolved = (prefix ?? DEFAULT_COMMIT_MESSAGE_PREFIX).trim();
  if (resolved.includes('\n') || resolved.includes('\r')) {
    throw new Error('commit message prefix must be a single line without newlines');
  }
  return resolved === '' ? action : `${resolved} ${action}`;
}

// Defence in depth for direct kernel callers: a ref/sha containing whitespace
// or newlines could forge `Integrated-Ref:` trailers in the subject/body.
function assertTrailerSafe(value: string, field: string): void {
  if (value.trim() === '' || hasWhitespaceOrControl(value)) {
    throw new Error(`${field} must be a non-blank string without whitespace or control characters`);
  }
}

export function buildBatchCommitMessage(
  refs: readonly Pick<RefResolution, 'ref' | 'sha'>[],
  prefix?: string,
): string {
  if (refs.length === 0) {
    throw new Error('buildBatchCommitMessage requires at least one ref (refs array is empty)');
  }
  for (const entry of refs) {
    assertTrailerSafe(entry.ref, 'ref');
    assertTrailerSafe(entry.sha, 'sha');
  }
  const noun = refs.length === 1 ? 'branch' : 'branches';
  const subject = buildSubject(prefix, `combine ${refs.length} parallel ${noun}`);
  const trailers = refs.map((entry) => `Integrated-Ref: ${entry.ref} ${entry.sha}`);
  return `${subject}\n\n${trailers.join('\n')}`;
}

export function buildPerBranchCommitMessage(ref: string, sha: string, prefix?: string): string {
  assertTrailerSafe(ref, 'ref');
  assertTrailerSafe(sha, 'sha');
  const subject = buildSubject(prefix, `merge ${ref}`);
  return `${subject}\n\nIntegrated-Ref: ${ref} ${sha}`;
}

function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) ? ms : 0;
  if (safe < 1000) {
    return `${Math.round(safe)}ms`;
  }
  const seconds = (safe / 1000).toFixed(1);
  const trimmed = seconds.endsWith('.0') ? seconds.slice(0, -2) : seconds;
  return `${trimmed}s`;
}

function formatRefLine(ref: RefResolution): string {
  let line = `- ${ref.ref} ${ref.sha} ${ref.status}`;
  if (ref.commit !== undefined) {
    line += ` commit=${ref.commit}`;
  }
  if (ref.sectionsCombined !== undefined) {
    line += ` sectionsCombined=${ref.sectionsCombined}`;
  }
  return line;
}

function formatTestsLine(tests: IntegrationReport['tests']): string {
  if (tests === null) {
    return 'Tests: not run';
  }
  const detection = tests.detected ? 'detected' : 'not detected';
  const pattern = tests.matchedPattern ?? 'none';
  const evidence = tests.evidence ?? 'test-count';
  const unit =
    evidence === 'file-count'
      ? 'file(s) counted (file-count evidence)'
      : evidence === 'package-count'
        ? 'package(s) counted (package-count evidence)'
        : 'executed';
  return `Tests: ${tests.count} ${unit} (${detection}); evidence: ${evidence}; exit code: ${tests.exitCode}; minTestCount: ${tests.minTestCount}; pattern: ${pattern}; command: ${tests.command}`;
}

export function summarizeIntegrationReport(report: IntegrationReport): string {
  const lines: string[] = [];
  lines.push(
    `Integration ${report.status} at stage ${report.stage}${report.exitCode === null ? '' : ` (exit code ${report.exitCode})`}`,
  );

  let modeLine = `Mode: ${report.mode}`;
  if (report.baseSha !== null) {
    modeLine += `; base ${report.baseSha}`;
  }
  if (report.headSha !== null) {
    modeLine += `; head ${report.headSha}`;
  }
  lines.push(modeLine);

  if (report.refs.length === 0) {
    lines.push('Refs: none');
  } else {
    lines.push('Refs:');
    for (const ref of report.refs) {
      lines.push(formatRefLine(ref));
    }
  }

  const timings = report.timings;
  lines.push(
    `Timings: merge ${formatDuration(timings.mergeMs)}, combine ${formatDuration(timings.combineMs)}, prepare ${formatDuration(timings.prepareMs)}, commit ${formatDuration(timings.commitMs)}, lock wait ${formatDuration(timings.lockWaitMs)}, full-test ${formatDuration(timings.fullTestMs)}, total ${formatDuration(timings.totalMs)}`,
  );

  lines.push(formatTestsLine(report.tests));

  const runners = report.tests?.runners;
  if (runners && runners.length > 0) {
    lines.push(
      `Test runners: ${runners
        .map((runner) => `${runner.matchedPattern} ${runner.count} (${runner.evidence})`)
        .join(', ')}`,
    );
  }
  if (report.tests?.timedOutPatterns && report.tests.timedOutPatterns.length > 0) {
    lines.push(
      `Warning: custom test count pattern(s) timed out and were ignored: ${report.tests.timedOutPatterns.join(', ')}`,
    );
  }
  if (report.conflictedFiles.length > 0) {
    lines.push(`Conflicted files: ${report.conflictedFiles.join(', ')}`);
  }
  if (report.co_change_warnings) {
    if (report.co_change_warnings.length === 0) {
      lines.push('Co-change warnings: none');
    } else {
      for (const warning of report.co_change_warnings) {
        lines.push(`Co-change warning: ${warning.message}`);
      }
    }
  }
  if (report.semantic_warnings) {
    if (report.semantic_warnings.length === 0) {
      lines.push('Semantic warnings: none');
    } else {
      for (const warning of report.semantic_warnings) {
        lines.push(`Semantic warning: ${warning.summary}`);
      }
    }
  }
  if (report.error !== null && report.error !== '') {
    lines.push(`Error: ${report.error}`);
  }
  if (report.recoveryHint !== null && report.recoveryHint !== '') {
    lines.push(`Recovery hint: ${report.recoveryHint}`);
  }

  return lines.join('\n');
}
