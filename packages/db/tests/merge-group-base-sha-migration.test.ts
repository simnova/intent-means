import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createDb } from '@intentmeans/db';
import { describe, expect, it } from 'vitest';

const ID = '017_merge_group_base_sha.sql';
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationSql = (id: string) => readFileSync(path.join(PACKAGE_DIR, 'migrations', id), 'utf8');

describe('migration 017 merge group base_sha', () => {
  it('registers the same SQL as the migration file', () => {
    const registered = readFileSync(path.join(PACKAGE_DIR, 'src', 'migration-sql.ts'), 'utf8');
    expect(registered).toContain(`id: '${ID}',\n    sql: \`${migrationSql(ID)}\`,`);
  });

  it('adds a nullable base_sha on a fresh database', async () => {
    const db = await createDb({ usePglite: true });
    const applied = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(applied.map((row) => row.id)).toContain(ID);
    const columns = await db.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'merge_group_evaluations' AND column_name = 'base_sha'`,
    );
    expect(columns).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);
    await db.close();
  });

  it('upgrades an existing database and keeps its rows with an unknown base', async () => {
    const db = new PGlite();
    const earlier = readdirSync(path.join(PACKAGE_DIR, 'migrations'))
      .filter((id) => id.endsWith('.sql') && id < ID)
      .sort();
    expect(earlier).toHaveLength(16);
    for (const id of earlier) {
      await db.exec(migrationSql(id));
    }
    await db.exec(`
      INSERT INTO projects (id, name, profile) VALUES ('prj_1', 'Demo', '{}'::jsonb);
      INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
        VALUES ('repo_1', 'prj_1', 11, 22, 'simnova/demo', 'main');
      INSERT INTO merge_group_evaluations (github_repo_id, head_sha, project_id, base_branch)
        VALUES (11, 'abc', 'prj_1', 'main');
    `);
    await db.exec(migrationSql(ID));
    const { rows } = await db.query('SELECT head_sha, base_sha FROM merge_group_evaluations');
    expect(rows).toEqual([{ head_sha: 'abc', base_sha: null }]);
    await db.close();
  });
});
