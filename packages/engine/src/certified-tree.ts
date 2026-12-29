import {
  type DecisionRecord,
  type HardConstraint,
  type PathTreeLookup,
  pathTreeSha,
  verdictCertifiedPrefixes,
} from '@intentmeans/kernel';
import { asJson } from './json.js';
import type { Runtime } from './runtime.js';

/**
 * Tree sha of a certified Decision's certified paths at headSha, or null when
 * those paths are unknown (the gate then stays pending). Shared by the PR and
 * merge-group evaluators.
 */
export async function certifiedDecisionTreeSha(
  runtime: Runtime,
  args: {
    projectId: string;
    decision: DecisionRecord;
    constraints: HardConstraint[];
    githubRepoId: number;
    headSha: string;
    lookup: PathTreeLookup;
  },
): Promise<string | null> {
  const { decision, githubRepoId, headSha, lookup } = args;
  const verdict = decision.verdict;
  if (decision.status !== 'certified' || !verdict) {
    return null;
  }
  const prefixes = verdictCertifiedPrefixes(decision, args.constraints, githubRepoId);
  if (prefixes) {
    return prefixes.length > 0
      ? (await pathTreeSha(githubRepoId, headSha, prefixes, lookup)).sha
      : null;
  }
  if (!verdict.winner_id || (verdict.github_repo_id ?? githubRepoId) !== githubRepoId) {
    return null;
  }
  // Older verdict: the winner may have held several scopes, open or closed. The
  // sha covers the prefixes themselves, so only the certified ones can match.
  const scopes = await runtime.db.query(
    `SELECT DISTINCT paths FROM branch_scopes
     WHERE project_id = $1 AND decision_id = $2 AND contender_id = $3`,
    [args.projectId, decision.id, verdict.winner_id],
  );
  let current: string | null = null;
  for (const scope of scopes) {
    const paths = asJson<string[]>(scope.paths);
    if (paths.length === 0) {
      continue;
    }
    const tree = await pathTreeSha(
      githubRepoId,
      headSha,
      paths.map((prefix) => ({ github_repo_id: githubRepoId, prefix })),
      lookup,
    );
    current = tree.sha;
    if (current === verdict.certified_tree_sha) {
      break;
    }
  }
  return current;
}
