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
const MIGRATION_SQL_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'src',
  'migration-sql.ts',
);

describe('migration 013 cross-project adaptability', () => {
  it('adds workflow_mode, environment_tier and related_project_ids with defaults and checks', async () => {
    const db = await createDb({ usePglite: true });
    const applied = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(applied.map((row) => row.id)).toContain('013_cross_project_adaptability.sql');

    // File SQL equals the registered SQL for 013.
    const fileSql = readFileSync(
      path.join(MIGRATIONS_DIR, '013_cross_project_adaptability.sql'),
      'utf8',
    );
    const registeredSource = readFileSync(MIGRATION_SQL_PATH, 'utf8');
    const marker = "id: '013_cross_project_adaptability.sql'";
    const markerIndex = registeredSource.indexOf(marker);
    expect(markerIndex).toBeGreaterThan(-1);
    const sqlStart = registeredSource.indexOf('sql: `', markerIndex);
    expect(sqlStart).toBeGreaterThan(-1);
    const sqlContentStart = sqlStart + 'sql: `'.length;
    const sqlEnd = registeredSource.indexOf('`', sqlContentStart);
    expect(sqlEnd).toBeGreaterThan(sqlContentStart);
    expect(registeredSource.slice(sqlContentStart, sqlEnd)).toBe(fileSql);

    const projectReposColumns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'project_repos'`,
    );
    expect(projectReposColumns.map((row) => row.column_name)).toContain('workflow_mode');
    const evidenceColumns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'evidence'`,
    );
    expect(evidenceColumns.map((row) => row.column_name)).toContain('environment_tier');
    const projectColumns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'projects'`,
    );
    expect(projectColumns.map((row) => row.column_name)).toContain('related_project_ids');

    await db.query(
      `INSERT INTO projects (id, name, intent_version, profile) VALUES ('prj_013', 'Demo', 0, '{}'::jsonb)`,
    );
    await db.query(
      `INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
       VALUES ('repo_013', 'prj_013', 11, 22, 'simnova/demo', 'main')`,
    );
    await db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id) VALUES ('prj_013', 'own_013', 'owner', 1)`,
    );

    const projectRows = await db.query(
      `SELECT related_project_ids FROM projects WHERE id = 'prj_013'`,
    );
    expect(projectRows[0]?.related_project_ids).toEqual([]);

    const repoRows = await db.query(
      `SELECT workflow_mode FROM project_repos WHERE id = 'repo_013'`,
    );
    expect(repoRows[0]?.workflow_mode).toBe('pr_gated');

    await expect(
      db.query(`UPDATE project_repos SET workflow_mode = 'bad' WHERE id = 'repo_013'`),
    ).rejects.toThrow();

    await db.query(
      `INSERT INTO evidence (project_id, id, target_type, target_id, tier, kind, uri, result, actor_id)
       VALUES ('prj_013', 'ev_013', 'outcome', 'O-1', 'agent_harness', 'unit', 'https://example.test/1', 'pass', 'own_013')`,
    );
    const evidenceRows = await db.query(
      `SELECT environment_tier FROM evidence WHERE id = 'ev_013'`,
    );
    expect(evidenceRows[0]?.environment_tier).toBeNull();

    await db.query(`UPDATE evidence SET environment_tier = 'headset_live' WHERE id = 'ev_013'`);
    const tierRows = await db.query(`SELECT environment_tier FROM evidence WHERE id = 'ev_013'`);
    expect(tierRows[0]?.environment_tier).toBe('headset_live');

    await expect(
      db.query(`UPDATE evidence SET environment_tier = 'bad' WHERE id = 'ev_013'`),
    ).rejects.toThrow();

    // projects.related_project_ids is NOT NULL with a default; explicit value sticks.
    await db.query(
      `UPDATE projects SET related_project_ids = '["prj_other"]'::jsonb WHERE id = 'prj_013'`,
    );
    const relatedRows = await db.query(
      `SELECT related_project_ids FROM projects WHERE id = 'prj_013'`,
    );
    expect(relatedRows[0]?.related_project_ids).toEqual(['prj_other']);
    await expect(
      db.query(`UPDATE projects SET related_project_ids = NULL WHERE id = 'prj_013'`),
    ).rejects.toThrow();

    await db.close();
  });
});
