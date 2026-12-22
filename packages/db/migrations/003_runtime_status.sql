-- Operational status for the public health endpoint. No secrets or tenant data.
CREATE TABLE IF NOT EXISTS runtime_status (
  id TEXT PRIMARY KEY,
  last_reconcile_at TIMESTAMPTZ
);
INSERT INTO runtime_status (id) VALUES ('reconcile') ON CONFLICT (id) DO NOTHING;
