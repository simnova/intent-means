import { IntentMeansError } from './errors.js';

export interface CoChangePair {
  id: string;
  label: string;
  left_paths: string[];
  right_paths: string[];
  parity_test_paths?: string[];
  rationale: string;
}

export interface CoChangeWarning {
  pair_id: string;
  label: string;
  touched_paths: string[];
  missing_counterparts: string[];
  parity_test_paths: string[];
  rationale: string;
}

/**
 * Manifest / integration-report flavour of a co-change warning, produced by
 * `computeCoChangeWarnings` in repo-manifest.ts from glob-style manifest
 * pairs. Sharing the canonical fields via `Omit` keeps this module the
 * single source of truth; the differences are deliberate and match the
 * pre-unification shapes so neither consumer's tests change:
 * - `missing_counterparts` is renamed `expected_counterpart_paths`, and the
 *   touched/missing sides plus a human-readable `message` are added for the
 *   integration report and CLI (`id` mirrors `pair_id`).
 * - `parity_test_paths` is optional and omitted when the pair declares none,
 *   instead of always being present as an array.
 */
export type ManifestCoChangeWarning = Omit<
  CoChangeWarning,
  'missing_counterparts' | 'parity_test_paths'
> & {
  id: string;
  touched_side: 'left' | 'right';
  missing_side: 'left' | 'right';
  expected_counterpart_paths: string[];
  parity_test_paths?: string[];
  message: string;
};

export interface CoChangeEvaluationResult {
  warnings: CoChangeWarning[];
  paired_complete: string[];
}

const MAX_PATHS_PER_LIST = 50;

function normalizePath(path: string): string {
  let normalized = path
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/{2,}/g, '/').replace(/\/\.\//g, '/');
  if (normalized.endsWith('/.')) {
    normalized = normalized.slice(0, -2);
  }
  return normalized;
}

function normalizePathList(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalizedPaths: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string') {
      continue;
    }
    const normalized = normalizePath(path);
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    normalizedPaths.push(normalized);
  }
  return normalizedPaths;
}

function pathMatchesPattern(changedPath: string, pattern: string): boolean {
  if (pattern.endsWith('/')) {
    return changedPath.startsWith(pattern);
  }
  return changedPath === pattern;
}

/**
 * Whether a left and a right path cover a common file: equal paths, or a
 * directory prefix (ending in `/`) on one side covering the other.
 * Overlap involving glob patterns (`*` or `?`) is out of scope and stays
 * accepted: validatePath rejects `*`, and `?` is compared literally here.
 */
function pathsOverlap(leftPath: string, rightPath: string): boolean {
  return (
    leftPath === rightPath ||
    (leftPath.endsWith('/') && rightPath.startsWith(leftPath)) ||
    (rightPath.endsWith('/') && leftPath.startsWith(rightPath))
  );
}

function touchedPathsFor(changedPaths: readonly string[], patterns: readonly string[]): string[] {
  return changedPaths.filter((changedPath) =>
    patterns.some((pattern) => pathMatchesPattern(changedPath, pattern)),
  );
}

export function evaluateCoChangePairs(
  changedFiles: readonly string[],
  pairs: readonly CoChangePair[],
): CoChangeEvaluationResult {
  const changedPaths = normalizePathList(changedFiles ?? []);
  const warnings: CoChangeWarning[] = [];
  const pairedComplete: string[] = [];

  for (const pair of pairs ?? []) {
    if (!pair || typeof pair !== 'object') {
      continue;
    }
    const leftPaths = normalizePathList(pair.left_paths ?? []);
    const rightPaths = normalizePathList(pair.right_paths ?? []);
    const parityTestPaths = normalizePathList(pair.parity_test_paths ?? []);
    const leftTouchedPaths = touchedPathsFor(changedPaths, leftPaths);
    const rightTouchedPaths = touchedPathsFor(changedPaths, rightPaths);

    if (leftTouchedPaths.length > 0 && rightTouchedPaths.length > 0) {
      pairedComplete.push(pair.id);
    } else if (leftTouchedPaths.length > 0 || rightTouchedPaths.length > 0) {
      warnings.push({
        pair_id: pair.id,
        label: pair.label,
        touched_paths: leftTouchedPaths.length > 0 ? leftTouchedPaths : rightTouchedPaths,
        missing_counterparts: [...(leftTouchedPaths.length > 0 ? rightPaths : leftPaths)],
        parity_test_paths: [...parityTestPaths],
        rationale: pair.rationale,
      });
    }
  }

  return { warnings, paired_complete: pairedComplete };
}

function validationError(message: string): IntentMeansError {
  return new IntentMeansError('VALIDATION_ERROR', message);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError(`${field} is required`);
  }
  return value.trim();
}

function validatePath(normalizedPath: string, field: string): void {
  if (normalizedPath.length === 0 || normalizedPath === '.') {
    throw validationError(`${field} must be a non-empty path`);
  }
  if (normalizedPath.startsWith('/') || /^[A-Za-z]:\//.test(normalizedPath)) {
    throw validationError(`${field} must be a relative path: ${normalizedPath}`);
  }
  if (
    normalizedPath.includes('\0') ||
    normalizedPath.includes('\n') ||
    normalizedPath.includes('\r')
  ) {
    throw validationError(`${field} must not contain control characters`);
  }
  if (normalizedPath.includes('*')) {
    throw validationError(
      `${field} must be an exact path or a directory prefix ending in '/': ${normalizedPath}`,
    );
  }
  if (normalizedPath.split('/').includes('..')) {
    throw validationError(`${field} must not contain '..': ${normalizedPath}`);
  }
}

function parsePathList(value: unknown, field: string, options: { required: boolean }): string[] {
  if (value === undefined || value === null) {
    if (options.required) {
      throw validationError(`${field} is required`);
    }
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw validationError(`${field} must be a string array`);
  }
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of value) {
    const normalized = normalizePath(entry);
    validatePath(normalized, field);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    paths.push(normalized);
  }
  if (options.required && paths.length === 0) {
    throw validationError(`${field} must contain at least one path`);
  }
  if (paths.length > MAX_PATHS_PER_LIST) {
    throw validationError(`${field} accepts at most ${MAX_PATHS_PER_LIST} entries`);
  }
  return paths;
}

export function validateCoChangePairs(input: unknown): CoChangePair[] {
  if (!Array.isArray(input)) {
    throw validationError('co_change_pairs must be an array');
  }

  const seenIds = new Set<string>();
  return input.map((entry, index) => {
    const fieldPrefix = `co_change_pairs[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw validationError(`${fieldPrefix} must be an object`);
    }
    const body = entry as Record<string, unknown>;
    const id = requireText(body.id, `${fieldPrefix}.id`);
    if (seenIds.has(id)) {
      throw validationError(
        `duplicate ${fieldPrefix}.id "${id}": co-change pair ids must be unique`,
      );
    }
    seenIds.add(id);

    const label = requireText(body.label, `${fieldPrefix}.label`);
    const rationale = requireText(body.rationale, `${fieldPrefix}.rationale`);
    const leftPaths = parsePathList(body.left_paths, `${fieldPrefix}.left_paths`, {
      required: true,
    });
    const rightPaths = parsePathList(body.right_paths, `${fieldPrefix}.right_paths`, {
      required: true,
    });

    for (const leftPath of leftPaths) {
      const rightPath = rightPaths.find((candidate) => pathsOverlap(leftPath, candidate));
      if (rightPath !== undefined) {
        throw validationError(
          `${fieldPrefix} left_paths and right_paths must not overlap: "${leftPath}" overlaps "${rightPath}"`,
        );
      }
    }

    const hasParityTestPaths =
      body.parity_test_paths !== undefined && body.parity_test_paths !== null;
    const parityTestPaths = hasParityTestPaths
      ? parsePathList(body.parity_test_paths, `${fieldPrefix}.parity_test_paths`, {
          required: false,
        })
      : undefined;

    return {
      id,
      label,
      left_paths: leftPaths,
      right_paths: rightPaths,
      ...(parityTestPaths !== undefined ? { parity_test_paths: parityTestPaths } : {}),
      rationale,
    };
  });
}
