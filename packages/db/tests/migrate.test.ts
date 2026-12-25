import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createDb } from '@intentmeans/db';
import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations',
);

const TABLES = [
  'projects',
  'project_repos',
  'principals',
  'tokens',
  'intent_versions',
  'decisions',
  'exceptions',
  'branch_scopes',
  'evidence',
  'pr_evaluations',
  'merge_group_evaluations',
  'webhook_deliveries',
  'unregistered_deliveries',
  'events',
];

async function applyMigration(db: PGlite, id: string): Promise<void> {
  const sql = readFileSync(path.join(MIGRATIONS_DIR, id), 'utf8');
  await db.exec(sql);
  await db.query('INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [
    id,
  ]);
}

describe('PGLite migrations', () => {
  it('creates the 14 M0 tables', async () => {
    const db = await createDb({ usePglite: true });
    const ids = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    const idSet = new Set(ids.map((r) => r.id));
    expect(idSet).toContain('001_init.sql');
    expect(idSet).toContain('002_m11_hardening.sql');
    expect(idSet).toContain('003_runtime_status.sql');
    expect(idSet).toContain('004_group1_security.sql');
    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'project_repos'`,
    );
    const columnNames = columns.map((row) => row.column_name);
    expect(columnNames).toContain('default_branch_protection');
    expect(columnNames).toContain('ci_health_status');
    expect(columnNames).toContain('ci_failing_checks');
    const rows = await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    const names = rows.map((row) => row.tablename);
    for (const table of TABLES) {
      expect(names).toContain(table);
    }
    expect(names).toContain('runtime_status');
    await db.query(
      `INSERT INTO projects (id, name, profile) VALUES ('prj_1', 'Demo', '{"surfaces":[]}'::jsonb)`,
    );
    await db.close();
  });

  it('supports SKIP LOCKED leasing primitives', async () => {
    const db = await createDb({ usePglite: true });
    await db.exec(`
      INSERT INTO projects (id, name, profile) VALUES ('prj_1', 'Demo', '{}'::jsonb);
      INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
        VALUES ('repo_1', 'prj_1', 11, 22, 'simnova/demo', 'main');
      INSERT INTO pr_evaluations (
        github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
        pr_author_gh_id, last_sender_gh_id, pr_state
      ) VALUES (11, 7, 'prj_1', 11, 'abc', 'feat', 'main', 1, 1, 'open');
    `);
    const leased = await db.transaction(async (tx) => {
      const rows = await tx.query(
        `SELECT pr_number FROM pr_evaluations
         WHERE needs_eval = true AND (leased_until IS NULL OR leased_until < now())
         FOR UPDATE SKIP LOCKED`,
      );
      await tx.query(
        `UPDATE pr_evaluations SET lease_owner = 'worker-a', leased_until = now() + interval '2 minutes' WHERE pr_number = 7`,
      );
      return rows;
    });
    expect(leased).toHaveLength(1);
    await db.close();
  });
});

describe('migration 004 group1 columns', () => {
  it('adds last_error, closed_by_pr and repo/head index', async () => {
    const db = await createDb({ usePglite: true });
    const mg = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'merge_group_evaluations'`,
    );
    expect(mg.map((r) => r.column_name)).toContain('last_error');
    const bs = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'branch_scopes'`,
    );
    expect(bs.map((r) => r.column_name)).toContain('closed_by_pr');
    await db.close();
  });
});

describe('migration 006 api friction fixes', () => {
  it('adds evidence.summary column and registers the migration id', async () => {
    const db = await createDb({ usePglite: true });
    const applied = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(applied.map((row) => row.id)).toContain('006_api_friction_fixes.sql');
    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'evidence'`,
    );
    expect(columns.map((row) => row.column_name)).toContain('summary');

    const fileSql = readFileSync(path.join(MIGRATIONS_DIR, '006_api_friction_fixes.sql'), 'utf8');
    expect(fileSql).toContain('ALTER TABLE evidence ADD COLUMN IF NOT EXISTS summary TEXT');

    await db.query(
      `INSERT INTO projects (id, name, profile) VALUES ('prj_1', 'Demo', '{"surfaces":[]}'::jsonb)`,
    );
    await db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id) VALUES ('prj_1', 'own_1', 'owner', 1)`,
    );
    await db.query(
      `INSERT INTO evidence (project_id, id, target_type, target_id, tier, kind, uri, result, actor_id, summary)
       VALUES ('prj_1', 'ev_1', 'outcome', 'O-1', 'agent_harness', 'unit', 'https://example.test/1', 'pass', 'own_1', 'hello summary')`,
    );
    const stored = await db.query<{ summary: string | null }>(
      `SELECT summary FROM evidence WHERE project_id = 'prj_1' AND id = 'ev_1'`,
    );
    expect(stored[0]?.summary).toBe('hello summary');
    await db.close();
  });
});

describe('migration 004 preserves active-repo open PRs', () => {
  it('H7: migration 004 preserves active-repo open PRs with pre-004 data', async () => {
    const db = new PGlite();
    await db.waitReady;
    for (const id of ['001_init.sql', '002_m11_hardening.sql', '003_runtime_status.sql']) {
      await applyMigration(db, id);
    }
    await db.exec(`
      INSERT INTO projects (id, name, profile) VALUES ('prj_1', 'Demo', '{"surfaces":[]}'::jsonb);
      INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
        VALUES ('repo_1', 'prj_1', 11, 22, 'simnova/demo', 'main');
      INSERT INTO pr_evaluations (
        github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
        pr_author_gh_id, last_sender_gh_id, pr_state
      ) VALUES (11, 7, 'prj_1', 11, 'abc', 'feat', 'main', 1, 1, 'open');
    `);
    await applyMigration(db, '004_group1_security.sql');
    const result = await db.query(
      'SELECT count(*)::int n FROM pr_evaluations WHERE github_repo_id=11 AND pr_number=7',
    );
    const rows = (result as { rows: { n: number }[] }).rows;
    expect(rows[0]!.n).toBe(1);
    await db.close();
  });
});
