-- Separate a web-reviewed human verdict from a headset-worn verdict. Nullable for legacy rows.
ALTER TABLE evidence
  ADD COLUMN IF NOT EXISTS review_surface TEXT
    CHECK (review_surface IN ('web_reviewed', 'headset_worn', 'automated'));
