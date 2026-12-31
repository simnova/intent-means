export const MIGRATIONS = [
  {
    id: '001_init.sql',
    sql: `-- 14 compact Postgres tables (Neon prod; PGLite local dev/CI only). Composite (project_id, id) PKs enforce tenant isolation.
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  intent_version INTEGER NOT NULL DEFAULT 0,   -- atomic CAS counter
  profile        JSONB NOT NULL                -- validated Domain Profile
);
CREATE TABLE project_repos (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id),
  github_repo_id     BIGINT NOT NULL,
  installation_id    BIGINT NOT NULL,
  repo_full_name     TEXT NOT NULL,            -- derived from GitHub API; refreshed on repository.renamed/transferred
  default_branch     TEXT NOT NULL,            -- derived from GitHub API; refreshed on repository.edited
  enforcement_status TEXT NOT NULL DEFAULT 'notify_only' CHECK (enforcement_status IN ('notify_only','enforced','unprotected')),
  archived_at        TIMESTAMPTZ,
  UNIQUE (project_id, github_repo_id)
);
CREATE UNIQUE INDEX project_repos_active_github_id ON project_repos(github_repo_id) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX project_repos_active_full_name ON project_repos(repo_full_name) WHERE archived_at IS NULL;
CREATE TABLE principals (
  project_id     TEXT NOT NULL REFERENCES projects(id),
  id             TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('owner','worker','delegated_closer')),
  github_user_id BIGINT NOT NULL,              -- immutable numeric GitHub user ID
  closer_scope   JSONB,                        -- delegated_closer only: {constraint_ids[], surfaces[]}
  frozen_at      TIMESTAMPTZ,                  -- durable STOP_BUDGET freeze; cleared ONLY by owner /im unfreeze
  unfrozen_at    TIMESTAMPTZ,                  -- prevents self-re-freeze on same head_sha after unfreeze
  freeze_reason  TEXT,
  revoked_at     TIMESTAMPTZ,
  PRIMARY KEY (project_id, id)
);
CREATE UNIQUE INDEX principals_active_closer_gh ON principals(project_id, github_user_id) WHERE role IN ('owner','delegated_closer') AND revoked_at IS NULL;
CREATE TABLE tokens (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  principal_id TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  expires_at   TIMESTAMPTZ NOT NULL,           -- default +90d
  revoked_at   TIMESTAMPTZ,
  FOREIGN KEY (project_id, principal_id) REFERENCES principals(project_id, id)
);
CREATE TABLE intent_versions (
  project_id  TEXT NOT NULL REFERENCES projects(id),
  version     INTEGER NOT NULL,
  purpose     TEXT NOT NULL,
  end_state   TEXT NOT NULL,
  outcomes    JSONB NOT NULL,                  -- immutable IDs; server-computed RFC 8785 definition_sha256
  constraints JSONB NOT NULL,                  -- immutable IDs; server-computed RFC 8785 definition_sha256
  forbidden   JSONB NOT NULL,                  -- string[], max 7 (capsule-advisory)
  unlocked    JSONB NOT NULL,                  -- string[], max 10 (capsule-advisory)
  actor_id    TEXT NOT NULL,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, version),
  FOREIGN KEY (project_id, actor_id) REFERENCES principals(project_id, id)
);
CREATE TABLE decisions (
  project_id               TEXT NOT NULL REFERENCES projects(id),
  id                       TEXT NOT NULL,
  outcome_id               TEXT NOT NULL,
  surface                  TEXT NOT NULL,      -- must exist in projects.profile.surfaces[]
  constraint_ids           JSONB NOT NULL DEFAULT '[]', -- owner-assigned or auto-derived from active constraints on surface
  status                   TEXT NOT NULL CHECK (status IN ('open','awaiting_real_surface','certified','revisit_flagged','retired')),
  question                 TEXT NOT NULL,
  budget                   JSONB,              -- {max_rounds: int >= 1} hard per-contender evidence cap (required for 2+ contenders)
  contenders               JSONB NOT NULL DEFAULT '[]', -- [{id:'<id>:opt-N', label, github_repo_id, ref, ref_verified, launch_handle?}]
  provisional_contender_id TEXT,               -- badge only while awaiting_real_surface; never waives proof
  verdict                  JSONB,              -- {winner_id?, github_repo_id?, head_sha?, certified_tree_sha?, result, rationale, assumptions[], tier, actor_id, at}
  triggers                 JSONB NOT NULL DEFAULT '[]',
  supersedes_id            TEXT,
  external_ref             TEXT,               -- optional informational correlation tag (never provenance)
  version                  INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, supersedes_id) REFERENCES decisions(project_id, id)
);
CREATE TABLE exceptions (
  project_id                TEXT NOT NULL REFERENCES projects(id),
  id                        TEXT NOT NULL,
  github_repo_id            BIGINT,
  owner_id                  TEXT NOT NULL,
  scope_type                TEXT NOT NULL CHECK (scope_type IN ('pr_override','paths','outcome')),
  scope_value               JSONB NOT NULL,    -- pr_override:{pr_number, files_fingerprint_sha256}; paths:{paths[]}; outcome:{outcome_id}
  allow_protected_deletions BOOLEAN NOT NULL DEFAULT false, -- allowed ONLY when scope_type = 'pr_override'
  waive_proof               BOOLEAN NOT NULL DEFAULT false, -- allowed ONLY when scope_type = 'pr_override'
  reason                    TEXT NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at                TIMESTAMPTZ NOT NULL,
  revoked_at                TIMESTAMPTZ,
  PRIMARY KEY (project_id, id),
  CHECK (scope_type = 'pr_override' OR (allow_protected_deletions = false AND waive_proof = false)),
  FOREIGN KEY (project_id, owner_id) REFERENCES principals(project_id, id),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id)
);
CREATE TABLE branch_scopes (
  project_id     TEXT NOT NULL REFERENCES projects(id),
  id             TEXT NOT NULL,
  github_repo_id BIGINT NOT NULL,
  branch         TEXT NOT NULL,
  holder_id      TEXT NOT NULL,
  outcome_id     TEXT NOT NULL,                -- active Outcome provenance (standing exceptions widen budgets, not provenance)
  decision_id    TEXT,
  contender_id   TEXT,                         -- '<decision_id>:opt-N' (required when decision_id set)
  external_ref   TEXT,                         -- optional informational correlation tag (never provenance)
  paths          JSONB NOT NULL,               -- normalized prefixes; subset of Outcome watch_paths for github_repo_id
  closed_at      TIMESTAMPTZ,                  -- closed on non-fork PR close (no other open in-repo PR on branch), delete branch, or release
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id),
  FOREIGN KEY (project_id, holder_id) REFERENCES principals(project_id, id),
  FOREIGN KEY (project_id, decision_id) REFERENCES decisions(project_id, id)
);
CREATE UNIQUE INDEX branch_scopes_open_uniq ON branch_scopes(project_id, github_repo_id, branch) WHERE closed_at IS NULL;
CREATE TABLE evidence (
  seq               BIGSERIAL UNIQUE NOT NULL, -- monotonic recency ordering
  project_id        TEXT NOT NULL REFERENCES projects(id),
  id                TEXT NOT NULL,
  definition_sha256 TEXT,                      -- server-stamped RFC 8785 hash of target constraint/outcome
  github_repo_id    BIGINT,                    -- NULL only for pathless non-code evidence
  head_sha          TEXT,                      -- NULL only for pathless non-code evidence
  watch_tree_sha    TEXT,                      -- path_tree_sha(github_repo_id, head_sha, watch_paths)
  target_type       TEXT NOT NULL CHECK (target_type IN ('outcome','constraint','decision','contender')),
  target_id         TEXT NOT NULL,             -- '<decision_id>:opt-N' for contenders
  tier              TEXT NOT NULL CHECK (tier IN ('agent_harness','real_surface_verdict')),
  kind              TEXT NOT NULL,
  uri               TEXT NOT NULL,
  content_sha256    TEXT,                      -- optional artifact digest of external URI
  metrics           JSONB NOT NULL DEFAULT '{}',
  result            TEXT NOT NULL CHECK (result IN ('pass','fail','partial','info')),
  actor_id          TEXT NOT NULL,
  at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id),
  FOREIGN KEY (project_id, actor_id) REFERENCES principals(project_id, id)
);
CREATE INDEX evidence_constraint_lookup ON evidence(project_id, target_type, target_id, definition_sha256, github_repo_id, watch_tree_sha, tier, seq DESC);
CREATE TABLE pr_evaluations (
  github_repo_id      BIGINT NOT NULL,
  pr_number           INTEGER NOT NULL,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  head_repo_id        BIGINT NOT NULL,         -- distinguishes in-repo vs fork PRs
  head_sha            TEXT NOT NULL,
  head_pushed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  head_branch         TEXT NOT NULL,
  base_branch         TEXT NOT NULL,
  pr_author_gh_id     BIGINT NOT NULL,         -- pull_request.user.id
  last_sender_gh_id   BIGINT NOT NULL,         -- webhook sender.id on last push/sync
  pr_state            TEXT NOT NULL CHECK (pr_state IN ('open','closed','merged')),
  scope_status        TEXT CHECK (scope_status IN ('ok','spill','fault')),       -- NULL until first eval
  proof_status        TEXT CHECK (proof_status IN ('verified','pending')),       -- NULL until first eval
  exception_id        TEXT,
  outcome_id          TEXT,
  check_run_id        BIGINT,                  -- updated in place post-CAS
  touched_constraints JSONB NOT NULL DEFAULT '[]',
  needs_eval          BOOLEAN NOT NULL DEFAULT true,
  eval_generation     BIGINT NOT NULL DEFAULT 1,
  lease_owner         TEXT,
  leased_until        TIMESTAMPTZ,
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_run_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error          TEXT,
  details             JSONB NOT NULL DEFAULT '{}',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  evaluated_at        TIMESTAMPTZ,
  PRIMARY KEY (github_repo_id, pr_number),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id),
  FOREIGN KEY (project_id, exception_id) REFERENCES exceptions(project_id, id)
);
CREATE INDEX pr_evaluations_queue ON pr_evaluations(needs_eval, next_run_at, leased_until) WHERE pr_state = 'open' AND needs_eval = true;
CREATE INDEX pr_evaluations_touched_gin ON pr_evaluations USING GIN (touched_constraints);
CREATE TABLE merge_group_evaluations (
  github_repo_id      BIGINT NOT NULL,
  head_sha            TEXT NOT NULL,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  base_branch         TEXT NOT NULL,
  proof_status        TEXT CHECK (proof_status IN ('verified','pending')),
  check_run_id        BIGINT,
  touched_constraints JSONB NOT NULL DEFAULT '[]',
  needs_eval          BOOLEAN NOT NULL DEFAULT true,
  eval_generation     BIGINT NOT NULL DEFAULT 1,
  lease_owner         TEXT,
  leased_until        TIMESTAMPTZ,
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_run_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  details             JSONB NOT NULL DEFAULT '{}',
  evaluated_at        TIMESTAMPTZ,
  PRIMARY KEY (github_repo_id, head_sha),
  FOREIGN KEY (project_id, github_repo_id) REFERENCES project_repos(project_id, github_repo_id)
);
CREATE TABLE webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,                -- X-GitHub-Delivery atomic dedupe; 7-day cron retention
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE unregistered_deliveries (
  delivery_id     TEXT PRIMARY KEY,
  github_repo_id  BIGINT,
  installation_id BIGINT,
  event_type      TEXT NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE events (
  id           BIGSERIAL PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  kind         TEXT NOT NULL,                  -- pr_evaluated|merge_group_evaluated|scope_claimed|scope_released|principal_frozen|principal_unfrozen|evidence_recorded|decision_changed|exception_changed|intent_updated|profile_updated|enforcement_changed|direct_push_fault|unattributed_fault|dead_letter|note
  ref_id       TEXT,
  principal_id TEXT,
  payload      JSONB NOT NULL DEFAULT '{}',
  at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX events_project_at ON events(project_id, at DESC);
`,
  },
  {
    id: '002_m11_hardening.sql',
    sql: `-- M1.1: persist default-branch protection and advisory CI health on project_repos.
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
`,
  },
  {
    id: '003_runtime_status.sql',
    sql: `-- Operational status for the public health endpoint. No secrets or tenant data.
CREATE TABLE IF NOT EXISTS runtime_status (
  id TEXT PRIMARY KEY,
  last_reconcile_at TIMESTAMPTZ
);
INSERT INTO runtime_status (id) VALUES ('reconcile') ON CONFLICT (id) DO NOTHING;
`,
  },

  {
    id: '004_group1_security.sql',
    sql: `-- Group 1 security hardening: commit-level check-run tracking, publish_pending, PR timestamps, webhook delivery status.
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

UPDATE pr_evaluations SET check_run_id = NULL, check_run_head_sha = NULL;
UPDATE merge_group_evaluations SET check_run_id = NULL, check_run_head_sha = NULL;
UPDATE pr_evaluations
  SET needs_eval = true, publish_pending = true, next_run_at = now(), eval_generation = eval_generation + 1
  WHERE pr_state = 'open';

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
`,
  },
  {
    id: '005_onboarding_friction.sql',
    sql: `-- Onboarding friction fixes: nullable github_user_id for worker principals, parent outcome support is JSON-level.
ALTER TABLE principals
  ALTER COLUMN github_user_id DROP NOT NULL;

-- No DB-level SHA regex checks existed prior to this migration; commit SHA length
-- validation is enforced in application code (40 or 64 lowercase hex characters).
`,
  },
  {
    id: '006_api_friction_fixes.sql',
    sql: `-- API friction fixes: persist optional evidence summary for readback via list_evidence.
ALTER TABLE evidence ADD COLUMN IF NOT EXISTS summary TEXT;
`,
  },
  {
    id: '007_admin_ui_personas.sql',
    sql: `-- Admin UI + agent personality / capability profiles.
-- Additive: worker principals may announce harness identity without changing roles.

ALTER TABLE principals ADD COLUMN IF NOT EXISTS agent_id TEXT;
ALTER TABLE principals ADD COLUMN IF NOT EXISTS display_name TEXT;
ALTER TABLE principals ADD COLUMN IF NOT EXISTS harness TEXT;
ALTER TABLE principals ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE principals ADD COLUMN IF NOT EXISTS personality TEXT;
ALTER TABLE principals ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS principals_active_agent_id
  ON principals(project_id, agent_id)
  WHERE agent_id IS NOT NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS ui_sessions (
  id              TEXT PRIMARY KEY,
  github_user_id  BIGINT NOT NULL,
  login           TEXT NOT NULL,
  oauth_token     TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS ui_sessions_expires ON ui_sessions(expires_at);
`,
  },
  {
    id: '008_bounded_contexts_glossary.sql',
    sql: `-- Additive DDD Intent-layer primitives: Bounded Contexts and Ubiquitous Language.
-- Human-owned, project-scoped, unique slugs. Shared Kernel glossary terms use a null context key.

CREATE TABLE IF NOT EXISTS bounded_contexts (
  project_id            TEXT NOT NULL REFERENCES projects(id),
  context_key           TEXT NOT NULL,
  name                  TEXT NOT NULL,
  purpose               TEXT NOT NULL,
  watch_paths           JSONB NOT NULL DEFAULT '[]'::jsonb,
  owned_concepts        JSONB NOT NULL DEFAULT '[]'::jsonb,
  upstream_contexts     JSONB NOT NULL DEFAULT '[]'::jsonb,
  downstream_contexts   JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                TEXT NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'archived')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, context_key)
);

CREATE INDEX IF NOT EXISTS bounded_contexts_project_status
  ON bounded_contexts(project_id, status);

CREATE TABLE IF NOT EXISTS glossary_terms (
  project_id            TEXT NOT NULL REFERENCES projects(id),
  term_key              TEXT NOT NULL,
  canonical_term        TEXT NOT NULL,
  definition            TEXT NOT NULL,
  bounded_context_key   TEXT,
  forbidden_aliases     JSONB NOT NULL DEFAULT '[]'::jsonb,
  examples              JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                TEXT NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'archived')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, term_key),
  FOREIGN KEY (project_id, bounded_context_key)
    REFERENCES bounded_contexts(project_id, context_key)
);

CREATE INDEX IF NOT EXISTS glossary_terms_project_status
  ON glossary_terms(project_id, status);

CREATE TABLE IF NOT EXISTS self_model_seeds (
  project_id   TEXT PRIMARY KEY REFERENCES projects(id),
  seed_key     TEXT NOT NULL,
  version      INTEGER NOT NULL,
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
`,
  },
  {
    id: '009_branch_claims_enabled.sql',
    sql: `-- Day-1 pilot: projects may disable IntentMeans branch claims (e.g. OpenClinXR uses BothyBoard leases).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS branch_claims_enabled BOOLEAN NOT NULL DEFAULT true;
`,
  },
  {
    id: '010_tool_telemetry.sql',
    sql: `-- Day-1 pilot M8 measurement: append-only MCP/API tool-call telemetry. No payloads or secrets are stored.
CREATE TABLE IF NOT EXISTS tool_telemetry (
  id            BIGSERIAL PRIMARY KEY,
  project_id    TEXT REFERENCES projects(id),
  tool_name     TEXT NOT NULL,
  card_id       TEXT,
  arm           TEXT CHECK (arm IN ('sidecar', 'control')),
  latency_ms    INTEGER NOT NULL DEFAULT 0,
  approx_tokens INTEGER NOT NULL DEFAULT 0,
  outcome       TEXT NOT NULL DEFAULT 'ok',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tool_telemetry_project_created ON tool_telemetry (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tool_telemetry_project_tool ON tool_telemetry (project_id, tool_name);
`,
  },
  {
    id: '011_evidence_review_surface.sql',
    sql: `-- Separate a web-reviewed human verdict from a headset-worn verdict. Nullable for legacy rows.
ALTER TABLE evidence
  ADD COLUMN IF NOT EXISTS review_surface TEXT
    CHECK (review_surface IN ('web_reviewed', 'headset_worn', 'automated'));
`,
  },
  {
    id: '012_branch_scope_coordination.sql',
    sql: `-- Parallel preparation: branch-scope coordination fields. Additive only.
-- claimed_at stays null for pre-existing rows (no backfill).
-- advisory_paths never affect the scope gate; they are coordination-only.
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS base_sha TEXT;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS host TEXT;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS advisory_paths JSONB NOT NULL DEFAULT '[]'::jsonb;
`,
  },
  {
    id: '013_cross_project_adaptability.sql',
    sql: `-- Cross-project adaptability: per-repo workflow mode, evidence environment tier, related projects. Additive only.
ALTER TABLE project_repos
  ADD COLUMN IF NOT EXISTS workflow_mode TEXT NOT NULL DEFAULT 'pr_gated'
    CHECK (workflow_mode IN ('pr_gated', 'trunk_direct'));
ALTER TABLE evidence
  ADD COLUMN IF NOT EXISTS environment_tier TEXT
    CHECK (environment_tier IN ('offline_ci', 'local_gpu', 'headset_live'));
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS related_project_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
`,
  },
  {
    id: '014_admin_invites.sql',
    sql: `-- Admin site: project invites by GitHub username/id and display login on principals. Additive only.
ALTER TABLE principals ADD COLUMN IF NOT EXISTS github_login TEXT;

CREATE TABLE IF NOT EXISTS project_invites (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL REFERENCES projects(id),
  github_login          TEXT NOT NULL,
  github_user_id        BIGINT NOT NULL,
  role                  TEXT NOT NULL CHECK (role IN ('owner','worker','delegated_closer')),
  invited_by            TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at            TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '14 days'),
  accepted_at           TIMESTAMPTZ,
  accepted_principal_id TEXT,
  revoked_at            TIMESTAMPTZ,
  FOREIGN KEY (project_id, invited_by) REFERENCES principals(project_id, id),
  FOREIGN KEY (project_id, accepted_principal_id) REFERENCES principals(project_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS project_invites_pending_unique
  ON project_invites(project_id, github_user_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS project_invites_project_pending
  ON project_invites(project_id, created_at DESC)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS project_invites_github_user_pending
  ON project_invites(github_user_id, created_at DESC)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
`,
  },
  {
    id: '015_placeholder_github_ids.sql',
    sql: `-- Seeded demo principals used positive placeholder GitHub IDs that could collide with
-- real GitHub accounts. GitHub user IDs are always positive, so move seed placeholders
-- to negative IDs. A real owner must be bound by GitHub-username invite or by an
-- operator update to a verified positive GitHub user id.
--
-- Scoped to known seeded principal IDs so legitimately invited real users are never
-- rewritten, even if they happen to share a legacy numeric placeholder.

UPDATE principals
SET github_user_id = -github_user_id
WHERE github_user_id > 0
  AND (
    (project_id = 'prj_openclinxr' AND id = 'own_patrick' AND github_user_id = 1)
    OR (project_id = 'prj_openclinxr' AND id = 'cls_maya' AND github_user_id = 2)
    OR (project_id = 'prj_openclinxr' AND role = 'worker' AND github_user_id = 3
        AND id IN ('wrk_engineer', 'wrk_claude', 'wrk_codex', 'wrk_grok', 'wrk_opencode', 'wrk_antigravity'))
    OR (project_id = 'prj_openclinxr' AND role = 'delegated_closer' AND github_user_id BETWEEN 20 AND 99
        AND id LIKE 'cls_%' AND id <> 'cls_maya')
    OR (project_id = 'prj_opencloudxr' AND id = 'own_patrick' AND github_user_id = 1)
    OR (project_id = 'prj_opencloudxr' AND id = 'wrk_engineer' AND github_user_id = 3)
    OR (project_id = 'prj_intentmeans' AND id = 'own_intentmeans' AND github_user_id = 11)
    OR (project_id = 'prj_intentmeans' AND id = 'wrk_intentmeans_engineer' AND github_user_id = 12)
  );
`,
  },
  {
    id: '016_token_issued_by.sql',
    sql: `-- Token provenance + optional closer scope on invites. Additive only.
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS issued_by TEXT;
ALTER TABLE project_invites ADD COLUMN IF NOT EXISTS closer_scope JSONB;
`,
  },
  {
    id: '017_merge_group_base_sha.sql',
    sql: `-- Merge-group gate evaluates the full base..head range. Additive only.
-- NULL means the base is unknown, which the gate treats as an incomplete range (fail closed).
ALTER TABLE merge_group_evaluations ADD COLUMN IF NOT EXISTS base_sha TEXT;
`,
  },
  {
    id: '018_ci_health_commit_order.sql',
    sql: `-- Late CI results for an older commit must not replace newer default-branch CI health. Additive only.
-- NULL means unknown; CI events are then recorded in arrival order.
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS ci_last_checked_commit_at TIMESTAMPTZ;
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS default_branch_tip_sha TEXT;
`,
  },
  {
    id: '019_ci_health_baseline.sql',
    sql: `-- Snapshot immediately before ci_last_checked_sha. NULL count marks an unknown baseline.
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS ci_prior_green_sha TEXT;
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS ci_prior_red_count INTEGER;

CREATE INDEX IF NOT EXISTS events_ci_health_alert ON events(project_id, ref_id)
  WHERE kind = 'ci_health_alert';
`,
  },
];
