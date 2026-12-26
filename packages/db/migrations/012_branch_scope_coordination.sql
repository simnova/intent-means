-- Parallel preparation: branch-scope coordination fields. Additive only.
-- claimed_at stays null for pre-existing rows (no backfill).
-- advisory_paths never affect the scope gate; they are coordination-only.
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS base_sha TEXT;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS host TEXT;
ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS advisory_paths JSONB NOT NULL DEFAULT '[]'::jsonb;
