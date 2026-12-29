import { MIGRATIONS } from './migration-sql.js';
import type { SqlClient } from './types.js';

/** Shared with scripts/migrate.mjs so build-time and runtime migrations exclude each other. */
const MIGRATION_LOCK_ID = 7272741;
/** Same bound as scripts/migrate.mjs. Also limits table-lock waits inside a migration. */
const MIGRATION_LOCK_TIMEOUT = '60s';

/**
 * Run `fn` in a transaction that holds the migration lock. The lock is
 * transaction-scoped, so Postgres releases it on commit, rollback or a lost
 * connection, and it stays on one backend behind a transaction-mode pooler.
 */
async function withMigrationLock<T>(db: SqlClient, fn: (tx: SqlClient) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec(`SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`);
    await tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
    return fn(tx);
  });
}

/** Recorded migration IDs, or null when schema_migrations does not exist yet. */
async function readRecordedIds(db: SqlClient): Promise<Set<string> | null> {
  const tables = await db.query<{ present: boolean }>(
    `SELECT to_regclass('schema_migrations') IS NOT NULL AS present`,
  );
  if (tables[0]?.present !== true) {
    return null;
  }
  const rows = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
  return new Set(rows.map((row) => row.id));
}

/** Apply pending migrations and return the IDs applied by this call, in order. */
export async function migrate(db: SqlClient): Promise<string[]> {
  // Unlocked read: an up-to-date database never waits on the lock. It only
  // narrows the work; each pending migration is re-checked under the lock.
  const recorded = await readRecordedIds(db);
  if (recorded === null) {
    await withMigrationLock(db, (tx) =>
      tx.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `),
    );
  }

  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    if (recorded?.has(migration.id)) {
      continue;
    }
    const didApply = await withMigrationLock(db, async (tx) => {
      const existing = await tx.query<{ id: string }>(
        'SELECT id FROM schema_migrations WHERE id = $1',
        [migration.id],
      );
      if (existing.length > 0) {
        return false;
      }
      await tx.exec(migration.sql);
      await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
      return true;
    });
    if (didApply) {
      applied.push(migration.id);
    }
  }
  return applied;
}
