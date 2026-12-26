-- Day-1 pilot M8 measurement: append-only MCP/API tool-call telemetry. No payloads or secrets are stored.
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
