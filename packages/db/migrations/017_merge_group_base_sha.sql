-- Merge-group gate evaluates the full base..head range. Additive only.
-- NULL means the base is unknown, which the gate treats as an incomplete range (fail closed).
ALTER TABLE merge_group_evaluations ADD COLUMN IF NOT EXISTS base_sha TEXT;
