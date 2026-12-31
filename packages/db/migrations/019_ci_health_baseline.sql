-- Snapshot immediately before ci_last_checked_sha. NULL count marks an unknown baseline.
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS ci_prior_green_sha TEXT;
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS ci_prior_red_count INTEGER;

CREATE INDEX IF NOT EXISTS events_ci_health_alert ON events(project_id, ref_id)
  WHERE kind = 'ci_health_alert';
