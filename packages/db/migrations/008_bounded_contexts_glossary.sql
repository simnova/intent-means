-- Additive DDD Intent-layer primitives: Bounded Contexts and Ubiquitous Language.
-- Human-owned, project-scoped, unique slugs. Shared Kernel glossary terms use a null context key.

CREATE TABLE IF NOT EXISTS bounded_contexts (
  project_id            TEXT NOT NULL REFERENCES projects(id),
  context_key           TEXT NOT NULL,
  name                  TEXT NOT NULL,
  purpose               TEXT NOT NULL,
  watch_paths           JSONB NOT NULL DEFAULT '[]'::jsonb,
  owned_concepts        JSONB NOT NULL DEFAULT '[]'::jsonb,
  upstream_contexts     JSONB NOT NULL DEFAULT '[]'::jsonb,
  downstream_contexts   JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                TEXT NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'archived')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, context_key)
);

CREATE INDEX IF NOT EXISTS bounded_contexts_project_status
  ON bounded_contexts(project_id, status);

CREATE TABLE IF NOT EXISTS glossary_terms (
  project_id            TEXT NOT NULL REFERENCES projects(id),
  term_key              TEXT NOT NULL,
  canonical_term        TEXT NOT NULL,
  definition            TEXT NOT NULL,
  bounded_context_key   TEXT,
  forbidden_aliases     JSONB NOT NULL DEFAULT '[]'::jsonb,
  examples              JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                TEXT NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'archived')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, term_key),
  FOREIGN KEY (project_id, bounded_context_key)
    REFERENCES bounded_contexts(project_id, context_key)
);

CREATE INDEX IF NOT EXISTS glossary_terms_project_status
  ON glossary_terms(project_id, status);

CREATE TABLE IF NOT EXISTS self_model_seeds (
  project_id   TEXT PRIMARY KEY REFERENCES projects(id),
  seed_key     TEXT NOT NULL,
  version      INTEGER NOT NULL,
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
