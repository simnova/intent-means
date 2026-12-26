-- Day-1 pilot: projects may disable IntentMeans branch claims (e.g. OpenClinXR uses BothyBoard leases).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS branch_claims_enabled BOOLEAN NOT NULL DEFAULT true;
