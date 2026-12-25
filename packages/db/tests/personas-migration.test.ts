import { createDb } from '@intentmeans/db';
import { describe, expect, it } from 'vitest';

describe('migration 007 admin ui personas', () => {
  it('adds agent persona columns and ui_sessions', async () => {
    const db = await createDb({ usePglite: true });
    const applied = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(applied.map((row) => row.id)).toContain('007_admin_ui_personas.sql');
    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'principals'`,
    );
    expect(columns.map((row) => row.column_name)).toEqual(
      expect.arrayContaining([
        'agent_id',
        'display_name',
        'harness',
        'personality',
        'capabilities',
      ]),
    );
    const tables = await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
    );
    expect(tables.map((row) => row.tablename)).toContain('ui_sessions');
    await db.close();
  });
});
