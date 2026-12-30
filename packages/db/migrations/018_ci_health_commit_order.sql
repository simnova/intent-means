-- Late CI results for an older commit must not replace newer default-branch CI health. Additive only.
-- NULL means unknown; CI events are then recorded in arrival order.
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS ci_last_checked_commit_at TIMESTAMPTZ;
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS default_branch_tip_sha TEXT;
