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

function pathsOverlapAny(left: string[], right: string[]): boolean {
  if (left.length === 0 || right.length === 0) {
    return false;
  }
  return left.some((a) => right.some((b) => prefixesOverlap(a, b)));
}

export function matchDecisionsForPull(args: {
  decisions: DecisionRecord[];
  outcomeId: string | null;
  changedPaths: string[];
  scopePaths: string[] | null;
  scopeDecisionId: string | null;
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
    if (overlapChanged || overlapScope || pathlessDecision) {
      matched.push(decision);
    }
  }
  return matched;
}

const HEX_REF = /^[0-9a-f]+$/i;
const ABBREVIATED_SHA_REF = /^[0-9a-f]{7,40}$/i;

export function resolveContenderId(args: {
  decision: DecisionRecord;
  githubRepoId: number;
  headBranch: string;
  headSha: string;
  scopeContenderId: string | null;
}): string | null {
  if (args.scopeContenderId) {
    return args.scopeContenderId;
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
    return exact.id;
  }
  const headSha = args.headSha.toLowerCase();
  const abbreviated = repoContenders.filter(
    (contender) =>
      ABBREVIATED_SHA_REF.test(contender.ref) && headSha.startsWith(contender.ref.toLowerCase()),
  );
  if (abbreviated.length === 1) {
    return abbreviated[0]?.id ?? null;
  }
  if (abbreviated.length > 1) {
    return null;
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
