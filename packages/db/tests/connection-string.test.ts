import { createDb } from '@intentmeans/db';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubDatabaseUrl(url: string): void {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('CURSOR_APP_ID', '');
  vi.stubEnv('DATABASE_URL', url);
  vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
  vi.stubEnv('NEXT_PHASE', '');
}

describe('Postgres connection string NUL rejection (CVE-2026-142201)', () => {
  it('rejects a raw NUL byte in the database name', async () => {
    // A raw NUL cannot arrive via an environment variable (C strings), so
    // pass it through the databaseUrl option like a programmatic caller.
    stubDatabaseUrl('');
    await expect(
      createDb({ databaseUrl: 'postgres://localhost/db\u0000search_path=evil' }),
    ).rejects.toThrow(/NUL/);
  });

  it('rejects percent-encoded NUL in application_name', async () => {
    stubDatabaseUrl('postgres://localhost/intentmeans?application_name=api%00search_path%3Devil');
    await expect(createDb()).rejects.toThrow(/NUL/);
  });

  it('rejects percent-encoded NUL in options', async () => {
    stubDatabaseUrl('postgres://localhost/intentmeans?options=-c%20search_path%3Devil%00');
    await expect(createDb()).rejects.toThrow(/NUL/);
  });

  it('accepts an ordinary connection string (fails later, not on NUL)', async () => {
    stubDatabaseUrl('postgres://localhost/intentmeans?sslmode=require&application_name=api');
    await expect(createDb()).rejects.not.toThrow(/NUL/);
  });
});
