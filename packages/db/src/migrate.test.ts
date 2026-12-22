import { describe, expect, it } from 'vitest';
import { migrate } from './migrate';
import { createPgliteClient } from './pglite';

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

describe('PGLite migrations', () => {
  it('creates the 14 M0 tables and is idempotent', async () => {
    const db = await createPgliteClient();
    const first = await migrate(db);
    expect(first).toContain('001_init.sql');
    expect(first).toContain('002_m11_hardening.sql');
    expect(first).toContain('003_runtime_status.sql');
    const second = await migrate(db);
    expect(second).toEqual([]);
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
    const db = await createPgliteClient();
    await migrate(db);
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
