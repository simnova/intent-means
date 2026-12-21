import { anyPathMatches, filterRepoPrefixes, prefixesOverlap } from './paths';
import type { HardConstraint, Outcome } from './types';

export type BlastScope = {
  github_repo_id: number;
  branch: string;
  holder_id: string;
  outcome_id: string;
  paths: string[];
};

export type BlastRadiusResult = {
  outcomes: Outcome[];
  constraints: HardConstraint[];
  branch_scopes: BlastScope[];
};

export function blastRadius(args: {
  githubRepoId: number;
  paths: string[];
  outcomes: Outcome[];
  constraints: HardConstraint[];
  branchScopes: BlastScope[];
}): BlastRadiusResult {
  const { githubRepoId, paths, outcomes, constraints, branchScopes } = args;
  const matchedOutcomes = outcomes.filter((outcome) => {
    if (outcome.status !== 'active') {
      return false;
    }
    const prefixes = filterRepoPrefixes(outcome.watch_paths, githubRepoId);
    if (prefixes.length === 0) {
      return false;
    }
    return anyPathMatches(paths, prefixes);
  });
  const matchedConstraints = constraints.filter((constraint) => {
    if (constraint.status !== 'active') {
      return false;
    }
    const prefixes = filterRepoPrefixes(constraint.watch_paths, githubRepoId);
    return prefixes.length > 0 && anyPathMatches(paths, prefixes);
  });
  const matchedScopes = branchScopes.filter((scope) => {
    if (scope.github_repo_id !== githubRepoId) {
      return false;
    }
    return paths.some((path) => scope.paths.some((prefix) => prefixesOverlap(path, prefix)));
  });
  return {
    outcomes: matchedOutcomes.sort((left, right) => left.id.localeCompare(right.id)),
    constraints: matchedConstraints.sort((left, right) => left.id.localeCompare(right.id)),
    branch_scopes: matchedScopes.sort((left, right) => left.branch.localeCompare(right.branch)),
  };
}
