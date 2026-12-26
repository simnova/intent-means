import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getHealth, getRuntime } from '@intentmeans/api';
import { createDb, readLastReconcileAt, recordReconcileSuccess } from '@intentmeans/db';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('health on the shared database', () => {
  it('shares one on-disk client between runtime and 20 concurrent health checks', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'intentmeans-health-shared-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('INTENTMEANS_PGLITE_DATA_DIR', dir);
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'dev-webhook-secret');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('NEXT_PHASE', '');

    const [runtime, ...healths] = await Promise.all([
      getRuntime(),
      ...Array.from({ length: 20 }, () => getHealth()),
    ]);
    for (const health of healths) {
      expect(health.ok).toBe(true);
      expect(health.database).toMatchObject({ ok: true, backend: 'pglite' });
    }

    // Writes through the runtime are visible to health on the same client:
    // last_success_at must come from the shared database, not a fresh one.
    await recordReconcileSuccess(runtime.db);
    await runtime.db.query(`INSERT INTO projects (id, name, profile) VALUES ($1, $2, $3::jsonb)`, [
      'prj_health_shared',
      'Health Shared',
      JSON.stringify({ surfaces: [] }),
    ]);
    const afterWrite = await getHealth();
    expect(afterWrite.reconcile.last_success_at).toBeTruthy();
    expect(Number.isNaN(Date.parse(afterWrite.reconcile.last_success_at ?? ''))).toBe(false);

    const moreHealth = await Promise.all(Array.from({ length: 20 }, () => getHealth()));
    for (const health of moreHealth) {
      expect(health.ok).toBe(true);
    }
    const countRows = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM projects WHERE id = 'prj_health_shared'`,
    );
    expect(Number(countRows[0]?.n)).toBe(1);

    await runtime.db.close();

    const reopened = await createDb({ usePglite: true, pgliteDataDir: dir });
    try {
      const rows = await reopened.query<{ id: string }>(
        `SELECT id FROM projects WHERE id = 'prj_health_shared'`,
      );
      expect(rows.map((row) => row.id)).toEqual(['prj_health_shared']);
      expect(await readLastReconcileAt(reopened)).toBeTruthy();
    } finally {
      await reopened.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
