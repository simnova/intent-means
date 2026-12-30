import type { SqlClient } from '@intentmeans/db';
import { asNumber } from './json.js';

export async function recordEvent(
  db: SqlClient,
  args: {
    projectId: string;
    kind: string;
    refId?: string | null;
    principalId?: string | null;
    payload?: Record<string, unknown>;
  },
): Promise<number> {
  const rows = await db.query(
    `INSERT INTO events (project_id, kind, ref_id, principal_id, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING id`,
    [
      args.projectId,
      args.kind,
      args.refId ?? null,
      args.principalId ?? null,
      JSON.stringify(args.payload ?? {}),
    ],
  );
  return asNumber(rows[0]?.id);
}

export async function enqueueProjectPrs(db: SqlClient, projectId: string): Promise<void> {
  await db.query(
    `UPDATE pr_evaluations
     SET needs_eval = true,
         eval_generation = eval_generation + 1,
         next_run_at = now()
     WHERE project_id = $1 AND pr_state = 'open'`,
    [projectId],
  );
  await db.query(
    `UPDATE merge_group_evaluations
     SET needs_eval = true,
         eval_generation = eval_generation + 1,
         next_run_at = now()
     WHERE project_id = $1`,
    [projectId],
  );
}

export async function enqueuePrincipalPrs(
  db: SqlClient,
  projectId: string,
  githubUserId: number,
): Promise<void> {
  await db.query(
    `UPDATE pr_evaluations
     SET needs_eval = true,
         eval_generation = eval_generation + 1,
         next_run_at = now()
     WHERE project_id = $1
       AND pr_state = 'open'
       AND (pr_author_gh_id = $2 OR last_sender_gh_id = $2)`,
    [projectId, githubUserId],
  );
}

/** Refresh shared checks on both heads. A base-only change matches each sibling once. */
export async function enqueueSiblingPrs(
  db: SqlClient,
  githubRepoId: number,
  headSha: string,
  prNumber: number,
  defaultBranch: string,
  previousHeadSha: string | null,
): Promise<void> {
  await db.query(
    `UPDATE pr_evaluations
     SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
     WHERE github_repo_id = $1 AND head_sha IN ($2, $5) AND pr_number <> $3
       AND pr_state = 'open' AND base_branch = $4`,
    [githubRepoId, headSha, prNumber, defaultBranch, previousHeadSha],
  );
}
