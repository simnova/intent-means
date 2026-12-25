-- API friction fixes: persist optional evidence summary for readback via list_evidence.
ALTER TABLE evidence ADD COLUMN IF NOT EXISTS summary TEXT;
