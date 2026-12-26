import { createDb } from '@intentmeans/db';
import { describe, expect, it } from 'vitest';

describe('migration 012 branch scope coordination', () => {
  it('adds coordination columns, keeps existing claims, and is idempotent', async () => {
    const db = await createDb({ usePglite: true });
    const applied = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(applied.map((row) => row.id)).toContain('012_branch_scope_coordination.sql');

    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'branch_scopes'`,
    );
    expect(columns.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['claimed_at', 'expires_at', 'base_sha', 'host', 'advisory_paths']),
    );

    await db.query(
      `INSERT INTO projects (id, name, intent_version, profile) VALUES ('prj_012', 'Demo', 0, '{}'::jsonb)`,
    );
    await db.query(
      `INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
       VALUES ('repo_012', 'prj_012', 11, 22, 'simnova/demo', 'main')`,
    );
    await db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id) VALUES ('prj_012', 'owner_012', 'owner', 1)`,
    );
    await db.query(
      `INSERT INTO branch_scopes (project_id, id, github_repo_id, branch, holder_id, outcome_id, paths)
       VALUES ('prj_012', 'scp_012', 11, 'wt/legacy', 'owner_012', 'O-1', '["src/"]'::jsonb)`,
    );
    const rows = await db.query(
      `SELECT claimed_at, expires_at, base_sha, host, advisory_paths FROM branch_scopes WHERE project_id = 'prj_012'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.claimed_at).toBeNull();
    expect(rows[0]?.expires_at).toBeNull();
    expect(rows[0]?.base_sha).toBeNull();
    expect(rows[0]?.host).toBeNull();
    expect(rows[0]?.advisory_paths).toEqual([]);

    // Re-running the additive migration is a no-op.
    for (const statement of [
      'ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ',
      'ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ',
      'ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS base_sha TEXT',
      'ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS host TEXT',
      `ALTER TABLE branch_scopes ADD COLUMN IF NOT EXISTS advisory_paths JSONB NOT NULL DEFAULT '[]'::jsonb`,
    ]) {
      await db.query(statement);
    }
    const after = await db.query(
      `SELECT claimed_at FROM branch_scopes WHERE project_id = 'prj_012'`,
    );
    expect(after[0]?.claimed_at).toBeNull();
    await db.close();
  });
});
