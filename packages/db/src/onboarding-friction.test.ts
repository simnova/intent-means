import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate } from './migrate';
import { MIGRATIONS } from './migration-sql';
import { createPgliteClient } from './pglite';

describe('migration 005 onboarding friction', () => {
  it('applies on top of migrations 001-004 in PGLite', async () => {
    const db = await createPgliteClient();
    const applied = await migrate(db);
    expect(applied).toContain('005_onboarding_friction.sql');
    const columns = await db.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_name = 'principals' AND column_name = 'github_user_id'`,
    );
    expect(columns[0]?.is_nullable).toBe('YES');
    await db.close();
  });

  it('allows a worker principal with NULL github_user_id', async () => {
    const db = await createPgliteClient();
    await migrate(db);
    await db.exec(`INSERT INTO projects (id, name, profile) VALUES ('p1', 'Demo', '{}'::jsonb)`);
    await db.exec(
      `INSERT INTO principals (project_id, id, role, github_user_id) VALUES ('p1', 'w1', 'worker', NULL)`,
    );
    const rows = await db.query<{ id: string }>(
      `SELECT id FROM principals WHERE project_id = 'p1' AND github_user_id IS NULL`,
    );
    expect(rows).toHaveLength(1);
    await db.close();
  });

  it('migration sql file matches embedded migration entry', () => {
    const fileSql = readFileSync(
      resolve(process.cwd(), 'migrations/005_onboarding_friction.sql'),
      'utf8',
    );
    const embedded = MIGRATIONS.find((m) => m.id === '005_onboarding_friction.sql');
    expect(embedded).toBeDefined();
    expect(embedded!.sql).toBe(fileSql);
  });
});
