-- Cross-project adaptability: per-repo workflow mode, evidence environment tier, related projects. Additive only.
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS workflow_mode TEXT NOT NULL DEFAULT 'pr_gated'
    CHECK (workflow_mode IN ('pr_gated', 'trunk_direct'));
ALTER TABLE evidence
  ADD COLUMN IF NOT EXISTS environment_tier TEXT
    CHECK (environment_tier IN ('offline_ci', 'local_gpu', 'headset_live'));
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS related_project_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
