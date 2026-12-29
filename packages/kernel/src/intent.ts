import { IntentMeansError } from './errors.js';
import { normalizePrefix, type RepoPath, sortRepoPaths } from './paths.js';
import { rfc8785Sha256 } from './rfc8785.js';
import type { DomainProfile, HardConstraint, Outcome, ReviewSurface } from './types.js';

const REVIEW_SURFACES: ReviewSurface[] = ['web_reviewed', 'headset_worn', 'automated'];

function parseRequiresReviewSurface(value: unknown, field: string): ReviewSurface | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || !(REVIEW_SURFACES as string[]).includes(value)) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      `${field} must be one of web_reviewed, headset_worn, automated`,
    );
  }
  return value as ReviewSurface;
}

function parseOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a string`);
  }
  return value;
}

function parseWatchPaths(value: unknown, field: string, required: boolean): RepoPath[] {
  if (value === undefined) {
    if (required) {
      throw new IntentMeansError('VALIDATION_ERROR', `${field} is required`);
    }
    return [];
  }
  if (!Array.isArray(value)) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be an array`);
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new IntentMeansError('VALIDATION_ERROR', `${field}[${index}] must be an object`);
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.github_repo_id !== 'number' || typeof row.prefix !== 'string') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `${field}[${index}] requires github_repo_id and prefix`,
      );
    }
    if (!Number.isSafeInteger(row.github_repo_id) || row.github_repo_id <= 0) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `${field}[${index}].github_repo_id must be a positive safe integer`,
      );
    }
    return { github_repo_id: row.github_repo_id, prefix: normalizePrefix(row.prefix) };
  });
}

function outcomeDefinitionSha256(outcome: {
  id: string;
  observable: string;
  proof: string;
  watch_paths?: RepoPath[];
  surface?: string;
  parent_outcome_id?: string;
  domain?: string;
  requires_review_surface?: ReviewSurface;
}): string {
  const payload: Record<string, unknown> = {
    id: outcome.id,
    observable: outcome.observable,
    proof: outcome.proof,
    watch_paths: sortRepoPaths(outcome.watch_paths ?? []),
  };
  if (outcome.surface !== undefined) {
    payload.surface = outcome.surface;
  }
  if (outcome.parent_outcome_id !== undefined) {
    payload.parent_outcome_id = outcome.parent_outcome_id;
  }
  if (outcome.domain !== undefined) {
    payload.domain = outcome.domain;
  }
  if (outcome.requires_review_surface !== undefined) {
    payload.requires_review_surface = outcome.requires_review_surface;
  }
  return rfc8785Sha256(payload);
}

function constraintDefinitionSha256(constraint: {
  id: string;
  invariant: string;
  watch_paths: RepoPath[];
  surface: string | null;
  blocks_merge: boolean;
  requires_review_surface?: ReviewSurface;
}): string {
  const payload: Record<string, unknown> = {
    id: constraint.id,
    invariant: constraint.invariant,
    watch_paths: sortRepoPaths(constraint.watch_paths),
    surface: constraint.surface,
    blocks_merge: constraint.blocks_merge,
  };
  if (constraint.requires_review_surface !== undefined) {
    payload.requires_review_surface = constraint.requires_review_surface;
  }
  return rfc8785Sha256(payload);
}

export function parseOutcomes(input: unknown, profile: DomainProfile): Outcome[] {
  if (!Array.isArray(input)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'outcomes must be an array');
  }
  const ids = new Set<string>();
  const outcomes = input.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new IntentMeansError('VALIDATION_ERROR', `outcomes[${index}] must be an object`);
    }
    const row = entry as Record<string, unknown>;
    if (
      typeof row.id !== 'string' ||
      typeof row.observable !== 'string' ||
      typeof row.proof !== 'string'
    ) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `outcomes[${index}] requires id, observable, proof`,
      );
    }
    if (row.id.trim() === '') {
      throw new IntentMeansError('VALIDATION_ERROR', `outcomes[${index}].id must not be empty`);
    }
    if (ids.has(row.id)) {
      throw new IntentMeansError('VALIDATION_ERROR', `duplicate outcome id ${row.id}`);
    }
    ids.add(row.id);
    const status = row.status ?? 'active';
    if (status !== 'active' && status !== 'achieved' && status !== 'retired') {
      throw new IntentMeansError('VALIDATION_ERROR', `outcomes[${index}].status is invalid`);
    }
    const watchPaths = parseWatchPaths(row.watch_paths, `outcomes[${index}].watch_paths`, false);
    const surface = parseOptionalString(row.surface, `outcomes[${index}].surface`);
    if (surface !== undefined && !profile.surfaces.some((item) => item.id === surface)) {
      throw new IntentMeansError('VALIDATION_ERROR', `outcomes[${index}].surface is unknown`);
    }
    const rationale = parseOptionalString(row.rationale, `outcomes[${index}].rationale`);
    const outcome: Outcome = {
      id: row.id,
      definition_sha256: '',
      observable: row.observable,
      proof: row.proof,
      status,
    };
    if (watchPaths.length > 0) {
      outcome.watch_paths = watchPaths;
    }
    if (surface !== undefined) {
      outcome.surface = surface;
    }
    if (rationale !== undefined) {
      outcome.rationale = rationale;
    }
    if (row.parent_outcome_id !== undefined && row.parent_outcome_id !== null) {
      if (typeof row.parent_outcome_id !== 'string' || row.parent_outcome_id.length === 0) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `outcomes[${index}].parent_outcome_id must be a string`,
        );
      }
      outcome.parent_outcome_id = row.parent_outcome_id;
    }
    if (row.domain !== undefined && row.domain !== null) {
      if (typeof row.domain !== 'string' || row.domain.length === 0) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `outcomes[${index}].domain must be a string`,
        );
      }
      outcome.domain = row.domain;
    }
    const outcomeReviewSurface = parseRequiresReviewSurface(
      row.requires_review_surface,
      `outcomes[${index}].requires_review_surface`,
    );
    if (outcomeReviewSurface !== undefined) {
      outcome.requires_review_surface = outcomeReviewSurface;
    }
    return outcome;
  });

  const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
  for (const outcome of outcomes) {
    const parentId = outcome.parent_outcome_id;
    if (parentId === undefined) {
      continue;
    }
    if (parentId === outcome.id) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `outcome ${outcome.id} cannot be its own parent`,
      );
    }
    if (!byId.has(parentId)) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `outcome ${outcome.id} references unknown parent_outcome_id ${parentId}`,
      );
    }
  }
  // Cycle detection.
  for (const outcome of outcomes) {
    const visited = new Set<string>();
    let current: string | undefined = outcome.id;
    while (current !== undefined) {
      if (visited.has(current)) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `outcome hierarchy contains a cycle at ${outcome.id}`,
        );
      }
      visited.add(current);
      current = byId.get(current)?.parent_outcome_id;
    }
  }

  for (const outcome of outcomes) {
    outcome.definition_sha256 = outcomeDefinitionSha256(outcome);
  }
  return outcomes;
}

export function parseConstraints(input: unknown, profile: DomainProfile): HardConstraint[] {
  if (!Array.isArray(input)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'constraints must be an array');
  }
  const ids = new Set<string>();
  return input.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new IntentMeansError('VALIDATION_ERROR', `constraints[${index}] must be an object`);
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.invariant !== 'string') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `constraints[${index}] requires id and invariant`,
      );
    }
    if (row.id.trim() === '') {
      throw new IntentMeansError('VALIDATION_ERROR', `constraints[${index}].id must not be empty`);
    }
    if (ids.has(row.id)) {
      throw new IntentMeansError('VALIDATION_ERROR', `duplicate constraint id ${row.id}`);
    }
    ids.add(row.id);
    const status = row.status ?? 'active';
    if (status !== 'active' && status !== 'retired') {
      throw new IntentMeansError('VALIDATION_ERROR', `constraints[${index}].status is invalid`);
    }
    const watchPaths = parseWatchPaths(row.watch_paths, `constraints[${index}].watch_paths`, true);
    const surface = row.surface === undefined ? null : row.surface;
    if (surface !== null && typeof surface !== 'string') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `constraints[${index}].surface must be string or null`,
      );
    }
    if (typeof surface === 'string' && !profile.surfaces.some((item) => item.id === surface)) {
      throw new IntentMeansError('VALIDATION_ERROR', `constraints[${index}].surface is unknown`);
    }
    if (typeof row.blocks_merge !== 'boolean') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `constraints[${index}].blocks_merge must be boolean`,
      );
    }
    if (row.blocks_merge && watchPaths.length === 0 && surface === null) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'blocks_merge: true with empty watch_paths requires surface != null',
      );
    }
    const constraint: HardConstraint = {
      id: row.id,
      definition_sha256: '',
      invariant: row.invariant,
      watch_paths: watchPaths,
      surface,
      blocks_merge: row.blocks_merge,
      status,
    };
    const rationale = parseOptionalString(row.rationale, `constraints[${index}].rationale`);
    if (rationale !== undefined) {
      constraint.rationale = rationale;
    }
    const constraintReviewSurface = parseRequiresReviewSurface(
      row.requires_review_surface,
      `constraints[${index}].requires_review_surface`,
    );
    if (constraintReviewSurface !== undefined) {
      constraint.requires_review_surface = constraintReviewSurface;
    }
    constraint.definition_sha256 = constraintDefinitionSha256(constraint);
    return constraint;
  });
}

export function parseAdvisoryList(input: unknown, field: string, max: number): string[] {
  if (!Array.isArray(input) || input.some((entry) => typeof entry !== 'string')) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a string array`);
  }
  if (input.length > max) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} exceeds max ${max}`);
  }
  return input;
}
