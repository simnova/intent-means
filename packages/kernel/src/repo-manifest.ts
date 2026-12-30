/**
 * Declarative repository onboarding via a repo-local `intentmeans.json`.
 *
 * Any repository (Go, Rust, Python, TypeScript, ...) can declare its
 * workflow mode, test command/parser, watch paths and co-change pairs
 * here instead of requiring edits to engine `*-model.ts` files.
 *
 * Like parallel-integrate.ts this module has no runtime imports (type-only
 * imports are erased), so scripts/integrate-parallel.mjs can load it
 * directly from source through Node type stripping when the built kernel
 * dist is stale or missing.
 */

import type { CoChangePair, ManifestCoChangeWarning } from './co-change.js';
import type { EvidenceTier, ReachabilityConfig } from './evidence-reachability.js';
import type { SemanticContract, SemanticMismatchMode } from './semantic-mismatch.js';
import type { EnvironmentTier, WorkflowMode } from './types.js';

export interface RepoManifestTest {
  command: string;
  parser?: string;
  environment_tier?: EnvironmentTier;
  min_test_count?: number;
  evidence_tier?: EvidenceTier;
}

/**
 * A manifest co-change pair is a canonical `CoChangePair` (see co-change.ts,
 * the single source of truth). The manifest parser below deliberately keeps
 * its own validation: it allows glob patterns (`*`, `**`, `?`) and collects
 * every problem into one error, whereas `validateCoChangePairs` accepts only
 * exact paths / `…/` directory prefixes and fails fast. The shape is shared.
 */
export type RepoManifestCoChangePair = CoChangePair;

export interface RepoManifestIntegration {
  commit_prefix?: string;
  merge_languages?: string[];
  prepare_parallel?: boolean;
}

export interface RepoManifest {
  schema_version: 1;
  project_id: string;
  repo_slug: string;
  workflow_mode: WorkflowMode;
  test?: RepoManifestTest;
  watch_paths?: string[];
  co_change_pairs?: RepoManifestCoChangePair[];
  semantic_contracts?: SemanticContract[];
  integration?: RepoManifestIntegration;
  entrypoints?: string[];
  reachability?: ReachabilityConfig;
}

const WORKFLOW_MODES: readonly WorkflowMode[] = ['pr_gated', 'trunk_direct'];
const ENVIRONMENT_TIERS: readonly EnvironmentTier[] = ['offline_ci', 'local_gpu', 'headset_live'];
const EVIDENCE_TIERS: readonly EvidenceTier[] = ['unit', 'integration', 'e2e'];
const REACHABILITY_MODES: readonly ReachabilityConfig['mode'][] = ['warn', 'block'];

const TOP_LEVEL_KEYS = new Set([
  'schema_version',
  'project_id',
  'repo_slug',
  'workflow_mode',
  'test',
  'watch_paths',
  'co_change_pairs',
  'semantic_contracts',
  'integration',
  'entrypoints',
  'reachability',
]);
const TEST_KEYS = new Set([
  'command',
  'parser',
  'environment_tier',
  'min_test_count',
  'evidence_tier',
]);
const REACHABILITY_KEYS = new Set(['mode', 'ignore_paths']);
const INTEGRATION_KEYS = new Set(['commit_prefix', 'merge_languages', 'prepare_parallel']);
const CO_CHANGE_PAIR_KEYS = new Set([
  'id',
  'label',
  'left_paths',
  'right_paths',
  'parity_test_paths',
  'rationale',
]);
const SEMANTIC_CONTRACT_KEYS = new Set([
  'id',
  'label',
  'mode',
  'left_file',
  'left_symbol',
  'left_alias_symbol',
  'right_file',
  'right_symbol',
  'rationale',
]);
const SEMANTIC_MODES: readonly SemanticMismatchMode[] = [
  'exact',
  'subset_of_left',
  'subset_of_right',
  'mapped_coverage',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function formatReceived(value: unknown): string {
  let rendered: string;
  try {
    rendered = JSON.stringify(value) ?? String(value);
  } catch {
    rendered = String(value);
  }
  return rendered.length > 80 ? `${rendered.slice(0, 77)}...` : rendered;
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

function collectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  field: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      errors.push(`${field} has unknown key "${key}"`);
    }
  }
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  field: string,
  errors: string[],
  options: { singleLine?: boolean; token?: boolean } = {},
): string {
  const value: unknown = record[key];
  if (value === undefined) {
    errors.push(`${field} is required`);
    return '';
  }
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`${field} must be a non-blank string`);
    return '';
  }
  const trimmed = value.trim();
  if (options.token && hasWhitespaceOrControl(trimmed)) {
    errors.push(`${field} must not contain whitespace or control characters`);
    return '';
  }
  if (options.singleLine && (trimmed.includes('\n') || trimmed.includes('\r'))) {
    errors.push(`${field} must be a single line without newlines`);
    return '';
  }
  return trimmed;
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  field: string,
  errors: string[],
  options: { singleLine?: boolean } = {},
): string | undefined {
  const value: unknown = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`${field} must be a non-blank string`);
    return undefined;
  }
  const trimmed = value.trim();
  if (options.singleLine && (trimmed.includes('\n') || trimmed.includes('\r'))) {
    errors.push(`${field} must be a single line without newlines`);
    return undefined;
  }
  return trimmed;
}

function parseEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
  errors: string[],
): T | undefined {
  if (value === undefined) {
    errors.push(`${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    errors.push(`${field} must be one of: ${allowed.join(', ')}`);
    return undefined;
  }
  return value as T;
}

/**
 * Normalizes one repo-relative path pattern, or pushes an error and
 * returns undefined. Leading `./` and a trailing `/` are stripped;
 * absolute paths, `..`/`.` segments, backslashes, whitespace and empty
 * segments are rejected.
 */
function normalizePathPattern(value: unknown, field: string, errors: string[]): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`${field} must be a non-blank string`);
    return undefined;
  }
  let pattern = value.trim();
  if (pattern.startsWith('./')) {
    pattern = pattern.slice(2);
  }
  if (pattern.endsWith('/') && pattern.length > 1) {
    pattern = pattern.slice(0, -1);
  }
  const reject = (): undefined => {
    errors.push(`${field} is not a valid repo-relative path pattern: ${formatReceived(value)}`);
    return undefined;
  };
  if (pattern === '' || pattern.startsWith('/') || pattern.includes('\\')) {
    return reject();
  }
  if (hasWhitespaceOrControl(pattern)) {
    return reject();
  }
  const segments = pattern.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return reject();
  }
  return pattern;
}

function parsePathList(
  value: unknown,
  field: string,
  errors: string[],
  options: { required: boolean; nonEmpty: boolean },
): string[] | undefined {
  if (value === undefined) {
    if (options.required) {
      errors.push(`${field} is required and must be a non-empty array of path patterns`);
    }
    return undefined;
  }
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of path pattern strings`);
    return undefined;
  }
  if (options.nonEmpty && value.length === 0) {
    errors.push(`${field} must be a non-empty array of path patterns`);
    return undefined;
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const normalized = normalizePathPattern(value[index], `${field}[${index}]`, errors);
    if (normalized !== undefined && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function parsePlainStringList(
  value: unknown,
  field: string,
  errors: string[],
): string[] | undefined {
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of strings`);
    return undefined;
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw: unknown = value[index];
    if (typeof raw !== 'string' || raw.trim() === '') {
      errors.push(`${field}[${index}] must be a non-blank string`);
      continue;
    }
    const trimmed = raw.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function parseMinTestCount(value: unknown, field: string, errors: string[]): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    errors.push(`${field} must be an integer >= 1`);
    return undefined;
  }
  return value;
}

function parseTestSection(value: unknown, errors: string[]): RepoManifestTest | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    errors.push('manifest.test must be a plain object');
    return undefined;
  }
  collectUnknownKeys(value, TEST_KEYS, 'manifest.test', errors);
  const command = requireString(value, 'command', 'manifest.test.command', errors);
  const parser = optionalString(value, 'parser', 'manifest.test.parser', errors);
  let environmentTier: EnvironmentTier | undefined;
  if (value.environment_tier !== undefined) {
    environmentTier = parseEnum<EnvironmentTier>(
      value.environment_tier,
      'manifest.test.environment_tier',
      ENVIRONMENT_TIERS,
      errors,
    );
  }
  const minTestCount = parseMinTestCount(
    value.min_test_count,
    'manifest.test.min_test_count',
    errors,
  );
  let evidenceTier: EvidenceTier | undefined;
  if (value.evidence_tier !== undefined) {
    evidenceTier = parseEnum<EvidenceTier>(
      value.evidence_tier,
      'manifest.test.evidence_tier',
      EVIDENCE_TIERS,
      errors,
    );
  }
  const test: RepoManifestTest = { command };
  if (parser !== undefined) {
    test.parser = parser;
  }
  if (environmentTier !== undefined) {
    test.environment_tier = environmentTier;
  }
  if (minTestCount !== undefined) {
    test.min_test_count = minTestCount;
  }
  if (evidenceTier !== undefined) {
    test.evidence_tier = evidenceTier;
  }
  return test;
}

function parseIntegrationSection(
  value: unknown,
  errors: string[],
): RepoManifestIntegration | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    errors.push('manifest.integration must be a plain object');
    return undefined;
  }
  collectUnknownKeys(value, INTEGRATION_KEYS, 'manifest.integration', errors);
  const commitPrefix = optionalString(
    value,
    'commit_prefix',
    'manifest.integration.commit_prefix',
    errors,
    { singleLine: true },
  );
  let mergeLanguages: string[] | undefined;
  if (value.merge_languages !== undefined) {
    mergeLanguages = parsePlainStringList(
      value.merge_languages,
      'manifest.integration.merge_languages',
      errors,
    );
  }
  let prepareParallel: boolean | undefined;
  if (value.prepare_parallel !== undefined) {
    if (typeof value.prepare_parallel !== 'boolean') {
      errors.push('manifest.integration.prepare_parallel must be a boolean');
    } else {
      prepareParallel = value.prepare_parallel;
    }
  }
  const integration: RepoManifestIntegration = {};
  if (commitPrefix !== undefined) {
    integration.commit_prefix = commitPrefix;
  }
  if (prepareParallel !== undefined) {
    integration.prepare_parallel = prepareParallel;
  }
  if (mergeLanguages !== undefined) {
    integration.merge_languages = mergeLanguages;
  }
  return integration;
}

/**
 * Whether two plain (non-glob) patterns cover a common path: they are
 * equal, or one is a segment-aligned parent of the other. Plain manifest
 * patterns match everything beneath them (with or without a trailing
 * slash, already stripped by normalizePathPattern), so `src` covers
 * `src/a.ts` while `src/foo` does not cover `src/foobar`.
 * Overlap involving glob patterns (`*` or `?`) is out of scope and stays
 * accepted.
 */
function plainPatternsOverlap(leftPattern: string, rightPattern: string): boolean {
  if (
    leftPattern.includes('*') ||
    leftPattern.includes('?') ||
    rightPattern.includes('*') ||
    rightPattern.includes('?')
  ) {
    return false;
  }
  return (
    leftPattern === rightPattern ||
    rightPattern.startsWith(`${leftPattern}/`) ||
    leftPattern.startsWith(`${rightPattern}/`)
  );
}

function parseCoChangePairs(
  value: unknown,
  errors: string[],
): RepoManifestCoChangePair[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    errors.push('manifest.co_change_pairs must be an array');
    return undefined;
  }
  const seenIds = new Set<string>();
  const pairs: RepoManifestCoChangePair[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const field = `manifest.co_change_pairs[${index}]`;
    const raw: unknown = value[index];
    if (!isPlainObject(raw)) {
      errors.push(`${field} must be a plain object`);
      continue;
    }
    collectUnknownKeys(raw, CO_CHANGE_PAIR_KEYS, field, errors);
    const id = requireString(raw, 'id', `${field}.id`, errors, { token: true });
    if (id !== '') {
      if (seenIds.has(id)) {
        errors.push(`${field}.id duplicates an earlier co-change pair id "${id}"`);
      } else {
        seenIds.add(id);
      }
    }
    const label = requireString(raw, 'label', `${field}.label`, errors);
    const rationale = requireString(raw, 'rationale', `${field}.rationale`, errors);
    const leftPaths = parsePathList(raw.left_paths, `${field}.left_paths`, errors, {
      required: true,
      nonEmpty: true,
    });
    const rightPaths = parsePathList(raw.right_paths, `${field}.right_paths`, errors, {
      required: true,
      nonEmpty: true,
    });
    if (leftPaths !== undefined && rightPaths !== undefined) {
      for (const leftPath of leftPaths) {
        for (const rightPath of rightPaths) {
          if (plainPatternsOverlap(leftPath, rightPath)) {
            errors.push(
              `${field}.left_paths and ${field}.right_paths must not overlap: "${leftPath}" overlaps "${rightPath}"`,
            );
          }
        }
      }
    }
    let parityTestPaths: string[] | undefined;
    if (raw.parity_test_paths !== undefined) {
      parityTestPaths = parsePathList(raw.parity_test_paths, `${field}.parity_test_paths`, errors, {
        required: false,
        nonEmpty: false,
      });
    }
    const pair: RepoManifestCoChangePair = {
      id,
      label,
      left_paths: leftPaths ?? [],
      right_paths: rightPaths ?? [],
      rationale,
    };
    if (parityTestPaths !== undefined) {
      pair.parity_test_paths = parityTestPaths;
    }
    pairs.push(pair);
  }
  return pairs;
}

function parseSemanticContracts(value: unknown, errors: string[]): SemanticContract[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    errors.push('manifest.semantic_contracts must be an array');
    return undefined;
  }
  const seenIds = new Set<string>();
  const contracts: SemanticContract[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const field = `manifest.semantic_contracts[${index}]`;
    const raw: unknown = value[index];
    if (!isPlainObject(raw)) {
      errors.push(`${field} must be a plain object`);
      continue;
    }
    collectUnknownKeys(raw, SEMANTIC_CONTRACT_KEYS, field, errors);
    const id = requireString(raw, 'id', `${field}.id`, errors, { token: true });
    if (id !== '') {
      if (seenIds.has(id)) {
        errors.push(`${field}.id duplicates an earlier semantic contract id "${id}"`);
      } else {
        seenIds.add(id);
      }
    }
    const label = optionalString(raw, 'label', `${field}.label`, errors, {
      singleLine: true,
    });
    const mode = parseEnum<SemanticMismatchMode>(raw.mode, `${field}.mode`, SEMANTIC_MODES, errors);
    const leftFile = normalizePathPattern(raw.left_file, `${field}.left_file`, errors);
    const rightFile = normalizePathPattern(raw.right_file, `${field}.right_file`, errors);
    const leftSymbol = requireString(raw, 'left_symbol', `${field}.left_symbol`, errors, {
      token: true,
    });
    const leftAliasSymbol = optionalString(
      raw,
      'left_alias_symbol',
      `${field}.left_alias_symbol`,
      errors,
    );
    if (leftAliasSymbol !== undefined && hasWhitespaceOrControl(leftAliasSymbol)) {
      errors.push(`${field}.left_alias_symbol must not contain whitespace or control characters`);
    }
    const rightSymbol = requireString(raw, 'right_symbol', `${field}.right_symbol`, errors, {
      token: true,
    });
    const rationale = optionalString(raw, 'rationale', `${field}.rationale`, errors);
    const contract: SemanticContract = {
      id,
      // Reachable only through the error-collecting parse; invalid entries
      // keep empty placeholders so every problem is reported at once.
      mode: mode as SemanticMismatchMode,
      left_file: leftFile ?? '',
      left_symbol: leftSymbol,
      right_file: rightFile ?? '',
      right_symbol: rightSymbol,
    };
    if (label !== undefined) {
      contract.label = label;
    }
    if (leftAliasSymbol !== undefined) {
      contract.left_alias_symbol = leftAliasSymbol;
    }
    if (rationale !== undefined) {
      contract.rationale = rationale;
    }
    contracts.push(contract);
  }
  return contracts;
}

function parseEntrypoints(value: unknown, errors: string[]): string[] | undefined {
  const entrypoints = parsePathList(value, 'manifest.entrypoints', errors, {
    required: false,
    nonEmpty: true,
  });
  if (entrypoints === undefined) {
    return undefined;
  }
  for (let index = 0; index < entrypoints.length; index += 1) {
    const entry = entrypoints[index] ?? '';
    if (entry.includes('*') || entry.includes('?')) {
      errors.push(
        `manifest.entrypoints[${index}] must be a concrete path without glob characters (* or ?): ${formatReceived(entry)}`,
      );
    }
  }
  return entrypoints;
}

function parseReachabilitySection(
  value: unknown,
  errors: string[],
): ReachabilityConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    errors.push('manifest.reachability must be a plain object');
    return undefined;
  }
  collectUnknownKeys(value, REACHABILITY_KEYS, 'manifest.reachability', errors);
  const mode = parseEnum<ReachabilityConfig['mode']>(
    value.mode,
    'manifest.reachability.mode',
    REACHABILITY_MODES,
    errors,
  );
  let ignorePaths: string[] | undefined;
  if (value.ignore_paths !== undefined) {
    ignorePaths = parsePathList(value.ignore_paths, 'manifest.reachability.ignore_paths', errors, {
      required: false,
      nonEmpty: false,
    });
  }
  const reachability: ReachabilityConfig = {
    // Reachable only through the error-collecting parse; invalid entries
    // keep empty placeholders so every problem is reported at once.
    mode: mode as ReachabilityConfig['mode'],
  };
  if (ignorePaths !== undefined) {
    reachability.ignore_paths = ignorePaths;
  }
  return reachability;
}

/**
 * Validates an unknown value as a repo manifest and returns a normalized
 * copy (trimmed strings, `./`-stripped path patterns, de-duplicated path
 * lists, absent optionals omitted). Throws a descriptive Error listing
 * every problem found.
 */
export function parseRepoManifest(raw: unknown): RepoManifest {
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid repo manifest: manifest must be a plain object (received ${formatReceived(raw)})`,
    );
  }
  const errors: string[] = [];
  collectUnknownKeys(raw, TOP_LEVEL_KEYS, 'manifest', errors);

  if (raw.schema_version === undefined) {
    errors.push('manifest.schema_version is required and must be 1');
  } else if (raw.schema_version !== 1) {
    errors.push(
      `manifest.schema_version must be 1 (received ${formatReceived(raw.schema_version)})`,
    );
  }

  const projectId = requireString(raw, 'project_id', 'manifest.project_id', errors, {
    token: true,
  });
  const repoSlug = requireString(raw, 'repo_slug', 'manifest.repo_slug', errors, {
    token: true,
  });
  const workflowMode = parseEnum<WorkflowMode>(
    raw.workflow_mode,
    'manifest.workflow_mode',
    WORKFLOW_MODES,
    errors,
  );

  const test = parseTestSection(raw.test, errors);
  const watchPaths = parsePathList(raw.watch_paths, 'manifest.watch_paths', errors, {
    required: false,
    nonEmpty: false,
  });
  const coChangePairs = parseCoChangePairs(raw.co_change_pairs, errors);
  const semanticContracts = parseSemanticContracts(raw.semantic_contracts, errors);
  const integration = parseIntegrationSection(raw.integration, errors);
  const entrypoints = parseEntrypoints(raw.entrypoints, errors);
  const reachability = parseReachabilitySection(raw.reachability, errors);

  if (errors.length > 0) {
    throw new Error(`Invalid repo manifest: ${errors.join('; ')}`);
  }

  const manifest: RepoManifest = {
    schema_version: 1,
    project_id: projectId,
    repo_slug: repoSlug,
    // Reachable only with no errors, so workflowMode was valid.
    workflow_mode: workflowMode as WorkflowMode,
  };
  if (test !== undefined) {
    manifest.test = test;
  }
  if (watchPaths !== undefined) {
    manifest.watch_paths = watchPaths;
  }
  if (coChangePairs !== undefined) {
    manifest.co_change_pairs = coChangePairs;
  }
  if (semanticContracts !== undefined) {
    manifest.semantic_contracts = semanticContracts;
  }
  if (integration !== undefined) {
    manifest.integration = integration;
  }
  if (entrypoints !== undefined) {
    manifest.entrypoints = entrypoints;
  }
  if (reachability !== undefined) {
    manifest.reachability = reachability;
  }
  return manifest;
}

/**
 * Alias for `parseRepoManifest`: validates an unknown value as a repo
 * manifest (including any `semantic_contracts`) and returns the normalized
 * manifest, throwing a descriptive Error listing every problem found.
 */
export function validateRepoManifest(raw: unknown): RepoManifest {
  return parseRepoManifest(raw);
}

export function loadRepoManifestFromJson(jsonText: string): RepoManifest {
  if (typeof jsonText !== 'string') {
    throw new Error(
      `Invalid repo manifest: expected JSON text (string), received ${formatReceived(jsonText)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid repo manifest: invalid JSON: ${detail}`);
  }
  return parseRepoManifest(parsed);
}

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

function normalizeChangedPath(filePath: string): string {
  let normalized = filePath.trim();
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * Whether a changed file matches one manifest path pattern. Glob
 * patterns (`*`, `**`, `?`) match the whole path; a plain pattern also
 * matches everything under it as a directory prefix, so `src/foo`
 * covers `src/foo/bar.ts`.
 */
function pathMatchesPattern(pattern: string, filePath: string): boolean {
  const normalizedPattern = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
  if (normalizedPattern.includes('*') || normalizedPattern.includes('?')) {
    return globMatches(normalizedPattern, filePath);
  }
  return filePath === normalizedPattern || filePath.startsWith(`${normalizedPattern}/`);
}

/**
 * Reports every declared pair touched on exactly one side by the changed
 * files. Both-sides and neither-side pairs are silent.
 */
export function computeCoChangeWarnings(
  pairs: readonly RepoManifestCoChangePair[],
  changedFiles: readonly string[],
): ManifestCoChangeWarning[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const rawPath of changedFiles) {
    const normalized = normalizeChangedPath(rawPath);
    if (normalized !== '' && !seen.has(normalized)) {
      seen.add(normalized);
      files.push(normalized);
    }
  }

  const warnings: ManifestCoChangeWarning[] = [];
  for (const pair of pairs) {
    const leftTouched = files.filter((file) =>
      pair.left_paths.some((pattern) => pathMatchesPattern(pattern, file)),
    );
    const rightTouched = files.filter((file) =>
      pair.right_paths.some((pattern) => pathMatchesPattern(pattern, file)),
    );
    const leftOnly = leftTouched.length > 0 && rightTouched.length === 0;
    const rightOnly = rightTouched.length > 0 && leftTouched.length === 0;
    if (!leftOnly && !rightOnly) {
      continue;
    }
    const touchedSide: 'left' | 'right' = leftTouched.length > 0 ? 'left' : 'right';
    const missingSide: 'left' | 'right' = touchedSide === 'left' ? 'right' : 'left';
    const touchedPaths = touchedSide === 'left' ? leftTouched : rightTouched;
    const expectedCounterpartPaths = [
      ...(missingSide === 'left' ? pair.left_paths : pair.right_paths),
    ];
    const parityNote =
      pair.parity_test_paths && pair.parity_test_paths.length > 0
        ? ` Parity test paths: ${pair.parity_test_paths.join(', ')}.`
        : '';
    const message =
      `co-change pair "${pair.id}" (${pair.label}): ${touchedSide} side changed ` +
      `(${touchedPaths.join(', ')}) but ${missingSide} side did not ` +
      `(${expectedCounterpartPaths.join(', ')}).${parityNote} ${pair.rationale}`;
    const warning: ManifestCoChangeWarning = {
      id: pair.id,
      pair_id: pair.id,
      label: pair.label,
      touched_side: touchedSide,
      missing_side: missingSide,
      touched_paths: [...touchedPaths],
      expected_counterpart_paths: expectedCounterpartPaths,
      rationale: pair.rationale,
      message,
    };
    if (pair.parity_test_paths && pair.parity_test_paths.length > 0) {
      warning.parity_test_paths = [...pair.parity_test_paths];
    }
    warnings.push(warning);
  }
  return warnings;
}
