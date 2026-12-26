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
  approx_tokens: number;
  budget_trimmed: string[];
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
  const visibleContexts =
    matchedContextKeys === null
      ? rankedContexts
      : rankedContexts.filter((context) => matchedContextKeys.has(context.context_key));
  const contextCap = 10;
  const truncatedContexts = visibleContexts.length > contextCap;
  const selectedContexts = visibleContexts.slice(0, contextCap);
  const selectedContextKeys = new Set(selectedContexts.map((context) => context.context_key));
  const rankedTermsUnsorted = rankGlossaryTerms(
    glossaryTerms,
    pathsProvided ? (matchedContextKeys ?? selectedContextKeys) : selectedContextKeys,
    pathsProvided,
  );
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

  const budgetTrimmed: string[] = [];
  const body: Record<string, unknown> & {
    truncated: boolean;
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
  } = {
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
    branch_scopes: visibleScopes.slice(0, 15),
    decisions: rankedDecisions.slice(0, 10).map((decision) => capsuleDecision(decision)),
    repos: repos.slice(0, 10),
    bounded_contexts: selectedContexts.map((context) => publicBoundedContext(context)),
    ubiquitous_language: rankedTerms.slice(0, termCap).map((term) => publicGlossaryTerm(term)),
    budget_trimmed: budgetTrimmed,
  };

  const approxTokens = (value: unknown): number => Math.ceil(JSON.stringify(value).length / 4);
  // Path-filtered capsules carry a token budget (pilot target 1,500 approx
  // tokens). Trimming only ever drops verbose fields / lower-priority lists;
  // a constraint that matched the paths is never dropped. Explicit
  // include_all_* requests are honoured without trimming.
  // Internal target leaves headroom for the etag/approx_tokens fields that
  // are added to the serialized capsule afterwards (pilot target: 1,500).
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
  const truncateText = (value: string, max: number): string =>
    value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
  if (budgetApplies) {
    // Trimming order (low-value bulk first). Invariants: matched outcomes,
    // matched constraints and relevant open decisions are NEVER dropped,
    // and matched outcome observable/proof text and constraint invariant
    // text are NEVER truncated (G1 — that text is exactly the rule the
    // agent must see). Budget is freed instead from repos, advisory lists,
    // contexts, outcome/constraint metadata, purpose/end_state and
    // decision metadata; decision questions stay intact unless every
    // other saving (including dropping repos entirely and shortening
    // glossary definitions) has been exhausted. The glossary list is
    // never dropped — every kept term always retains canonical_term and
    // forbidden_aliases (drift detection). Shared null-context glossary
    // terms may go only when no matched-context term remains at risk, and
    // definitions are shortened only after the savings above.
    const compactGlossaryExamples = (): void => {
      body.ubiquitous_language = body.ubiquitous_language.map((term) => ({
        term_key: term.term_key,
        canonical_term: term.canonical_term,
        definition: term.definition,
        bounded_context_key: term.bounded_context_key,
        forbidden_aliases: term.forbidden_aliases,
      }));
      markTrimmed('ubiquitous_language.examples');
    };
    const truncateDefinitions = (max: number): void => {
      body.ubiquitous_language = body.ubiquitous_language.map((term) => ({
        ...term,
        definition:
          typeof term.definition === 'string' && term.definition.length > max
            ? truncateText(term.definition, max)
            : term.definition,
      }));
      markTrimmed('ubiquitous_language.definition');
    };
    const steps: Array<() => void> = [
      () => {
        body.repos = body.repos.map((repo) => ({
          github_repo_id: repo.github_repo_id,
          repo_full_name: repo.repo_full_name,
          default_branch: repo.default_branch,
          enforcement_status: repo.enforcement_status,
          default_branch_protection: repo.default_branch_protection,
          default_branch_ci: {
            status: repo.default_branch_ci.status,
            last_green_sha: repo.default_branch_ci.last_green_sha,
            last_checked_sha: repo.default_branch_ci.last_checked_sha,
            consecutive_red_count: repo.default_branch_ci.consecutive_red_count,
            failing_checks: [],
            updated_at: repo.default_branch_ci.updated_at,
          },
        }));
        markTrimmed('repos.detail');
      },
      () => {
        // G1: shrink repos to name + enforcement (plus id) before any
        // rule text is even considered for trimming.
        body.repos = body.repos.map(
          (repo) =>
            ({
              github_repo_id: repo.github_repo_id,
              repo_full_name: repo.repo_full_name,
              enforcement_status: repo.enforcement_status,
            }) as unknown as CapsuleRepoHealth,
        );
        markTrimmed('repos');
      },
      () => {
        if (body.unlocked.length > 0) {
          body.unlocked = [];
          markTrimmed('unlocked');
        }
      },
      () => {
        if (body.forbidden.length > 3) {
          body.forbidden = body.forbidden.slice(0, 3);
          markTrimmed('forbidden');
        }
      },
      () => {
        body.bounded_contexts = body.bounded_contexts.map((context) => ({
          context_key: context.context_key,
          name: context.name,
          purpose: context.purpose,
          owned_concepts: context.owned_concepts,
        }));
        markTrimmed('bounded_contexts.watch_paths');
      },
      () => {
        body.bounded_contexts = body.bounded_contexts.map((context) => ({
          context_key: context.context_key,
          name: context.name,
        }));
        markTrimmed('bounded_contexts.purpose');
      },
      () => {
        body.outcomes = body.outcomes.map((outcome) => {
          const copy = { ...outcome };
          delete copy.watch_paths;
          return copy;
        });
        markTrimmed('outcomes.watch_paths');
      },
      () => {
        body.constraints = body.constraints.map((constraint) => {
          const copy = { ...constraint };
          delete copy.watch_paths;
          return copy;
        });
        markTrimmed('constraints.watch_paths');
      },
      () => {
        // G1: drop agent-unneeded outcome/constraint metadata (hashes,
        // domain/parent ids, rationale) rather than rule text.
        body.outcomes = body.outcomes.map((outcome) => {
          const copy = { ...outcome };
          delete copy.definition_sha256;
          delete copy.domain;
          delete copy.parent_outcome_id;
          delete copy.rationale;
          return copy;
        });
        markTrimmed('outcomes.metadata');
      },
      () => {
        body.constraints = body.constraints.map((constraint) => {
          const copy = { ...constraint };
          delete copy.definition_sha256;
          delete copy.rationale;
          return copy;
        });
        markTrimmed('constraints.metadata');
      },
      () => {
        if (body.purpose.length > 200 || body.end_state.length > 200) {
          body.purpose = truncateText(body.purpose, 200);
          body.end_state = truncateText(body.end_state, 200);
          markTrimmed('purpose');
          markTrimmed('end_state');
        }
      },
      () => {
        // G1: purpose/end_state down to a short sentence early, before
        // glossary definitions or decision questions are touched.
        body.purpose = truncateText(body.purpose, 80);
        body.end_state = truncateText(body.end_state, 80);
        markTrimmed('purpose');
        markTrimmed('end_state');
      },
      compactGlossaryExamples,
      () => {
        const matched = body.ubiquitous_language.filter(
          (term) => term.bounded_context_key !== null && term.bounded_context_key !== undefined,
        );
        if (matched.length > 0 && matched.length < body.ubiquitous_language.length) {
          body.ubiquitous_language = matched;
          markTrimmed('ubiquitous_language.shared_terms');
        }
      },
      () => {
        // G1: compact decisions to id/status/question (plus badge when
        // provisional) — the question text itself stays intact here.
        body.decisions = body.decisions.map((decision) => {
          const compact: Record<string, unknown> = {
            id: decision.id,
            status: decision.status,
            question: decision.question,
          };
          if (decision.badge) {
            compact.badge = decision.badge;
          }
          return compact;
        });
        markTrimmed('decisions.compact_fields');
      },
      () => {
        if (body.forbidden.length > 0) {
          body.forbidden = [];
          markTrimmed('forbidden');
        }
      },
      () => {
        if (body.exceptions.length > 0) {
          body.exceptions = [];
          markTrimmed('exceptions');
        }
        if (body.branch_scopes.length > 0) {
          body.branch_scopes = [];
          markTrimmed('branch_scopes');
        }
      },
      () => {
        body.ubiquitous_language = body.ubiquitous_language.map((term) => ({
          term_key: term.term_key,
          canonical_term: term.canonical_term,
          definition: term.definition,
          forbidden_aliases: term.forbidden_aliases,
        }));
        markTrimmed('ubiquitous_language.compact_fields');
      },
      () => truncateDefinitions(140),
      // G1: no outcome-text / constraint-text step — matched outcome
      // observable/proof and constraint invariant text is never truncated.
      // Glossary definitions shorten further before anything else gives.
      () => truncateDefinitions(90),
      () => truncateDefinitions(60),
      () => {
        // G1: as a near-last resort, drop repos entirely rather than cut
        // rule text or decision questions.
        if (body.repos.length > 0) {
          body.repos = [];
          markTrimmed('repos');
        }
      },
      () => {
        body.purpose = truncateText(body.purpose, 40);
        body.end_state = truncateText(body.end_state, 40);
        markTrimmed('purpose');
        markTrimmed('end_state');
      },
      () => {
        // Absolute last resort only: decision questions stay intact in
        // every step above, so only a capsule still over budget after
        // all other savings (including repos dropped entirely) reaches
        // this truncation.
        body.decisions = body.decisions.map((decision) => ({
          ...decision,
          question:
            typeof decision.question === 'string'
              ? truncateText(decision.question, 160)
              : decision.question,
        }));
        markTrimmed('decisions.question');
      },
    ];
    for (const step of steps) {
      if (approxTokens(body) <= tokenBudget) {
        break;
      }
      step();
    }
    if (budgetTrimmed.length > 0) {
      body.truncated = true;
    }
  }

  const etag = `sha256:${rfc8785Sha256({ request_params: requestForEtag(request), capsule: body })}`;
  const capsuleBody = { ...body } as unknown as Omit<Capsule, 'etag' | 'approx_tokens'>;
  return {
    etag,
    approx_tokens: approxTokens({ etag, ...body }),
    ...capsuleBody,
  };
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
