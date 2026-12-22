import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from './connect';
import { DatabaseConfigError, resolveDatabaseTarget } from './production';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('production database selection', () => {
  it('uses PGLite for local development when DATABASE_URL is unset', () => {
    expect(
      resolveDatabaseTarget({
        env: { NODE_ENV: 'development' },
      }),
    ).toEqual({ kind: 'pglite' });
  });

  it('uses Postgres when DATABASE_URL is set', () => {
    expect(
      resolveDatabaseTarget({
        env: { NODE_ENV: 'production', DATABASE_URL: 'postgres://localhost/intentmeans' },
      }),
    ).toEqual({ kind: 'postgres', databaseUrl: 'postgres://localhost/intentmeans' });
  });

  it('refuses PGLite in production even when INTENTMEANS_USE_PGLITE is set', () => {
    expect(() =>
      resolveDatabaseTarget({
        env: {
          NODE_ENV: 'production',
          INTENTMEANS_USE_PGLITE: '1',
          DATABASE_URL: 'postgres://localhost/intentmeans',
        },
      }),
    ).toThrow(DatabaseConfigError);
  });

  it('fails loudly in production when DATABASE_URL is missing', () => {
    expect(() => resolveDatabaseTarget({ env: { NODE_ENV: 'production' } })).toThrow(
      /DATABASE_URL is not set/,
    );
  });

  it('fails on the published host when DATABASE_URL is missing', () => {
    expect(() =>
      resolveDatabaseTarget({
        env: { NODE_ENV: 'development', CURSOR_APP_ID: 'app_123' },
      }),
    ).toThrow(DatabaseConfigError);
  });

  it('allows a production build without DATABASE_URL so the host can rebuild', () => {
    expect(
      resolveDatabaseTarget({
        env: {
          NODE_ENV: 'production',
          CURSOR_APP_ID: 'app_123',
          NEXT_PHASE: 'phase-production-build',
        },
      }),
    ).toEqual({ kind: 'pglite' });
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
