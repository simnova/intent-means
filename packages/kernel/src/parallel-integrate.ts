/**
 * Pure helpers for integrating parallel branches into one worktree.
 *
 * No I/O and no imports: the CLI loads this file directly through Node type
 * stripping, so it must stay free of imports, enums and namespaces.
 */

export type IntegrationMode = 'batch' | 'per-branch';
export type IntegrationOrder = 'auto' | 'ours-first' | 'theirs-first';

export interface ParallelIntegrationConfig {
  refs: string[];
  mode: IntegrationMode;
  prepareCommands?: string[];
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

export interface TestCountResult {
  detected: boolean;
  count: number;
  matchedPattern: string | null;
}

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
  | 'done';

export interface IntegrationReport {
  status: 'success' | 'failed' | 'dry-run';
  exitCode: number;
  stage: IntegrationStage;
  mode: IntegrationMode;
  repo: string;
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
  error: string | null;
  recoveryHint: string | null;
  startedAt: string;
  finishedAt: string;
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

function parseCountToken(token: string | undefined): number {
  if (token === undefined) {
    return 0;
  }
  const parsed = Number.parseInt(token.replace(/,/g, ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function sumPassedAndFailed(text: string): number {
  const pattern = /(\d[\d,]*)\s+(passed|failed)\b/gi;
  let total = 0;
  for (const match of text.matchAll(pattern)) {
    total += parseCountToken(match[1]);
  }
  return total;
}

function countGenericPassed(text: string): number | null {
  const pattern = /(\d[\d,]*)\s+passed\b/gi;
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

function parseWithCustomPatterns(
  text: string,
  patterns: readonly (string | RegExp)[],
): TestCountResult | null {
  for (const pattern of patterns) {
    const source = pattern instanceof RegExp ? pattern.source : pattern;
    const regex = new RegExp(source, customPatternFlags(pattern));
    let count = 0;
    let found = false;
    for (const match of text.matchAll(regex)) {
      found = true;
      count += parseCountToken(match[1]);
    }
    if (found) {
      return { detected: true, count, matchedPattern: source };
    }
  }
  return null;
}

// Turbo prefixes lines with the package and task, like `@scope/pkg:test: `.
// A Jest `Tests:` line has no inner colon, so it is kept intact.
function stripTurboPrefix(line: string): string {
  let result = line.trimStart();
  for (let count = 0; count < 3; count += 1) {
    const match = /^(\S+:\S+?):\s*(.*)$/.exec(result);
    if (!match) {
      break;
    }
    result = match[2] ?? result;
  }
  return result;
}

interface LineTierMatch {
  label: string;
  count: number;
}

function isTestSummaryRest(rest: string): boolean {
  const trimmed = rest.trim();
  if (/^no tests\b/i.test(trimmed)) {
    return true;
  }
  return /^\d[\d,]*\s+(?:failed|passed|skipped|todo|total)\b/i.test(trimmed);
}

function classifyTestsLine(line: string): LineTierMatch | null {
  const match = /\bTests(\s*:|\s+)\s*(.*?)\s*$/i.exec(line);
  if (!match) {
    return null;
  }
  const rest = match[2] ?? '';
  if (!isTestSummaryRest(rest)) {
    return null;
  }
  const separator = match[1] ?? '';
  const label = separator.includes(':') ? 'jest-tests' : 'vitest-tests';
  return { label, count: sumPassedAndFailed(rest) };
}

const NODE_TEST_LINE_PATTERN = /^(?:#\s*|\u2139\uFE0F?\s*)?(pass|fail)\s+(\d[\d,]*)$/iu;

const PYTEST_COUNT_WORDS = 'failed|passed|skipped|warnings?|errors?|xfailed|xpassed|deselected';

function parsePytestBody(body: string): number | null {
  const pattern = new RegExp(`(\\d[\\d,]*)\\s+(${PYTEST_COUNT_WORDS})\\b`, 'gi');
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
    new RegExp(`(\\d[\\d,]*)\\s+(?:${PYTEST_COUNT_WORDS})\\b`, 'gi'),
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
  const undecorated = trimmed.replace(/^=+/, '').replace(/=+$/, '').trim();
  const inMatch = /^(.+?)\s+in\s+[\d.]+\s*s$/i.exec(undecorated);
  const body = inMatch ? (inMatch[1] ?? '') : undecorated;
  if (!inMatch && !decorated) {
    return null;
  }
  return parsePytestBody(body);
}

function classifyTestLevelLine(rawLine: string): LineTierMatch | null {
  const line = stripTurboPrefix(rawLine).trim();
  if (line === '') {
    return null;
  }
  const nodeMatch = NODE_TEST_LINE_PATTERN.exec(line);
  if (nodeMatch) {
    return { label: 'node-test', count: parseCountToken(nodeMatch[2]) };
  }
  const testsLine = classifyTestsLine(line);
  if (testsLine) {
    return testsLine;
  }
  const pytestCount = parsePytestSummaryCount(line);
  if (pytestCount !== null) {
    return { label: 'pytest', count: pytestCount };
  }
  return null;
}

function classifyFileLevelLine(rawLine: string): LineTierMatch | null {
  const line = stripTurboPrefix(rawLine).trim();
  if (line === '') {
    return null;
  }
  const testFilesMatch = /\bTest Files(\s*:|\s+)\s*(.*?)\s*$/i.exec(line);
  if (testFilesMatch) {
    const rest = testFilesMatch[2] ?? '';
    if (isTestSummaryRest(rest)) {
      return { label: 'vitest-files', count: sumPassedAndFailed(rest) };
    }
  }
  const spineMatch = /(\d[\d,]*)\s+of\s+\d[\d,]*\s+files\b/i.exec(line);
  if (spineMatch) {
    return { label: 'spine-files', count: parseCountToken(spineMatch[1]) };
  }
  return null;
}

function scanLinesForTier(
  lines: readonly string[],
  classify: (line: string) => LineTierMatch | null,
): TestCountResult {
  let label: string | null = null;
  let count = 0;
  for (const line of lines) {
    const match = classify(line);
    if (!match) {
      continue;
    }
    if (label === null) {
      label = match.label;
    }
    count += match.count;
  }
  if (label === null) {
    return { detected: false, count: 0, matchedPattern: null };
  }
  return { detected: true, count, matchedPattern: label };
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
): TestCountResult {
  const text = normalizeOutput(output);

  const custom = parseWithCustomPatterns(text, customPatterns ?? []);
  if (custom !== null) {
    return custom;
  }

  const lines = text.split('\n');

  const testLevel = scanLinesForTier(lines, classifyTestLevelLine);
  if (testLevel.detected) {
    return testLevel;
  }

  const fileLevel = scanLinesForTier(lines, classifyFileLevelLine);
  if (fileLevel.detected) {
    return fileLevel;
  }

  if (hasZeroTestMarker(lines)) {
    return { detected: true, count: 0, matchedPattern: 'no-tests' };
  }

  const genericCount = countGenericPassed(text);
  if (genericCount !== null) {
    return { detected: true, count: genericCount, matchedPattern: 'generic-passed' };
  }

  return { detected: false, count: 0, matchedPattern: null };
}

function buildSubject(prefix: string | undefined, action: string): string {
  const resolved = (prefix ?? DEFAULT_COMMIT_MESSAGE_PREFIX).trim();
  return resolved === '' ? action : `${resolved} ${action}`;
}

export function buildBatchCommitMessage(
  refs: readonly Pick<RefResolution, 'ref' | 'sha'>[],
  prefix?: string,
): string {
  if (refs.length === 0) {
    throw new Error('buildBatchCommitMessage requires at least one ref (refs array is empty)');
  }
  const noun = refs.length === 1 ? 'branch' : 'branches';
  const subject = buildSubject(prefix, `combine ${refs.length} parallel ${noun}`);
  const trailers = refs.map((entry) => `Integrated-Ref: ${entry.ref} ${entry.sha}`);
  return `${subject}\n\n${trailers.join('\n')}`;
}

export function buildPerBranchCommitMessage(ref: string, sha: string, prefix?: string): string {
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
  return `Tests: ${tests.count} executed (${detection}); exit code: ${tests.exitCode}; minTestCount: ${tests.minTestCount}; pattern: ${pattern}; command: ${tests.command}`;
}

export function summarizeIntegrationReport(report: IntegrationReport): string {
  const lines: string[] = [];
  lines.push(
    `Integration ${report.status} at stage ${report.stage} (exit code ${report.exitCode})`,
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

  if (report.conflictedFiles.length > 0) {
    lines.push(`Conflicted files: ${report.conflictedFiles.join(', ')}`);
  }
  if (report.error !== null && report.error !== '') {
    lines.push(`Error: ${report.error}`);
  }
  if (report.recoveryHint !== null && report.recoveryHint !== '') {
    lines.push(`Recovery hint: ${report.recoveryHint}`);
  }

  return lines.join('\n');
}
