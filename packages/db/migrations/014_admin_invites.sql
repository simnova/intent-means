-- Admin site: project invites by GitHub username/id and display login on principals. Additive only.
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
