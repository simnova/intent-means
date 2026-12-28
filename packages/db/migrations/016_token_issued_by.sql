-- Token provenance + optional closer scope on invites. Additive only.
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS issued_by TEXT;
ALTER TABLE project_invites ADD COLUMN IF NOT EXISTS closer_scope JSONB;
