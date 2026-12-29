import { applyAdditiveFields, isMetadataTrimmed } from './capsule-additive.js';
import {
  type ActiveWorkEntry,
  type CapsuleScope,
  computeActiveWork,
} from './capsule-coordination.js';
import { computeRelatedConstraints, computeRelatedContexts } from './capsule-related.js';
import {
  buildSessionBlock,
  normalizeOperatingMeans,
  type OperatingMeansEntry,
  type SessionBlock,
} from './capsule-session.js';
import { capsuleDecision, DECISION_STATUS_RANK } from './decision.js';
import {
  type BoundedContext,
  crossedBoundedContexts,
  type GlossaryTerm,
  publicBoundedContext,
  publicGlossaryTerm,
  rankBoundedContexts,
  rankGlossaryTerms,
} from './domain-model.js';
import { IntentMeansError } from './errors.js';
import { anyPathMatches, filterRepoPrefixes, prefixesOverlap, type RepoPath } from './paths.js';
import { rankByRelevance } from './relevance.js';
import { rfc8785Sha256 } from './rfc8785.js';
import {
  type DecisionRecord,
  ENVIRONMENT_TIERS,
  type EvidenceByEnvironment,
  type HardConstraint,
  type IntentSnapshot,
  type Outcome,
  type WorkflowMode,
} from './types.js';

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
  include_session?: boolean;
  context_keys?: string[];
  viewer_principal_id?: string;
  now?: string;
  if_none_match?: string;
};

type CapsuleException = {
  id: string;
  github_repo_id: number | null;
  scope_type: string;
  scope_value: unknown;
  expires_at: string;
};

type CapsuleRepoHealth = {
  github_repo_id: number;
  repo_full_name: string;
  default_branch: string;
  enforcement_status: string;
  workflow_mode?: WorkflowMode;
  default_branch_protection: {
    status: 'protected' | 'unprotected' | 'unknown';
    checked_at: string | null;
    degraded?: boolean;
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

type ConstraintCoverage = {
  requested_paths: number;
  matched_paths: number;
};

type Capsule = {
  etag: string;
  approx_tokens: number;
  budget_trimmed: string[];
  intent_version: number;
  truncated: boolean;
  total_outcomes: number;
  total_constraints: number;
  total_forbidden: number;
  total_unlocked: number;
  total_bounded_contexts: number;
  total_glossary_terms: number;
  constraint_coverage?: ConstraintCoverage;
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
  glossary_aliases?: Record<string, string[]>;
  related_constraints?: Array<Record<string, unknown>>;
  related_constraint_ids?: string[];
  related_constraints_tokens?: number;
  related_contexts?: string[];
  active_work?: ActiveWorkEntry[];
  active_work_omitted?: number;
  active_work_context_only_count?: number;
  evidence_by_environment?: EvidenceByEnvironment;
  session?: SessionBlock;
  session_ref?: Record<string, unknown>;
  deferred?: string[];
  truncated_legacy?: boolean;
};

type CapsuleBody = {
  intent_version: number;
  truncated: boolean;
  total_outcomes: number;
  total_constraints: number;
  total_forbidden: number;
  total_unlocked: number;
  total_bounded_contexts: number;
  total_glossary_terms: number;
  constraint_coverage?: ConstraintCoverage;
  purpose: string;
  end_state: string;
  outcomes: Array<Record<string, unknown>>;
  constraints: Array<Record<string, unknown>>;
  forbidden: string[];
  unlocked: string[];
  exceptions: CapsuleException[];
  branch_scopes: CapsuleScope[];
  decisions: Array<Record<string, unknown>>;
  repos: Array<Record<string, unknown>>;
  bounded_contexts: Array<Record<string, unknown>>;
  ubiquitous_language: Array<Record<string, unknown>>;
  glossary_aliases?: Record<string, string[]>;
  budget_trimmed: string[];
  related_constraints?: Array<Record<string, unknown>>;
  related_constraint_ids?: string[];
  related_constraints_tokens?: number;
  related_contexts?: string[];
  active_work?: ActiveWorkEntry[];
  active_work_omitted?: number;
  active_work_context_only_count?: number;
  evidence_by_environment?: EvidenceByEnvironment;
  session?: SessionBlock;
  session_ref?: Record<string, unknown>;
  deferred?: string[];
  truncated_legacy?: boolean;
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
  if (outcome.requires_review_surface !== undefined) {
    row.requires_review_surface = outcome.requires_review_surface;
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
  if (constraint.requires_review_surface !== undefined) {
    row.requires_review_surface = constraint.requires_review_surface;
  }
  if (includeRationale && constraint.rationale) {
    row.rationale = constraint.rationale;
  }
  return row;
}

/** Shorten to a sentence ending when one fits, else to a word boundary. */
function shortenText(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  const sentence = value.slice(0, max + 1).match(/^[\s\S]*?[.!?](?=\s)/);
  if (sentence) {
    return sentence[0];
  }
  const sliced = value.slice(0, Math.max(0, max - 1));
  const cut = Math.max(sliced.lastIndexOf(' '), 1);
  return `${sliced.slice(0, cut)}…`;
}

function approxTokensOf(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

function normalizeEvidenceByEnvironment(
  input: EvidenceByEnvironment | undefined,
): EvidenceByEnvironment | undefined {
  if (!input) {
    return undefined;
  }
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  const normalized: EvidenceByEnvironment = {};
  for (const tier of ENVIRONMENT_TIERS) {
    const entry = input[tier];
    if (!entry) {
      continue;
    }
    normalized[tier] = {
      pass: count(entry.pass),
      fail: count(entry.fail),
      partial: count(entry.partial),
      info: count(entry.info),
    };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

const CAPSULE_KEY_ORDER = [
  'intent_version',
  'truncated',
  'total_outcomes',
  'total_constraints',
  'total_forbidden',
  'total_unlocked',
  'total_bounded_contexts',
  'total_glossary_terms',
  'constraints',
  'constraint_coverage',
  'forbidden',
  'outcomes',
  'ubiquitous_language',
  'glossary_aliases',
  'purpose',
  'end_state',
  'unlocked',
  'exceptions',
  'branch_scopes',
  'decisions',
  'repos',
  'bounded_contexts',
  'related_constraints',
  'related_constraint_ids',
  'related_constraints_tokens',
  'related_contexts',
  'active_work',
  'active_work_omitted',
  'active_work_context_only_count',
  'evidence_by_environment',
  'session',
  'session_ref',
  'deferred',
  'truncated_legacy',
  'budget_trimmed',
] as const;

/** Emit rules and totals first; the etag is canonicalized, so order is cosmetic. */
function orderCapsuleBody(body: CapsuleBody): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  const source = body as unknown as Record<string, unknown>;
  for (const key of CAPSULE_KEY_ORDER) {
    if (key in source && source[key] !== undefined) {
      ordered[key] = source[key];
    }
  }
  return ordered;
}

const ETAG_PLACEHOLDER = `sha256:${'0'.repeat(64)}`;

/** Token estimate of the final capsule, including etag/approx_tokens itself. */
function finalApproxTokens(orderedBody: Record<string, unknown>): number {
  let approx = approxTokensOf({ etag: ETAG_PLACEHOLDER, ...orderedBody });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const next = approxTokensOf({ etag: ETAG_PLACEHOLDER, approx_tokens: approx, ...orderedBody });
    if (next === approx) {
      return approx;
    }
    approx = next;
  }
  return approx;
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
  evidenceEnvironments?: EvidenceByEnvironment;
  operatingMeans?: OperatingMeansEntry[];
  now?: string;
}): Capsule {
  const { request, intent, exceptions, branchScopes } = args;
  const decisions = args.decisions ?? [];
  const boundedContexts = args.boundedContexts ?? [];
  const glossaryTerms = args.glossaryTerms ?? [];
  const includeRationale = request.include_rationale === true;
  const paths = request.paths;
  const githubRepoId = request.github_repo_id;
  const nowIso = request.now ?? args.now;
  const includeSession = request.include_session === true;
  const operatingMeans = normalizeOperatingMeans(args.operatingMeans ?? [], nowIso);
  const evidenceByEnvironment = normalizeEvidenceByEnvironment(args.evidenceEnvironments);
  const sessionBlock = buildSessionBlock({
    intentVersion: intent.version,
    purpose: intent.purpose,
    endState: intent.end_state,
    forbidden: intent.forbidden,
    unlocked: intent.unlocked,
    operatingMeans,
  });
  const requestedContextKeys = request.context_keys ?? [];
  if (requestedContextKeys.length > 0) {
    const known = new Set(
      boundedContexts.filter((context) => context.status === 'active').map((c) => c.context_key),
    );
    const unknown = requestedContextKeys.filter((key) => !known.has(key));
    if (unknown.length > 0) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `Unknown bounded context_key: ${unknown.join(', ')}`,
      );
    }
  }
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

  const applicableExceptions =
    githubRepoId === undefined
      ? exceptions
      : exceptions.filter(
          (exception) =>
            exception.github_repo_id === null || exception.github_repo_id === githubRepoId,
        );
  const activeExceptions = [...applicableExceptions]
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
  // With paths, only scopes overlapping those paths are relevant.
  const visibleScopes =
    paths && paths.length > 0
      ? rankedScopes.filter((scope) =>
          paths.some((path) => scope.paths.some((prefix) => prefixesOverlap(path, prefix))),
        )
      : rankedScopes;
  const truncatedScopes = visibleScopes.length > 15;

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
  // With paths, strictly filter contexts to those the paths touch. Glossary
  // terms then follow via selectedContextKeys (shared null-context terms are
  // project-wide and stay; see rankGlossaryTerms).
  const matchedContextKeys = pathsProvided
    ? new Set(crossedBoundedContexts(paths ?? [], boundedContexts).map((c) => c.context_key))
    : null;
  const matchedContextsList =
    matchedContextKeys === null
      ? []
      : boundedContexts.filter(
          (context) => context.status === 'active' && matchedContextKeys.has(context.context_key),
        );
  const requestedContexts =
    matchedContextKeys === null
      ? []
      : boundedContexts
          .filter(
            (context) =>
              context.status === 'active' &&
              requestedContextKeys.includes(context.context_key) &&
              !matchedContextKeys.has(context.context_key),
          )
          .sort((left, right) => left.context_key.localeCompare(right.context_key));
  const requestedKeySet = new Set(requestedContextKeys);
  const visibleContexts =
    matchedContextKeys === null
      ? rankedContexts
      : [
          ...rankedContexts.filter((context) => matchedContextKeys.has(context.context_key)),
          ...requestedContexts,
        ];
  const contextCap = 10;
  const truncatedContexts = visibleContexts.length > contextCap;
  const selectedContexts = visibleContexts.slice(0, contextCap);
  const selectedContextKeys = new Set(selectedContexts.map((context) => context.context_key));
  const termContextKeys = pathsProvided
    ? new Set([...(matchedContextKeys ?? []), ...requestedContextKeys])
    : selectedContextKeys;
  const rankedTermsUnsorted = rankGlossaryTerms(glossaryTerms, termContextKeys, pathsProvided);
  // Path-filtered capsules keep terms of the matched contexts first; shared
  // (null-context) project-wide terms follow and are only kept while they
  // fit the token budget (see the ubiquitous_language.shared_terms trim).
  // Every kept term always carries canonical_term and forbidden_aliases so
  // drift detection (forbidden aliases) keeps working under trimming.
  const rankedTerms = pathsProvided
    ? [...rankedTermsUnsorted].sort((left, right) => {
        const leftShared = left.bounded_context_key === null;
        const rightShared = right.bounded_context_key === null;
        if (leftShared !== rightShared) {
          return leftShared ? 1 : -1;
        }
        return left.term_key.localeCompare(right.term_key);
      })
    : rankedTermsUnsorted;
  const termCap = 25;
  const truncatedTerms = rankedTerms.length > termCap;
  const selectedBodyTerms = rankedTerms.slice(0, termCap);

  const constraintCoverage: ConstraintCoverage | undefined = pathsProvided
    ? {
        requested_paths: (paths ?? []).length,
        matched_paths: (paths ?? []).filter((path) =>
          rankedConstraints.some(
            (row) =>
              row.pathMatched &&
              anyPathMatches(
                [path],
                githubRepoId === undefined
                  ? row.constraint.watch_paths.map((entry) => entry.prefix)
                  : filterRepoPrefixes(row.constraint.watch_paths, githubRepoId),
              ),
          ),
        ).length,
      }
    : undefined;

  const relatedRanked = pathsProvided
    ? computeRelatedConstraints({
        constraints: intent.constraints,
        matchedConstraintIds,
        matchedContexts: matchedContextsList,
        paths: paths ?? [],
        githubRepoId,
      })
    : [];
  const relatedTop = relatedRanked.slice(0, 5).map((row) => ({
    id: row.constraint.id,
    invariant: row.constraint.invariant,
    relation: 'same_bounded_context',
    path_matched: false,
  }));
  const relatedContexts = pathsProvided
    ? computeRelatedContexts({
        contexts: boundedContexts,
        matchedContextKeys: matchedContextKeys ?? new Set(),
        requestedContextKeys: requestedKeySet,
      })
    : [];
  const activeWorkResult = pathsProvided
    ? computeActiveWork({
        scopes: rankedScopes,
        paths: paths ?? [],
        viewerPrincipalId: request.viewer_principal_id,
        nowIso,
        matchedContexts: matchedContextsList,
      })
    : {
        activeWork: [] as ActiveWorkEntry[],
        activeWorkRepoIds: [] as number[],
        contextOnlyCount: 0,
      };
  const sessionTaskMode =
    includeSession &&
    pathsProvided &&
    request.include_all_matched !== true &&
    request.include_all_outcomes !== true &&
    request.include_all_decisions !== true;
  const capsTruncated =
    truncatedOutcomes ||
    truncatedConstraints ||
    applicableExceptions.length > 10 ||
    truncatedScopes ||
    truncatedDecisions ||
    truncatedRepos ||
    truncatedContexts ||
    truncatedTerms;
  const legacyTruncatedInitial =
    capsTruncated || intent.forbidden.length > 25 || intent.unlocked.length > 25;
  let legacyTruncated = legacyTruncatedInitial;

  const budgetTrimmed: string[] = [];
  // Legacy fields only: additive parallel-prep fields are added after
  // the legacy budget fill, so they can never displace legacy content.
  const body: CapsuleBody = {
    intent_version: intent.version,
    truncated: legacyTruncatedInitial,
    total_outcomes: rankedOutcomes.length,
    total_constraints: rankedConstraints.length,
    total_forbidden: intent.forbidden.length,
    total_unlocked: intent.unlocked.length,
    total_bounded_contexts: visibleContexts.length,
    total_glossary_terms: rankedTerms.length,
    ...(constraintCoverage ? { constraint_coverage: constraintCoverage } : {}),
    purpose: intent.purpose,
    end_state: intent.end_state,
    outcomes: selectedOutcomes,
    constraints: selectedConstraints,
    forbidden: intent.forbidden.slice(0, 25),
    unlocked: intent.unlocked.slice(0, 25),
    exceptions: activeExceptions,
    branch_scopes: visibleScopes.slice(0, 15).map((scope) => ({
      github_repo_id: scope.github_repo_id,
      branch: scope.branch,
      holder_id: scope.holder_id,
      outcome_id: scope.outcome_id,
      paths: scope.paths,
    })),
    decisions: rankedDecisions.slice(0, 10).map((decision) => capsuleDecision(decision)),
    repos: repos.slice(0, 10),
    bounded_contexts: selectedContexts.map((context) => {
      const row = publicBoundedContext(context);
      if (
        requestedKeySet.has(context.context_key) &&
        !(matchedContextKeys?.has(context.context_key) ?? false)
      ) {
        row.relation = 'requested';
      }
      return row;
    }),
    ubiquitous_language: selectedBodyTerms.map((term) => publicGlossaryTerm(term)),
    budget_trimmed: budgetTrimmed,
  };

  const approxTokens = approxTokensOf;
  // Path-filtered capsules carry a token budget (pilot target 1,500 approx
  // tokens). Trimming builds a core that is never shortened (rule text,
  // context/decision identity fields, shortened purpose/end state, and
  // alias-only glossary entries), then refills by relevance. Explicit
  // include_all_* requests are honoured without trimming.
  // Internal target leaves headroom for the budget_trimmed list and the
  // etag/approx_tokens fields added to the serialized capsule afterwards.
  const tokenBudget = 1450;
  const budgetApplies =
    pathsProvided &&
    request.include_all_matched !== true &&
    request.include_all_outcomes !== true &&
    request.include_all_decisions !== true;
  const markTrimmed = (name: string): void => {
    if (!budgetTrimmed.includes(name)) {
      budgetTrimmed.push(name);
    }
  };

  // Hooks for the additive stage, filled in by the legacy budget block.
  let recompute: () => void = () => {};
  let surrender: Array<() => void> = [];
  let refill: () => void = () => {};

  if (budgetApplies && approxTokens(body) > tokenBudget) {
    body.truncated = true;
    legacyTruncated = true;
    const full = structuredClone(body);
    const fits = (): boolean => approxTokens(body) <= tokenBudget - 80;

    const matchedWatchPaths = (watchPaths: RepoPath[]): RepoPath[] =>
      watchPaths.filter(
        (entry) =>
          (githubRepoId === undefined || entry.github_repo_id === githubRepoId) &&
          anyPathMatches(paths ?? [], [entry.prefix]),
      );

    const relevanceQuery = [
      { text: (paths ?? []).join(' '), weight: 4 },
      {
        text: rankedConstraints
          .filter((row) => row.pathMatched)
          .map((row) => row.constraint.invariant)
          .join(' '),
        weight: 2,
      },
    ];
    const rankedRelevantTerms = rankByRelevance(selectedBodyTerms, relevanceQuery, (term) => [
      { text: `${term.term_key} ${term.canonical_term}`, weight: 3 },
      { text: term.definition, weight: 1 },
    ]);
    const ownRankedTerms = rankedRelevantTerms.filter(
      (row) => row.item.bounded_context_key !== null,
    );
    const sharedRankedTerms = rankedRelevantTerms.filter(
      (row) => row.item.bounded_context_key === null,
    );
    const rankedForbidden = rankByRelevance(full.forbidden, relevanceQuery, (entry) => [
      { text: entry, weight: 1 },
    ]);
    const rankedUnlocked = rankByRelevance(full.unlocked, relevanceQuery, (entry) => [
      { text: entry, weight: 1 },
    ]);

    // Core: rule text is kept verbatim; only metadata is dropped.
    body.outcomes = full.outcomes.map((outcome) => {
      const row: Record<string, unknown> = {
        id: outcome.id,
        observable: outcome.observable,
        proof: outcome.proof,
        surface: outcome.surface,
        status: outcome.status,
      };
      if (outcome.requires_review_surface !== undefined) {
        row.requires_review_surface = outcome.requires_review_surface;
      }
      return row;
    });
    body.constraints = full.constraints.map((constraint) => {
      const row: Record<string, unknown> = {
        id: constraint.id,
        invariant: constraint.invariant,
        surface: constraint.surface,
        blocks_merge: constraint.blocks_merge,
      };
      if (constraint.requires_review_surface !== undefined) {
        row.requires_review_surface = constraint.requires_review_surface;
      }
      const watchPaths = Array.isArray(constraint.watch_paths)
        ? (constraint.watch_paths as RepoPath[])
        : [];
      row.watch_paths = matchedWatchPaths(watchPaths);
      return row;
    });
    body.bounded_contexts = full.bounded_contexts.map((context) => {
      const row: Record<string, unknown> = {
        context_key: context.context_key,
        name: context.name,
      };
      if (context.relation !== undefined) {
        row.relation = context.relation;
      }
      return row;
    });
    body.decisions = full.decisions.map((decision) => {
      const row: Record<string, unknown> = {
        id: decision.id,
        status: decision.status,
        question: decision.question,
      };
      if (decision.badge !== undefined) {
        row.badge = decision.badge;
      }
      return row;
    });
    body.repos = [];
    body.forbidden = [];
    body.unlocked = [];
    body.exceptions = [];
    body.branch_scopes = [];
    body.ubiquitous_language = [];
    body.purpose = shortenText(full.purpose, 80);
    body.end_state = shortenText(full.end_state, 80);

    // Alias-only view of every selected matched-context term. Terms sharing
    // a canonical name merge their aliases, and building the object with
    // defineProperty keeps a canonical term such as "__proto__" an ordinary
    // enumerable key instead of mutating the object's prototype.
    type RankedTerm = (typeof rankedRelevantTerms)[number];
    type AliasContribution = { ranked: RankedTerm; aliases: string[] };
    const aliasContributions = new Map<string, AliasContribution[]>();
    for (const ranked of ownRankedTerms) {
      const canonical = ranked.item.canonical_term;
      const contributions = aliasContributions.get(canonical) ?? [];
      contributions.push({ ranked, aliases: [...ranked.item.forbidden_aliases] });
      aliasContributions.set(canonical, contributions);
    }
    const richTerm = (term: GlossaryTerm): Record<string, unknown> => ({
      term_key: term.term_key,
      canonical_term: term.canonical_term,
      definition: term.definition,
      bounded_context_key: term.bounded_context_key,
      forbidden_aliases: [...term.forbidden_aliases],
    });
    const promotedTerms = new Set<RankedTerm>();
    const renderGlossaryAliases = (): Record<string, string[]> => {
      const rendered: Record<string, string[]> = {};
      for (const [canonical, contributions] of aliasContributions) {
        const remaining = contributions.filter((entry) => !promotedTerms.has(entry.ranked));
        if (remaining.length === 0) {
          continue;
        }
        const aliases: string[] = [];
        for (const contribution of remaining) {
          for (const alias of contribution.aliases) {
            if (!aliases.includes(alias)) {
              aliases.push(alias);
            }
          }
        }
        Object.defineProperty(rendered, canonical, {
          value: aliases,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return rendered;
    };
    body.glossary_aliases = renderGlossaryAliases();

    const dropAliasContribution = (ranked: RankedTerm): boolean => {
      const canonical = ranked.item.canonical_term;
      const contributions = aliasContributions.get(canonical);
      if (!contributions) {
        return false;
      }
      const index = contributions.findIndex((entry) => entry.ranked === ranked);
      if (index < 0) {
        return false;
      }
      contributions.splice(index, 1);
      if (contributions.length === 0) {
        aliasContributions.delete(canonical);
      }
      body.glossary_aliases = renderGlossaryAliases();
      return true;
    };

    // Reserve the best-ranked matched term as a complete entry in the core,
    // before the fallback drops alias entries to make room for it.
    const reservedTerm = ownRankedTerms[0] ?? sharedRankedTerms[0];
    if (reservedTerm) {
      promotedTerms.add(reservedTerm);
      body.ubiquitous_language = [richTerm(reservedTerm.item)];
      body.glossary_aliases = renderGlossaryAliases();
    }

    // Over-budget core fallback: shorten prose, then surrender alias-only
    // entries from lowest rank, then decision questions. Rule text is never
    // cut, so a capsule whose rules alone exceed the budget returns over
    // budget rather than truncated rules.
    let droppedAliasEntries = false;
    if (!fits()) {
      body.purpose = shortenText(full.purpose, 40);
      body.end_state = shortenText(full.end_state, 40);
      for (const ranked of [...ownRankedTerms].reverse()) {
        if (fits()) {
          break;
        }
        if (ranked === reservedTerm) {
          continue;
        }
        if (dropAliasContribution(ranked)) {
          droppedAliasEntries = true;
        }
      }
      if (!fits()) {
        body.decisions = body.decisions.map((decision) =>
          typeof decision.question === 'string'
            ? { ...decision, question: shortenText(decision.question, 160) }
            : decision,
        );
      }
      if (!fits() && reservedTerm) {
        // Rule text alone leaves no room for a full definition; omit the
        // reserved term (its alias entry returns) and keep the trim marker.
        body.ubiquitous_language = body.ubiquitous_language.filter(
          (entry) => entry.term_key !== reservedTerm.item.term_key,
        );
        promotedTerms.delete(reservedTerm);
        body.glossary_aliases = renderGlossaryAliases();
      }
    }

    const appliedUndos: Array<() => void> = [];
    const tryApply = (apply: () => () => void): boolean => {
      const undo = apply();
      if (!fits()) {
        undo();
        return false;
      }
      appliedUndos.push(undo);
      return true;
    };
    const appendString = (field: 'forbidden' | 'unlocked', value: string): boolean =>
      tryApply(() => {
        const previous = body[field];
        body[field] = [...previous, value];
        return () => {
          body[field] = previous;
        };
      });
    const addRankedStrings = (
      field: 'forbidden' | 'unlocked',
      ranked: Array<{ item: string; score: number }>,
      cap: number,
    ): void => {
      for (const row of ranked) {
        if (body[field].length >= cap) {
          break;
        }
        if (row.score === 0 || body[field].includes(row.item)) {
          continue;
        }
        appendString(field, row.item);
      }
    };
    const addTerm = (ranked: RankedTerm): boolean => {
      if (body.ubiquitous_language.some((term) => term.term_key === ranked.item.term_key)) {
        return false;
      }
      return tryApply(() => {
        const previousTerms = body.ubiquitous_language;
        const previousAliases = body.glossary_aliases;
        const wasPromoted = promotedTerms.has(ranked);
        body.ubiquitous_language = [...previousTerms, richTerm(ranked.item)];
        promotedTerms.add(ranked);
        body.glossary_aliases = renderGlossaryAliases();
        return () => {
          body.ubiquitous_language = previousTerms;
          body.glossary_aliases = previousAliases;
          if (!wasPromoted) {
            promotedTerms.delete(ranked);
          }
        };
      });
    };

    for (const row of full.exceptions) {
      const added = tryApply(() => {
        const previous = body.exceptions;
        body.exceptions = [...previous, row];
        return () => {
          body.exceptions = previous;
        };
      });
      if (!added) {
        break;
      }
    }
    for (const row of full.branch_scopes) {
      const added = tryApply(() => {
        const previous = body.branch_scopes;
        body.branch_scopes = [...previous, row];
        return () => {
          body.branch_scopes = previous;
        };
      });
      if (!added) {
        break;
      }
    }
    const firstTermByContext: RankedTerm[] = [];
    for (const context of full.bounded_contexts) {
      const contextKey = typeof context.context_key === 'string' ? context.context_key : undefined;
      const found = ownRankedTerms.find(
        (row) =>
          row.item.bounded_context_key !== null && row.item.bounded_context_key === contextKey,
      );
      if (found && !firstTermByContext.includes(found)) {
        firstTermByContext.push(found);
      }
    }
    const primaryTerms =
      ownRankedTerms.length > 0
        ? [
            ...firstTermByContext,
            ...ownRankedTerms.filter((row) => !firstTermByContext.includes(row)),
          ]
        : sharedRankedTerms;

    addRankedStrings('forbidden', rankedForbidden, 2);
    for (const ranked of firstTermByContext) {
      addTerm(ranked);
    }
    if (body.ubiquitous_language.length === 0 && primaryTerms[0]) {
      addTerm(primaryTerms[0]);
    }
    tryApply(() => {
      const previous = body.purpose;
      body.purpose = shortenText(full.purpose, 300);
      return () => {
        body.purpose = previous;
      };
    });
    tryApply(() => {
      const previous = body.end_state;
      body.end_state = shortenText(full.end_state, 300);
      return () => {
        body.end_state = previous;
      };
    });
    addRankedStrings('forbidden', rankedForbidden, 3);
    for (const ranked of primaryTerms) {
      addTerm(ranked);
    }
    addRankedStrings('forbidden', rankedForbidden, 6);
    if (primaryTerms !== sharedRankedTerms) {
      for (const ranked of sharedRankedTerms) {
        addTerm(ranked);
      }
    }
    tryApply(() => {
      const previous = body.bounded_contexts;
      body.bounded_contexts = full.bounded_contexts.map((context) => {
        const row: Record<string, unknown> = {
          context_key: context.context_key,
          name: context.name,
        };
        if (context.purpose !== undefined) {
          row.purpose = context.purpose;
        }
        if (context.relation !== undefined) {
          row.relation = context.relation;
        }
        return row;
      });
      return () => {
        body.bounded_contexts = previous;
      };
    });
    tryApply(() => {
      const previous = body.repos;
      body.repos = full.repos.map((repo) => {
        const row: Record<string, unknown> = {};
        for (const key of [
          'github_repo_id',
          'repo_full_name',
          'default_branch',
          'enforcement_status',
          'workflow_mode',
        ]) {
          if (repo[key] !== undefined) {
            row[key] = repo[key];
          }
        }
        return row;
      });
      return () => {
        body.repos = previous;
      };
    });
    addRankedStrings('unlocked', rankedUnlocked, 3);
    tryApply(() => {
      const previous = body.purpose;
      body.purpose = full.purpose;
      return () => {
        body.purpose = previous;
      };
    });
    tryApply(() => {
      const previous = body.end_state;
      body.end_state = full.end_state;
      return () => {
        body.end_state = previous;
      };
    });

    const sameJson = (left: unknown, right: unknown): boolean =>
      JSON.stringify(left) === JSON.stringify(right);
    const hasDroppedKeys = (
      fullRows: Array<Record<string, unknown>>,
      bodyRows: Array<Record<string, unknown>>,
      keptKeys: ReadonlySet<string>,
    ): boolean =>
      fullRows.some((row, index) =>
        Object.keys(row).some(
          (key) =>
            !keptKeys.has(key) &&
            row[key] !== undefined &&
            !sameJson(row[key], bodyRows[index]?.[key]),
        ),
      );

    const computeBudgetTrimmed = (): void => {
      budgetTrimmed.length = 0;
      if (body.purpose !== full.purpose) {
        markTrimmed('purpose');
      }
      if (body.end_state !== full.end_state) {
        markTrimmed('end_state');
      }
      if (!sameJson(body.forbidden, full.forbidden)) {
        markTrimmed('forbidden');
      }
      if (!sameJson(body.unlocked, full.unlocked)) {
        markTrimmed('unlocked');
      }
      if (!sameJson(body.repos, full.repos)) {
        markTrimmed('repos');
      }
      if (!sameJson(body.exceptions, full.exceptions)) {
        markTrimmed('exceptions');
      }
      if (!sameJson(body.branch_scopes, full.branch_scopes)) {
        markTrimmed('branch_scopes');
      }

      const outcomeKept = new Set([
        'id',
        'observable',
        'proof',
        'surface',
        'status',
        'requires_review_surface',
        'watch_paths',
      ]);
      if (
        full.outcomes.some((row) => Array.isArray(row.watch_paths) && row.watch_paths.length > 0) &&
        full.outcomes.some(
          (row, index) => !sameJson(row.watch_paths, body.outcomes[index]?.watch_paths),
        )
      ) {
        markTrimmed('outcomes.watch_paths');
      }
      if (hasDroppedKeys(full.outcomes, body.outcomes, outcomeKept)) {
        markTrimmed('outcomes.metadata');
      }

      const constraintKept = new Set([
        'id',
        'invariant',
        'surface',
        'blocks_merge',
        'requires_review_surface',
        'watch_paths',
      ]);
      if (
        full.constraints.some(
          (row) => Array.isArray(row.watch_paths) && row.watch_paths.length > 0,
        ) &&
        full.constraints.some(
          (row, index) => !sameJson(row.watch_paths, body.constraints[index]?.watch_paths),
        )
      ) {
        markTrimmed('constraints.watch_paths');
      }
      if (hasDroppedKeys(full.constraints, body.constraints, constraintKept)) {
        markTrimmed('constraints.metadata');
      }

      if (
        full.bounded_contexts.some(
          (row) => Array.isArray(row.watch_paths) && row.watch_paths.length > 0,
        )
      ) {
        markTrimmed('bounded_contexts.watch_paths');
      }
      if (
        full.bounded_contexts.some(
          (row, index) =>
            row.purpose !== undefined &&
            !sameJson(row.purpose, body.bounded_contexts[index]?.purpose),
        )
      ) {
        markTrimmed('bounded_contexts.purpose');
      }

      const countTerms = (rows: Array<Record<string, unknown>>, shared: boolean): number =>
        rows.filter((row) => (row.bounded_context_key === null) === shared).length;
      if (countTerms(body.ubiquitous_language, true) < countTerms(full.ubiquitous_language, true)) {
        markTrimmed('ubiquitous_language.shared_terms');
      }
      if (
        countTerms(body.ubiquitous_language, false) < countTerms(full.ubiquitous_language, false)
      ) {
        markTrimmed('ubiquitous_language.terms');
      }
      if (droppedAliasEntries) {
        markTrimmed('ubiquitous_language.forbidden_aliases');
      }
      if (
        full.ubiquitous_language.some(
          (row) => Array.isArray(row.examples) && row.examples.length > 0,
        )
      ) {
        markTrimmed('ubiquitous_language.examples');
      }

      const decisionKept = new Set(['id', 'status', 'question', 'badge']);
      if (hasDroppedKeys(full.decisions, body.decisions, decisionKept)) {
        markTrimmed('decisions.compact_fields');
      }
      if (
        full.decisions.some(
          (row, index) =>
            row.question !== undefined && !sameJson(row.question, body.decisions[index]?.question),
        )
      ) {
        markTrimmed('decisions.question');
      }
      // Reserved while the additive stage has not placed the field; when
      // it places it, this entry disappears, and when it drops it, the
      // entry stays so the omission is reported (and sized for).
      if (evidenceByEnvironment && !body.evidence_by_environment) {
        markTrimmed('evidence_by_environment');
      }
    };

    computeBudgetTrimmed();
    while (finalApproxTokens(orderCapsuleBody(body)) > 1500 && appliedUndos.length > 0) {
      const undo = appliedUndos.pop();
      if (!undo) {
        break;
      }
      undo();
      computeBudgetTrimmed();
    }

    recompute = computeBudgetTrimmed;
    surrender = [
      () => {
        body.unlocked = [];
      },
      () => {
        body.repos = [];
      },
      () => {
        body.bounded_contexts = body.bounded_contexts.map(({ purpose: _purpose, ...rest }) => rest);
      },
      () => {
        body.end_state = shortenText(full.end_state, 80);
      },
      () => {
        body.purpose = shortenText(full.purpose, 80);
      },
      () => {
        body.forbidden = body.forbidden.slice(0, 2);
      },
      () => {
        body.end_state = shortenText(full.end_state, 40);
        body.purpose = shortenText(full.purpose, 40);
      },
      () => {
        body.forbidden = body.forbidden.slice(0, 1);
      },
      () => {
        body.forbidden = [];
      },
    ];
    refill = (): void => {
      for (const ranked of [...primaryTerms, ...sharedRankedTerms]) {
        if (body.ubiquitous_language.some((term) => term.term_key === ranked.item.term_key)) {
          continue;
        }
        const previousTerms = body.ubiquitous_language;
        const previousAliases = body.glossary_aliases;
        const wasPromoted = promotedTerms.has(ranked);
        body.ubiquitous_language = [...previousTerms, richTerm(ranked.item)];
        promotedTerms.add(ranked);
        body.glossary_aliases = renderGlossaryAliases();
        recompute();
        if (finalApproxTokens(orderCapsuleBody(body)) > 1500) {
          body.ubiquitous_language = previousTerms;
          body.glossary_aliases = previousAliases;
          if (!wasPromoted) {
            promotedTerms.delete(ranked);
          }
          recompute();
        }
      }
    };
  }

  if (sessionTaskMode) {
    const innerRecompute = recompute;
    recompute = (): void => {
      innerRecompute();
      const keep = budgetTrimmed.filter((name) => !isMetadataTrimmed(name));
      budgetTrimmed.length = 0;
      budgetTrimmed.push(...keep);
      body.truncated = capsTruncated || keep.length > 0;
    };
    body.purpose = '';
    body.end_state = '';
    body.unlocked = [];
    body.forbidden = body.truncated && surrender.length > 0 ? body.forbidden : [];
    body.deferred = ['purpose', 'end_state', 'forbidden', 'unlocked'];
    body.truncated_legacy = legacyTruncated;
    // Prose/unlocked are already blanked; only repos, context purposes
    // and forbidden surrenders remain meaningful.
    surrender = surrender.filter((_, index) => [1, 2, 5, 7, 8].includes(index));
    recompute();
  }

  applyAdditiveFields({
    body,
    fin: () => !budgetApplies || finalApproxTokens(orderCapsuleBody(body)) <= 1500,
    recompute: () => recompute(),
    getSurrenders: () => surrender,
    setSurrenders: (steps) => {
      surrender = steps;
    },
    canSurrender: body.truncated === true,
    refill: () => refill(),
    activeWork: activeWorkResult.activeWork,
    activeWorkRepoIds: activeWorkResult.activeWorkRepoIds,
    contextOnlyCount: activeWorkResult.contextOnlyCount,
    relatedContextKeys: relatedContexts,
    relatedTop,
    noConstraintMatched: rankedConstraints.length === 0,
    evidenceByEnvironment,
    sessionTaskMode,
    includeSession,
    sessionEtag: sessionBlock.etag,
    approxTokensOf,
  });

  if (includeSession) {
    body.session = sessionBlock;
  }

  const orderedBody = orderCapsuleBody(body);
  const etag = `sha256:${rfc8785Sha256({ request_params: requestForEtag(request), capsule: orderedBody })}`;
  let approxTokensValue = approxTokensOf({ etag, ...orderedBody });
  let capsule: Record<string, unknown> = { etag, approx_tokens: approxTokensValue, ...orderedBody };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const next = approxTokensOf(capsule);
    if (next === approxTokensValue) {
      break;
    }
    approxTokensValue = next;
    capsule = { etag, approx_tokens: approxTokensValue, ...orderedBody };
  }
  return capsule as unknown as Capsule;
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
  if (request.include_session !== undefined) params.include_session = request.include_session;
  if (request.context_keys !== undefined) params.context_keys = request.context_keys;
  return params;
}
