import { createDb } from '@intentmeans/db';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('production database selection', () => {
  it('uses PGLite for local development when DATABASE_URL is unset', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('NEXT_PHASE', '');
    const db = await createDb();
    expect(db).toBeTruthy();
    await db.close();
  });

  it('uses Postgres when DATABASE_URL is set', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', 'postgres://localhost/intentmeans');
    // createDb will try to create postgres client; connection may fail, but target selection happens before connect.
    // We only assert that it does not throw the missing-URL error.
    await expect(createDb()).rejects.not.toThrow(/DATABASE_URL is not set/);
  });

  it('refuses PGLite in production even when INTENTMEANS_USE_PGLITE is set', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('DATABASE_URL', 'postgres://localhost/intentmeans');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('NEXT_PHASE', '');
    await expect(createDb()).rejects.toThrow(/PGLite is not allowed in production/);
  });

  it('fails loudly in production when DATABASE_URL is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('NEXT_PHASE', '');
    await expect(createDb()).rejects.toThrow(/DATABASE_URL is not set/);
  });

  it('fails on the published host when DATABASE_URL is missing', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('CURSOR_APP_ID', 'app_123');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('NEXT_PHASE', '');
    await expect(createDb()).rejects.toThrow(/DATABASE_URL is not set/);
  });

  it('allows a production build without DATABASE_URL so the host can rebuild', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CURSOR_APP_ID', 'app_123');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    const db = await createDb();
    expect(db).toBeTruthy();
    await db.close();
  });

  it('createDb throws in production without DATABASE_URL', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('NEXT_PHASE', '');
    await expect(createDb()).rejects.toThrow(/DATABASE_URL is not set/);
  });
});
