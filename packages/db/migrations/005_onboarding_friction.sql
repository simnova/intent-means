-- Onboarding friction fixes: nullable github_user_id for worker principals, parent outcome support is JSON-level.
ALTER TABLE principals
  ALTER COLUMN github_user_id DROP NOT NULL;

-- No DB-level SHA regex checks existed prior to this migration; commit SHA length
-- validation is enforced in application code (40 or 64 lowercase hex characters).
