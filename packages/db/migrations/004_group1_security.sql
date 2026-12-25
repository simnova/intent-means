-- Group 1 security hardening: commit-level check-run tracking, publish_pending, PR timestamps, webhook delivery status.
ALTER TABLE pr_evaluations
  ADD COLUMN IF NOT EXISTS check_run_head_sha TEXT;
ALTER TABLE pr_evaluations
  ADD COLUMN IF NOT EXISTS publish_pending BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pr_evaluations
  ADD COLUMN IF NOT EXISTS pr_updated_at TIMESTAMPTZ;

ALTER TABLE merge_group_evaluations
  ADD COLUMN IF NOT EXISTS check_run_head_sha TEXT;
ALTER TABLE merge_group_evaluations
  ADD COLUMN IF NOT EXISTS publish_pending BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE merge_group_evaluations
  ADD COLUMN IF NOT EXISTS last_error TEXT;

ALTER TABLE branch_scopes
  ADD COLUMN IF NOT EXISTS closed_by_pr INTEGER;

ALTER TABLE webhook_deliveries
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'failed'));
ALTER TABLE webhook_deliveries
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE webhook_deliveries
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

-- Backfill existing deliveries as completed.
UPDATE webhook_deliveries
  SET status = 'completed', completed_at = COALESCE(completed_at, received_at, now())
  WHERE status <> 'completed';

-- Move open evaluation rows of repos that moved projects to the active registration.
UPDATE pr_evaluations pe
SET project_id = r.project_id,
    exception_id = NULL,
    check_run_id = NULL,
    check_run_head_sha = NULL,
    scope_status = NULL,
    proof_status = NULL,
    publish_pending = false,
    needs_eval = true,
    eval_generation = pe.eval_generation + 1,
    next_run_at = now()
FROM project_repos r
WHERE r.github_repo_id = pe.github_repo_id
  AND r.archived_at IS NULL
  AND pe.project_id <> r.project_id;

UPDATE merge_group_evaluations me
SET project_id = r.project_id,
    proof_status = NULL,
    check_run_id = NULL,
    check_run_head_sha = NULL,
    publish_pending = false,
    needs_eval = true,
    eval_generation = me.eval_generation + 1,
    next_run_at = now()
FROM project_repos r
WHERE r.github_repo_id = me.github_repo_id
  AND r.archived_at IS NULL
  AND me.project_id <> r.project_id;

-- Commit-level check run tracking.
CREATE TABLE IF NOT EXISTS commit_checks (
  github_repo_id BIGINT NOT NULL,
  head_sha TEXT NOT NULL,
  check_name TEXT NOT NULL,
  check_run_id BIGINT,
  lease_owner TEXT,
  leased_until TIMESTAMPTZ,
  PRIMARY KEY (github_repo_id, head_sha, check_name)
);

-- Delete orphaned evaluation rows.
DELETE FROM pr_evaluations
  WHERE NOT EXISTS (
    SELECT 1 FROM project_repos r
    WHERE r.project_id = pr_evaluations.project_id
      AND r.github_repo_id = pr_evaluations.github_repo_id
      AND r.archived_at IS NULL
  );
DELETE FROM merge_group_evaluations
  WHERE NOT EXISTS (
    SELECT 1 FROM project_repos r
    WHERE r.project_id = merge_group_evaluations.project_id
      AND r.github_repo_id = merge_group_evaluations.github_repo_id
      AND r.archived_at IS NULL
  );

-- Clear stale check run ids and re-queue open PRs.
UPDATE pr_evaluations SET check_run_id = NULL, check_run_head_sha = NULL;
UPDATE merge_group_evaluations SET check_run_id = NULL, check_run_head_sha = NULL;
UPDATE pr_evaluations
  SET needs_eval = true, publish_pending = true, next_run_at = now(), eval_generation = eval_generation + 1
  WHERE pr_state = 'open';

-- Repair rows whose exception no longer exists.
UPDATE pr_evaluations
  SET exception_id = NULL, check_run_id = NULL, check_run_head_sha = NULL
  WHERE exception_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM exceptions e
      WHERE e.project_id = pr_evaluations.project_id AND e.id = pr_evaluations.exception_id
    );

CREATE INDEX IF NOT EXISTS pr_evaluations_repo_head ON pr_evaluations (github_repo_id, head_sha);
DROP INDEX IF EXISTS pr_evaluations_queue;
CREATE INDEX pr_evaluations_queue ON pr_evaluations (next_run_at, leased_until)
  WHERE pr_state = 'open' AND (needs_eval OR publish_pending);