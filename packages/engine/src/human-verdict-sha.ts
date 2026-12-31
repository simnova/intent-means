import type { SqlClient } from '@intentmeans/db';
import { IntentMeansError, shaPrefixMatches } from '@intentmeans/kernel';
import { asNumber, asString } from './json.js';
import type { Runtime } from './runtime.js';

export async function loadRepoByGithubId(db: SqlClient, projectId: string, githubRepoId: number) {
  const rows = await db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
    [projectId, githubRepoId],
  );
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown repo');
  }
  return row;
}

const HUMAN_VERDICT_HEAD_SHA = /^([0-9a-f]{7,40}|[0-9a-f]{64})$/i;

// A human verdict that carries a head_sha must store the full canonical
// commit SHA of the registered repo, never a caller-supplied abbreviation,
// case variant, branch name, or arbitrary string. Resolution fails closed:
// no evidence row is written when GitHub cannot verify the commit.
export async function resolveHumanVerdictHeadSha(
  runtime: Runtime,
  projectId: string,
  githubRepoId: number | null,
  suppliedSha: string,
): Promise<string> {
  if (githubRepoId === null) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'real_surface_verdict with head_sha requires github_repo_id',
    );
  }
  if (!HUMAN_VERDICT_HEAD_SHA.test(suppliedSha)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'head_sha must be a hex commit SHA');
  }
  const repo = await loadRepoByGithubId(runtime.db, projectId, githubRepoId);
  let resolved: string | null;
  try {
    resolved = await runtime.github.resolveRef(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      suppliedSha,
    );
  } catch (error) {
    if (error instanceof IntentMeansError) {
      throw error;
    }
    throw new IntentMeansError('SERVICE_UNAVAILABLE', 'GitHub ref resolution unavailable');
  }
  if (!resolved) {
    throw new IntentMeansError(
      'SHA_MISMATCH',
      'head_sha is not a known commit on the registered repo',
    );
  }
  if (!shaPrefixMatches(resolved, suppliedSha)) {
    throw new IntentMeansError('SHA_MISMATCH', 'head_sha does not match the resolved commit');
  }
  return resolved.toLowerCase();
}
