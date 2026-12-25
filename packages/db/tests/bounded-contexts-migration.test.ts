import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '@intentmeans/db';
import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations',
);

describe('migration 008 bounded contexts and glossary', () => {
  it('adds DDD tables, unique slugs, and matching SQL files', async () => {
    const db = await createDb({ usePglite: true });
    const applied = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(applied.map((row) => row.id)).toContain('008_bounded_contexts_glossary.sql');

    const tables = await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
    );
    const names = tables.map((row) => row.tablename);
    expect(names).toEqual(
      expect.arrayContaining(['bounded_contexts', 'glossary_terms', 'self_model_seeds']),
    );

    const fileSql = readFileSync(
      path.join(MIGRATIONS_DIR, '008_bounded_contexts_glossary.sql'),
      'utf8',
    );
    expect(fileSql).toContain('CREATE TABLE IF NOT EXISTS bounded_contexts');
    expect(fileSql).toContain('CREATE TABLE IF NOT EXISTS glossary_terms');

    await db.query(
      `INSERT INTO projects (id, name, profile) VALUES ('prj_1', 'Demo', '{"surfaces":[]}'::jsonb)`,
    );
    await db.query(
      `INSERT INTO bounded_contexts (project_id, context_key, name, purpose)
       VALUES ('prj_1', 'charter-intent', 'Charter', 'Durable Intent')`,
    );
    await db.query(
      `INSERT INTO glossary_terms (project_id, term_key, canonical_term, definition, bounded_context_key)
       VALUES ('prj_1', 'intent', 'Intent', 'Human-owned intent', 'charter-intent')`,
    );
    await expect(
      db.query(
        `INSERT INTO bounded_contexts (project_id, context_key, name, purpose)
         VALUES ('prj_1', 'charter-intent', 'Dup', 'Dup')`,
      ),
    ).rejects.toThrow();
    await db.close();
  });
});
