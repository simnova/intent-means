import { getHealth } from '@intentmeans/api';
import type { SqlClient } from '@intentmeans/db';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fakePostgres = vi.hoisted(() => ({ enabled: false }));

type DatabaseTarget = { kind: 'postgres'; databaseUrl: string } | { kind: 'pglite' };

type DbModule = {
  getDb: () => Promise<SqlClient>;
  pingDb: (db: SqlClient) => Promise<void>;
  readLastReconcileAt: (db: SqlClient) => Promise<string | null>;
  resolveDatabaseTarget: () => DatabaseTarget;
};

vi.mock('@intentmeans/db', async (importOriginal) => {
  const actual = (await importOriginal()) as unknown as DbModule;
  return {
    ...actual,
    getDb: vi.fn(async () => {
      if (fakePostgres.enabled) {
        return {} as SqlClient;
      }
      return actual.getDb();
    }),
    pingDb: vi.fn(async (db: SqlClient) => {
      if (fakePostgres.enabled) {
        return;
      }
      return actual.pingDb(db);
    }),
    readLastReconcileAt: vi.fn(async (db: SqlClient) => {
      if (fakePostgres.enabled) {
        return null;
      }
      return actual.readLastReconcileAt(db);
    }),
    resolveDatabaseTarget: vi.fn((): DatabaseTarget => {
      if (fakePostgres.enabled) {
        return {
          kind: 'postgres',
          databaseUrl: 'postgres://user:secret@127.0.0.1:5432/intentmeans',
        };
      }
      return actual.resolveDatabaseTarget();
    }),
  };
});

afterEach(() => {
  fakePostgres.enabled = false;
  vi.unstubAllEnvs();
});

describe('health', () => {
  it('reports GitHub as not configured when App credentials are absent', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
    vi.stubEnv('DATABASE_URL', '');
    const health = await getHealth();
    expect(health.github.configured).toBe(false);
    expect(health.database.ok).toBe(true);
    expect(health.database.backend).toBe('pglite');
    expect(health.ok).toBe(true);
  });

  it('reports pglite when DATABASE_URL is set but INTENTMEANS_USE_PGLITE=1 outside production', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', 'postgres://user:super-secret@127.0.0.1:5432/intentmeans');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('NEXT_PHASE', '');
    const health = await getHealth();
    expect(health.database.ok).toBe(true);
    expect(health.database.backend).toBe('pglite');
    expect(health.ok).toBe(true);
    expect(JSON.stringify(health)).not.toContain('super-secret');
  });

  it('reports postgres when the database target resolves to postgres', async () => {
    fakePostgres.enabled = true;
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', 'postgres://user:secret@127.0.0.1:5432/intentmeans');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('NEXT_PHASE', '');
    const health = await getHealth();
    expect(health.database.ok).toBe(true);
    expect(health.database.backend).toBe('postgres');
    expect(health.ok).toBe(true);
    expect(JSON.stringify(health)).not.toContain('secret');
    expect(JSON.stringify(health)).not.toMatch(/DATABASE_URL/);
  });

  it('fails loudly in production when DATABASE_URL is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('NEXT_PHASE', '');
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'webhook');
    vi.stubEnv('CRON_SECRET', 'cron');
    vi.stubEnv('INTENTMEANS_OPERATOR_SECRET', 'operator');
    const health = await getHealth();
    expect(health.ok).toBe(false);
    expect(health.database.ok).toBe(false);
    expect(health.database.backend).toBe('unconfigured');
    expect(health.database.error).toBe('database unavailable');
    expect(JSON.stringify(health)).not.toMatch(/DATABASE_URL/);
  });

  it('does not leak the connection string when the database is unavailable in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', 'postgres://user:super-secret@127.0.0.1:5432/intentmeans');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('NEXT_PHASE', '');
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'webhook');
    vi.stubEnv('CRON_SECRET', 'cron');
    vi.stubEnv('INTENTMEANS_OPERATOR_SECRET', 'operator');
    const health = await getHealth();
    expect(health.ok).toBe(false);
    expect(health.database.ok).toBe(false);
    expect(health.database.backend).toBe('unconfigured');
    expect(health.database.error).toBe('database unavailable');
    expect(JSON.stringify(health)).not.toContain('super-secret');
    expect(JSON.stringify(health)).not.toMatch(/DATABASE_URL/);
  });
});
