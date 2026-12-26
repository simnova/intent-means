import type { SqlClient } from '@intentmeans/db';

// Evidence rows recorded before migration 011 added evidence.review_surface
// have a NULL surface with the prior (legacy) meaning: they satisfied worn
// requirements. Rows recorded after 011 with an omitted surface are also
// NULL but are unspecified and must not satisfy headset_worn. The two are
// distinguished by comparing evidence.at against the migration's
// applied_at in schema_migrations (same database clock on both sides), so
// legacy means strictly before the migration applied.

// Returns the applied_at of migration 011 as epoch milliseconds, or null
// when the migration is not recorded (fail-closed: no legacy rows).
export async function reviewSurfaceLegacyCutoffMs(db: SqlClient): Promise<number | null> {
  try {
    const rows = await db.query<{ applied_at: unknown }>(
      `SELECT applied_at FROM schema_migrations WHERE id = '011_evidence_review_surface.sql'`,
    );
    return timestampMs(rows[0]?.applied_at);
  } catch {
    return null;
  }
}

export function isLegacyNullReviewSurface(at: unknown, cutoffMs: number | null): boolean {
  if (cutoffMs === null) {
    return false;
  }
  const recordedAt = timestampMs(at);
  return recordedAt !== null && recordedAt < cutoffMs;
}

function timestampMs(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}
