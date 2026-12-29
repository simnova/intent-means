import { getDb, type SqlClient } from '@intentmeans/db';

/** Opens a migrated in-memory database. Close it before opening the next one. */
export async function openTestDb(): Promise<SqlClient> {
  const before = {
    INTENTMEANS_USE_PGLITE: process.env.INTENTMEANS_USE_PGLITE,
    INTENTMEANS_PGLITE_DATA_DIR: process.env.INTENTMEANS_PGLITE_DATA_DIR,
  };
  process.env.INTENTMEANS_USE_PGLITE = '1';
  delete process.env.INTENTMEANS_PGLITE_DATA_DIR;
  try {
    return await getDb();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
