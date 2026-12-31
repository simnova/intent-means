import { filterRepoPrefixes, prefixesOverlap } from './paths.js';
import type { DecisionContender, DecisionRecord, DecisionStatus, HardConstraint } from './types.js';

export const DECISION_STATUS_RANK: Record<DecisionStatus, number> = {
  awaiting_real_surface: 0,
  revisit_flagged: 1,
  open: 2,
  certified: 3,
  retired: 4,
};

function isRuling(decision: Pick<DecisionRecord, 'contenders'>): boolean {
  return decision.contenders.length <= 1;
}

export function defaultWinnerId(decision: Pick<DecisionRecord, 'id' | 'contenders'>): string {
  return decision.contenders[0]?.id ?? `${decision.id}:opt-1`;
}

export function mintContenderIds(decisionId: string, count: number): string[] {
  const n = Math.max(1, count);
  return Array.from({ length: n }, (_, index) => `${decisionId}:opt-${index + 1}`);
}

function decisionConstraintPaths(
  decision: Pick<DecisionRecord, 'constraint_ids'>,
  constraints: HardConstraint[],
  githubRepoId: number,
): string[] {
  const ids = new Set(decision.constraint_ids);
  const prefixes: string[] = [];
  for (const constraint of constraints) {
    if (!ids.has(constraint.id)) {
      continue;
    }
    prefixes.push(...filterRepoPrefixes(constraint.watch_paths, githubRepoId));
  }
  return [...new Set(prefixes)];
}

export function decisionCertifiedPrefixes(
  decision: Pick<DecisionRecord, 'constraint_ids'>,
  constraints: HardConstraint[],
  githubRepoId: number,
  winningScopePaths: string[] | null,
): Array<{ github_repo_id: number; prefix: string }> {
  const fromConstraints = decisionConstraintPaths(decision, constraints, githubRepoId);
  const prefixes = fromConstraints.length > 0 ? fromConstraints : (winningScopePaths ?? []);
  return prefixes.map((prefix) => ({ github_repo_id: githubRepoId, prefix }));
}

/**
 * Prefixes a certified Decision must be compared on. Verdicts that recorded
 * certified_prefixes use exactly those. Older verdicts re-derive them from the
 * constraints; null means only the winning contender's scope can tell.
 */
export function verdictCertifiedPrefixes(
  decision: Pick<DecisionRecord, 'constraint_ids' | 'verdict'>,
  constraints: HardConstraint[],
  githubRepoId: number,
): Array<{ github_repo_id: number; prefix: string }> | null {
  const stored = decision.verdict?.certified_prefixes;
  if (stored) {
    return decision.verdict?.github_repo_id === githubRepoId
      ? stored.map((prefix) => ({ github_repo_id: githubRepoId, prefix }))
      : [];
  }
  const derived = decisionCertifiedPrefixes(decision, constraints, githubRepoId, null);
  return derived.length > 0 ? derived : null;
}

/**
 * Whether the constraints now watch different paths in the certified repo than
 * they did at certification. The certified tree says nothing about added paths.
 */
function watchedPathsChanged(
  decision: Pick<DecisionRecord, 'constraint_ids' | 'verdict'>,
  constraints: HardConstraint[],
  githubRepoId: number,
): boolean {
  const verdict = decision.verdict;
  if (!verdict?.certified_prefixes || verdict.github_repo_id !== githubRepoId) {
    return false;
  }
  const certified = new Set(
    verdict.certified_prefixes_from === 'scope' ? [] : verdict.certified_prefixes,
  );
  const current = decisionConstraintPaths(decision, constraints, githubRepoId);
  return current.length !== certified.size || current.some((prefix) => !certified.has(prefix));
}

/** Proof diagnosis for a certified Decision, or null when what was certified still holds. */
export function certifiedTreeDiagnosis(
  decision: Pick<DecisionRecord, 'id' | 'constraint_ids' | 'verdict'>,
  constraints: HardConstraint[],
  githubRepoId: number,
  currentTree: string | undefined,
): string | null {
  if (decision.verdict?.certified_prefixes?.length === 0) {
    return `PROOF pending CERTIFIED_PATHS_MISSING ${decision.id}`;
  }
  if (watchedPathsChanged(decision, constraints, githubRepoId)) {
    return `PROOF pending CERTIFIED_PATHS_CHANGED ${decision.id}`;
  }
  const certified = decision.verdict?.certified_tree_sha;
  return certified && certified === currentTree
    ? null
    : `PROOF pending CONTENDER_DRIFTED ${decision.id}`;
}

function pathsOverlapAny(left: string[], right: string[]): boolean {
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  return left.some((a) => right.some((b) => prefixesOverlap(a, b)));
}

/** Every Decision this one supersedes, directly or through a chain. Safe on cycles. */
function supersededIds(
  decision: DecisionRecord,
  decisionById: Map<string, DecisionRecord>,
): Set<string> {
  const ids = new Set<string>();
  let next = decision.supersedes_id;
  while (next && !ids.has(next)) {
    ids.add(next);
    next = decisionById.get(next)?.supersedes_id ?? null;
  }
  return ids;
}

/**
 * Drops retired Decisions that another matched Decision supersedes, unless the
 * pull request is bound to them. Retired Decisions that supersede each other in
 * a cycle do not replace one another, so they all stay.
 */
function withoutReplacedDecisions(
  matched: DecisionRecord[],
  decisions: DecisionRecord[],
  isBound: (decision: DecisionRecord) => boolean,
): DecisionRecord[] {
  if (!matched.some((decision) => decision.status === 'retired')) {
    return matched;
  }
  const decisionById = new Map(decisions.map((decision) => [decision.id, decision]));
  const superseded = new Map(
    matched.map((decision) => [decision.id, supersededIds(decision, decisionById)]),
  );
  return matched.filter(
    (decision) =>
      decision.status !== 'retired' ||
      isBound(decision) ||
      !matched.some(
        (other) =>
          other.id !== decision.id &&
          superseded.get(other.id)?.has(decision.id) &&
          (other.status !== 'retired' || !superseded.get(decision.id)?.has(other.id)),
      ),
  );
}

export function matchDecisionsForPull(args: {
  decisions: DecisionRecord[];
  outcomeId: string | null;
  changedPaths: string[];
  scopePaths: string[] | null;
  scopeDecisionId: string | null;
  scopeContenderId: string | null;
  headBranch: string;
  headSha: string;
  constraints: HardConstraint[];
  githubRepoId: number;
}): DecisionRecord[] {
  const matched: DecisionRecord[] = [];
  for (const decision of args.decisions) {
    if (args.scopeDecisionId && decision.id === args.scopeDecisionId) {
      matched.push(decision);
      continue;
    }
    if (!args.outcomeId || decision.outcome_id !== args.outcomeId) {
      continue;
    }
    const decisionPaths = decisionConstraintPaths(decision, args.constraints, args.githubRepoId);
    const overlapChanged = pathsOverlapAny(args.changedPaths, decisionPaths);
    const overlapScope = args.scopePaths ? pathsOverlapAny(args.scopePaths, decisionPaths) : false;
    const pathlessDecision = decisionPaths.length === 0;
    const contenderInRepo =
      pathlessDecision &&
      decision.contenders.some((contender) => contender.github_repo_id === args.githubRepoId);
    if (overlapChanged || overlapScope || (pathlessDecision && contenderInRepo)) {
      matched.push(decision);
    }
  }
  return withoutReplacedDecisions(
    matched,
    args.decisions,
    (decision) =>
      decision.id === args.scopeDecisionId ||
      matchingContenderIds({ ...args, decision }).length > 0,
  );
}

const HEX_REF = /^[0-9a-f]+$/i;
const ABBREVIATED_SHA_REF = /^[0-9a-f]{7,40}$/i;

type ContenderQuery = {
  decision: DecisionRecord;
  githubRepoId: number;
  headBranch: string;
  headSha: string;
  scopeContenderId: string | null;
};

/** Contenders the scope or head points at. More than one means an ambiguous abbreviated SHA. */
function matchingContenderIds(args: ContenderQuery): string[] {
  if (
    args.scopeContenderId &&
    args.decision.contenders.some((contender) => contender.id === args.scopeContenderId)
  ) {
    return [args.scopeContenderId];
  }
  const repoContenders = args.decision.contenders.filter(
    (contender) => contender.github_repo_id === args.githubRepoId,
  );
  // Exact matches (branch, or full SHA compared case-insensitively) win
  // across every contender before any abbreviated-SHA prefix is considered.
  // An empty ref never matches.
  const exact = repoContenders.find(
    (contender) =>
      contender.ref !== '' &&
      (contender.ref === args.headBranch ||
        contender.ref === args.headSha ||
        (HEX_REF.test(contender.ref) &&
          contender.ref.toLowerCase() === args.headSha.toLowerCase())),
  );
  if (exact) {
    return [exact.id];
  }
  const headSha = args.headSha.toLowerCase();
  return repoContenders
    .filter(
      (contender) =>
        ABBREVIATED_SHA_REF.test(contender.ref) && headSha.startsWith(contender.ref.toLowerCase()),
    )
    .map((contender) => contender.id);
}

export function resolveContenderId(args: ContenderQuery): string | null {
  const matches = matchingContenderIds(args);
  if (matches.length > 0) {
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }
  if (isRuling(args.decision)) {
    return defaultWinnerId(args.decision);
  }
  return null;
}

export function findContender(
  decision: Pick<DecisionRecord, 'contenders'>,
  contenderId: string,
): DecisionContender | undefined {
  return decision.contenders.find((contender) => contender.id === contenderId);
}

export function publicDecision(decision: DecisionRecord): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: decision.id,
    version: decision.version,
    status: decision.status,
    surface: decision.surface,
    provisional_contender_id: decision.provisional_contender_id,
    question: decision.question,
    outcome_id: decision.outcome_id,
    constraint_ids: decision.constraint_ids,
    budget: decision.budget,
    contenders: decision.contenders,
    verdict: decision.verdict,
    triggers: decision.triggers,
    supersedes_id: decision.supersedes_id,
    external_ref: decision.external_ref,
  };
  if (decision.provisional_contender_id) {
    row.badge = 'UNVERIFIED_REAL_SURFACE';
  }
  return row;
}

export function capsuleDecision(decision: DecisionRecord): Record<string, unknown> {
  const row: Record<string, unknown> = {
    id: decision.id,
    version: decision.version,
    status: decision.status,
    surface: decision.surface,
    provisional_contender_id: decision.provisional_contender_id,
    question: decision.question,
  };
  if (decision.provisional_contender_id) {
    row.badge = 'UNVERIFIED_REAL_SURFACE';
  }
  return row;
}
