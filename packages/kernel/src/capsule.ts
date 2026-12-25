import { capsuleDecision, DECISION_STATUS_RANK } from './decision.js';
import {
  type BoundedContext,
  type GlossaryTerm,
  publicBoundedContext,
  publicGlossaryTerm,
  rankBoundedContexts,
  rankGlossaryTerms,
} from './domain-model.js';
import { anyPathMatches, filterRepoPrefixes, prefixesOverlap } from './paths.js';
import { rfc8785Sha256 } from './rfc8785.js';
import type { DecisionRecord, HardConstraint, IntentSnapshot, Outcome } from './types.js';

export type CapsuleRequest = {
  github_repo_id?: number;
  repo_full_name?: string;
  paths?: string[];
  outcome_ids?: string[];
  surface?: string;
  include_rationale?: boolean;
  include_all_matched?: boolean;
  include_all_decisions?: boolean;
  include_all_outcomes?: boolean;
  if_none_match?: string;
};

type CapsuleException = {
  id: string;
  github_repo_id: number | null;
  scope_type: string;
  scope_value: unknown;
  expires_at: string;
};

type CapsuleScope = {
  github_repo_id: number;
  branch: string;
  holder_id: string;
  outcome_id: string;
  paths: string[];
};

type CapsuleRepoHealth = {
  github_repo_id: number;
  repo_full_name: string;
  default_branch: string;
  enforcement_status: string;
  default_branch_protection: {
    status: 'protected' | 'unprotected' | 'unknown';
    checked_at: string | null;
  };
  default_branch_ci: {
    status: 'green' | 'red' | 'unknown';
    last_green_sha: string | null;
    last_checked_sha: string | null;
    consecutive_red_count: number;
    failing_checks: Array<{ name: string; url?: string }>;
    updated_at: string | null;
  };
};

type Capsule = {
  etag: string;
  intent_version: number;
  truncated: boolean;
  total_outcomes: number;
  total_constraints: number;
  purpose: string;
  end_state: string;
  outcomes: Array<Record<string, unknown>>;
  constraints: Array<Record<string, unknown>>;
  forbidden: string[];
  unlocked: string[];
  exceptions: CapsuleException[];
  branch_scopes: CapsuleScope[];
  decisions: Array<Record<string, unknown>>;
  repos: CapsuleRepoHealth[];
  bounded_contexts: Array<Record<string, unknown>>;
  ubiquitous_language: Array<Record<string, unknown>>;
};

function outcomeMatches(
  outcome: Outcome,
  githubRepoId: number | undefined,
  paths: string[] | undefined,
  outcomeIds: string[] | undefined,
): { matched: boolean; pathMatched: boolean; emptyWatch: boolean } {
  if (outcome.status !== 'active') {
    return { matched: false, pathMatched: false, emptyWatch: false };
  }
  if (outcomeIds && outcomeIds.length > 0 && !outcomeIds.includes(outcome.id)) {
    return { matched: false, pathMatched: false, emptyWatch: false };
  }
  const prefixes =
    githubRepoId === undefined
      ? (outcome.watch_paths ?? []).map((entry) => entry.prefix)
      : filterRepoPrefixes(outcome.watch_paths, githubRepoId);
  const emptyWatch = (outcome.watch_paths ?? []).length === 0;
  if (!paths || paths.length === 0) {
    return { matched: true, pathMatched: false, emptyWatch };
  }
  const pathMatched = prefixes.length > 0 && anyPathMatches(paths, prefixes);
  return { matched: pathMatched || emptyWatch, pathMatched, emptyWatch };
}

function constraintMatches(
  constraint: HardConstraint,
  githubRepoId: number | undefined,
  paths: string[] | undefined,
): { matched: boolean; pathMatched: boolean } {
  if (constraint.status !== 'active') {
    return { matched: false, pathMatched: false };
  }
  const prefixes =
    githubRepoId === undefined
      ? constraint.watch_paths.map((entry) => entry.prefix)
      : filterRepoPrefixes(constraint.watch_paths, githubRepoId);
  if (!paths || paths.length === 0) {
    return { matched: true, pathMatched: false };
  }
  const pathMatched = prefixes.length > 0 && anyPathMatches(paths, prefixes);
  const pathless = constraint.watch_paths.length === 0;
  return { matched: pathMatched || pathless, pathMatched };
}

function publicOutcome(outcome: Outcome, includeRationale: boolean): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: outcome.id,
    definition_sha256: outcome.definition_sha256,
    observable: outcome.observable,
    proof: outcome.proof,
    surface: outcome.surface ?? null,
    status: outcome.status,
  };
  if (outcome.watch_paths) {
    row.watch_paths = outcome.watch_paths;
  }
  if (outcome.parent_outcome_id !== undefined) {
    row.parent_outcome_id = outcome.parent_outcome_id;
  }
  if (outcome.domain !== undefined) {
    row.domain = outcome.domain;
  }
  if (includeRationale && outcome.rationale) {
    row.rationale = outcome.rationale;
  }
  return row;
}

function publicConstraint(
  constraint: HardConstraint,
  includeRationale: boolean,
): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: constraint.id,
    definition_sha256: constraint.definition_sha256,
    invariant: constraint.invariant,
    watch_paths: constraint.watch_paths,
    surface: constraint.surface,
    blocks_merge: constraint.blocks_merge,
  };
  if (includeRationale && constraint.rationale) {
    row.rationale = constraint.rationale;
  }
  return row;
}

export function buildCapsule(args: {
  request: CapsuleRequest;
  intent: IntentSnapshot;
  exceptions: CapsuleException[];
  branchScopes: CapsuleScope[];
  decisions?: DecisionRecord[];
  repos?: CapsuleRepoHealth[];
  boundedContexts?: BoundedContext[];
  glossaryTerms?: GlossaryTerm[];
}): Capsule {
  const { request, intent, exceptions, branchScopes } = args;
  const decisions = args.decisions ?? [];
  const boundedContexts = args.boundedContexts ?? [];
  const glossaryTerms = args.glossaryTerms ?? [];
  const includeRationale = request.include_rationale === true;
  const paths = request.paths;
  const githubRepoId = request.github_repo_id;
  const repos = [...(args.repos ?? [])]
    .filter((repo) => githubRepoId === undefined || repo.github_repo_id === githubRepoId)
    .sort((left, right) => left.repo_full_name.localeCompare(right.repo_full_name));
  const truncatedRepos = repos.length > 10;

  const rankedOutcomes = intent.outcomes
    .map((outcome) => ({
      outcome,
      ...outcomeMatches(outcome, githubRepoId, paths, request.outcome_ids),
    }))
    .filter((row) => row.matched)
    .sort((left, right) => {
      if (left.pathMatched !== right.pathMatched) {
        return left.pathMatched ? -1 : 1;
      }
      if (left.emptyWatch !== right.emptyWatch) {
        return left.emptyWatch ? 1 : -1;
      }
      return left.outcome.id.localeCompare(right.outcome.id);
    });

  const rankedConstraints = intent.constraints
    .map((constraint) => ({ constraint, ...constraintMatches(constraint, githubRepoId, paths) }))
    .filter((row) => row.matched)
    .sort((left, right) => {
      if (left.pathMatched !== right.pathMatched) {
        return left.pathMatched ? -1 : 1;
      }
      return left.constraint.id.localeCompare(right.constraint.id);
    });

  const outcomeCap = request.include_all_outcomes ? rankedOutcomes.length : 5;
  const constraintCap = request.include_all_matched ? rankedConstraints.length : 15;
  const truncatedOutcomes = rankedOutcomes.length > outcomeCap;
  const truncatedConstraints = rankedConstraints.length > constraintCap;
  const selectedOutcomes = rankedOutcomes
    .slice(0, outcomeCap)
    .map((row) => publicOutcome(row.outcome, includeRationale));
  const selectedConstraints = rankedConstraints
    .slice(0, constraintCap)
    .map((row) => publicConstraint(row.constraint, includeRationale));

  const activeExceptions = [...exceptions]
    .sort(
      (left, right) =>
        left.expires_at.localeCompare(right.expires_at) || left.id.localeCompare(right.id),
    )
    .slice(0, 10);

  const rankedScopes = [...branchScopes]
    .filter((scope) => githubRepoId === undefined || scope.github_repo_id === githubRepoId)
    .sort((left, right) => {
      const leftOverlap =
        paths && paths.length > 0
          ? paths.some((path) => left.paths.some((prefix) => prefixesOverlap(path, prefix)))
          : false;
      const rightOverlap =
        paths && paths.length > 0
          ? paths.some((path) => right.paths.some((prefix) => prefixesOverlap(path, prefix)))
          : false;
      if (leftOverlap !== rightOverlap) {
        return leftOverlap ? -1 : 1;
      }
      return left.branch.localeCompare(right.branch);
    });
  const truncatedScopes = rankedScopes.length > 15;

  const matchedOutcomeIds = new Set(rankedOutcomes.map((row) => row.outcome.id));
  const matchedConstraintIds = new Set(rankedConstraints.map((row) => row.constraint.id));
  const outcomeById = new Map(intent.outcomes.map((outcome) => [outcome.id, outcome]));
  const constraintById = new Map(
    intent.constraints.map((constraint) => [constraint.id, constraint]),
  );
  const includeAllDecisions = request.include_all_decisions === true;
  const outcomeHasRepoScope = (outcome: Outcome | undefined): boolean => {
    if (githubRepoId === undefined) {
      return true;
    }
    if (!outcome?.watch_paths || outcome.watch_paths.length === 0) {
      return false;
    }
    return outcome.watch_paths.some((entry) => entry.github_repo_id === githubRepoId);
  };
  const constraintInRepo = (constraint: HardConstraint | undefined): boolean => {
    if (githubRepoId === undefined) {
      return true;
    }
    if (!constraint || constraint.watch_paths.length === 0) {
      return true;
    }
    return constraint.watch_paths.some((entry) => entry.github_repo_id === githubRepoId);
  };
  const decisionRelevant = (decision: DecisionRecord): boolean => {
    if (includeAllDecisions) {
      return true;
    }
    const outcome = outcomeById.get(decision.outcome_id);
    const outcomeEmptyWatch = !outcome?.watch_paths || outcome.watch_paths.length === 0;
    const noConstraints =
      !Array.isArray(decision.constraint_ids) || decision.constraint_ids.length === 0;
    const noContenders = !Array.isArray(decision.contenders) || decision.contenders.length === 0;
    const projectWide = outcomeEmptyWatch && noConstraints && noContenders;
    if (projectWide) {
      return true;
    }
    const surfaceOk = request.surface === undefined || decision.surface === request.surface;
    if (!surfaceOk) {
      return false;
    }
    if (matchedOutcomeIds.has(decision.outcome_id) && outcomeHasRepoScope(outcome)) {
      return true;
    }
    if (
      Array.isArray(decision.constraint_ids) &&
      decision.constraint_ids.some((id) => {
        if (!matchedConstraintIds.has(id)) {
          return false;
        }
        return constraintInRepo(constraintById.get(id));
      })
    ) {
      return true;
    }
    if (
      githubRepoId !== undefined &&
      Array.isArray(decision.contenders) &&
      decision.contenders.some((contender) => contender.github_repo_id === githubRepoId)
    ) {
      if (paths && paths.length > 0) {
        const hasConstraintsWithWatchPaths =
          Array.isArray(decision.constraint_ids) &&
          decision.constraint_ids.some(
            (id) => (constraintById.get(id)?.watch_paths?.length ?? 0) > 0,
          );
        if (!outcomeEmptyWatch || hasConstraintsWithWatchPaths) {
          return false;
        }
      }
      return true;
    }
    return false;
  };

  const rankedDecisions = [...decisions]
    .filter((decision) => decision.status !== 'retired' && decisionRelevant(decision))
    .sort((left, right) => {
      const rank = DECISION_STATUS_RANK[left.status] - DECISION_STATUS_RANK[right.status];
      if (rank !== 0) {
        return rank;
      }
      return left.id.localeCompare(right.id);
    });
  const truncatedDecisions = rankedDecisions.length > 10;

  const pathsProvided = Boolean(paths && paths.length > 0);
  const rankedContexts = rankBoundedContexts(boundedContexts, paths);
  const contextCap = 10;
  const truncatedContexts = rankedContexts.length > contextCap;
  const selectedContexts = rankedContexts.slice(0, contextCap);
  const selectedContextKeys = new Set(selectedContexts.map((context) => context.context_key));
  const rankedTerms = rankGlossaryTerms(glossaryTerms, selectedContextKeys, pathsProvided);
  const termCap = 25;
  const truncatedTerms = rankedTerms.length > termCap;

  const body = {
    intent_version: intent.version,
    truncated:
      truncatedOutcomes ||
      truncatedConstraints ||
      exceptions.length > 10 ||
      truncatedScopes ||
      truncatedDecisions ||
      truncatedRepos ||
      truncatedContexts ||
      truncatedTerms ||
      intent.forbidden.length > 25 ||
      intent.unlocked.length > 25,
    total_outcomes: rankedOutcomes.length,
    total_constraints: rankedConstraints.length,
    purpose: intent.purpose,
    end_state: intent.end_state,
    outcomes: selectedOutcomes,
    constraints: selectedConstraints,
    forbidden: intent.forbidden.slice(0, 25),
    unlocked: intent.unlocked.slice(0, 25),
    exceptions: activeExceptions,
    branch_scopes: rankedScopes.slice(0, 15),
    decisions: rankedDecisions.slice(0, 10).map((decision) => capsuleDecision(decision)),
    repos: repos.slice(0, 10),
    bounded_contexts: selectedContexts.map((context) => publicBoundedContext(context)),
    ubiquitous_language: rankedTerms.slice(0, termCap).map((term) => publicGlossaryTerm(term)),
  };

  const etag = `sha256:${rfc8785Sha256({ request_params: requestForEtag(request), capsule: body })}`;
  return { etag, ...body };
}

function requestForEtag(request: CapsuleRequest): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (request.github_repo_id !== undefined) params.github_repo_id = request.github_repo_id;
  if (request.repo_full_name !== undefined) params.repo_full_name = request.repo_full_name;
  if (request.paths !== undefined) params.paths = request.paths;
  if (request.outcome_ids !== undefined) params.outcome_ids = request.outcome_ids;
  if (request.include_rationale !== undefined) params.include_rationale = request.include_rationale;
  if (request.include_all_matched !== undefined)
    params.include_all_matched = request.include_all_matched;
  if (request.include_all_decisions !== undefined)
    params.include_all_decisions = request.include_all_decisions;
  if (request.include_all_outcomes !== undefined)
    params.include_all_outcomes = request.include_all_outcomes;
  return params;
}
