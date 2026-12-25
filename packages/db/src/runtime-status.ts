import type { SqlClient } from './types.js';

export async function recordReconcileSuccess(db: SqlClient): Promise<void> {
  await db.query(
    `INSERT INTO runtime_status (id, last_reconcile_at) VALUES ('reconcile', now())
     ON CONFLICT (id) DO UPDATE SET last_reconcile_at = now()`,
  );
}

export async function readLastReconcileAt(db: SqlClient): Promise<string | null> {
  const rows = await db.query<{ last_reconcile_at: Date | string | null }>(
    `SELECT last_reconcile_at FROM runtime_status WHERE id = 'reconcile'`,
  );
  const value = rows[0]?.last_reconcile_at;
  if (!value) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
