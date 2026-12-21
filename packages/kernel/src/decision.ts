import { filterRepoPrefixes, prefixesOverlap } from './paths';
import type { DecisionContender, DecisionRecord, DecisionStatus, HardConstraint } from './types';

export const DECISION_STATUS_RANK: Record<DecisionStatus, number> = {
  awaiting_real_surface: 0,
  revisit_flagged: 1,
  open: 2,
  certified: 3,
  retired: 4,
};

export function isRuling(decision: Pick<DecisionRecord, 'contenders'>): boolean {
  return decision.contenders.length <= 1;
}

export function defaultWinnerId(decision: Pick<DecisionRecord, 'id' | 'contenders'>): string {
  return decision.contenders[0]?.id ?? `${decision.id}:opt-1`;
}

export function mintContenderIds(decisionId: string, count: number): string[] {
  const n = Math.max(1, count);
  return Array.from({ length: n }, (_, index) => `${decisionId}:opt-${index + 1}`);
}

export function decisionConstraintPaths(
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

export function pathsOverlapAny(left: string[], right: string[]): boolean {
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
  const byRef = repoContenders.find(
    (contender) =>
      contender.ref === args.headBranch ||
      contender.ref === args.headSha ||
      args.headSha.startsWith(contender.ref),
  );
  if (byRef) {
    return byRef.id;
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
