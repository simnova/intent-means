import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const ID = '018_ci_health_commit_order.sql';
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('migration 018 CI health commit order', () => {
  it('registers the same SQL as the migration file', () => {
    const file = readFileSync(path.join(PACKAGE_DIR, 'migrations', ID), 'utf8');
    const registered = readFileSync(path.join(PACKAGE_DIR, 'src', 'migration-sql.ts'), 'utf8');
    expect(registered).toContain(`id: '${ID}',\n    sql: \`${file}\`,`);
  });

  it('adds nullable commit time and tip columns', async () => {
    const db = await openTestDb();
    const columns = await db.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'project_repos'
         AND column_name IN ('ci_last_checked_commit_at', 'default_branch_tip_sha')
       ORDER BY column_name`,
    );
    expect(columns).toEqual([
      {
        column_name: 'ci_last_checked_commit_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
      },
      { column_name: 'default_branch_tip_sha', data_type: 'text', is_nullable: 'YES' },
    ]);
    await db.close();
  });
});
