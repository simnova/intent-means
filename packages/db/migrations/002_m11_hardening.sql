-- M1.1: persist default-branch protection and advisory CI health on project_repos.
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS default_branch_protection TEXT NOT NULL DEFAULT 'unknown'
    CHECK (default_branch_protection IN ('protected', 'unprotected', 'unknown'));
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS default_branch_protection_checked_at TIMESTAMPTZ;
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS ci_health_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (ci_health_status IN ('green', 'red', 'unknown'));
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS ci_last_green_sha TEXT;
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS ci_last_checked_sha TEXT;
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS ci_consecutive_red_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS ci_failing_checks JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS ci_health_updated_at TIMESTAMPTZ;
