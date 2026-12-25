-- Admin UI + agent personality / capability profiles.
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
