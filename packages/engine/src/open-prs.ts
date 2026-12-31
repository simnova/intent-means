import type { GithubClient } from '@intentmeans/github';
import { asNumber, asString } from './json.js';
import type { Runtime } from './runtime.js';

type OpenPrLoad = {
  /** `incomplete`: the listing hit its page cap. `not_loaded`: GitHub could not list the PRs. */
  status: 'loaded' | 'incomplete' | 'not_loaded';
  /** Open PRs GitHub returned; null when the listing failed. */
  listed: number | null;
  /** PRs this call added (or reopened) and queued for evaluation. */
  queued: number;
  message?: string;
};

/**
 * Records the open PRs of a registered repo that no webhook has reported, and
 * queues them for the reconcile pass. Call it after the repo row is active:
 * from then on webhooks cover every PR opened after the listing.
 */
export async function loadOpenPullRequests(
  runtime: Runtime,
  repo: Record<string, unknown>,
): Promise<OpenPrLoad> {
  let listing: Awaited<ReturnType<GithubClient['listOpenPullRequests']>>;
  try {
    listing = await runtime.github.listOpenPullRequests(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
    );
  } catch {
    return {
      status: 'not_loaded',
      listed: null,
      queued: 0,
      message:
        'Open PRs were not loaded because GitHub could not list them. Call register_repo again to retry.',
    };
  }
  // The listing does not say who pushed the head, so the sender is 0 (unknown).
  // A stored row wins over the listing, with one exception: a closed row whose
  // PR GitHub reports open at a strictly later time missed its reopened event.
  // Only its state changes here; reconcile refreshes the head and the result.
  const queued = await runtime.db.query(
    `INSERT INTO pr_evaluations (
        github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
        pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, pr_updated_at
     )
     SELECT r.github_repo_id, p.number, r.project_id, COALESCE(p.head_repo_id, 0), p.head_sha,
            p.head_branch, p.base_branch, COALESCE(p.author_id, 0), 0, 'open', true, p.updated_at
     FROM project_repos r
     CROSS JOIN jsonb_to_recordset($2::jsonb) AS p(
        number INTEGER, head_repo_id BIGINT, head_sha TEXT, head_branch TEXT, base_branch TEXT,
        author_id BIGINT, updated_at TIMESTAMPTZ
     )
     WHERE r.id = $1 AND r.archived_at IS NULL
     ON CONFLICT (github_repo_id, pr_number) DO UPDATE SET
        pr_state = 'open',
        pr_updated_at = EXCLUDED.pr_updated_at,
        needs_eval = true,
        eval_generation = pr_evaluations.eval_generation + 1,
        next_run_at = now()
      WHERE pr_evaluations.project_id = EXCLUDED.project_id
        AND pr_evaluations.pr_state <> 'open'
        AND pr_evaluations.pr_updated_at < EXCLUDED.pr_updated_at
     RETURNING pr_number`,
    [asString(repo.id), JSON.stringify(listing.pulls)],
  );
  return {
    status: listing.complete ? 'loaded' : 'incomplete',
    listed: listing.pulls.length,
    queued: queued.length,
    ...(listing.complete
      ? {}
      : {
          message: `The open PR list is incomplete: only the oldest ${listing.pulls.length} open PRs were read. Later PRs appear on their next pull_request event.`,
        }),
  };
}
