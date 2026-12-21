import { migrate } from './migrate';
import { createPgliteClient } from './pglite';
import { createPostgresClient } from './postgres';
import type { SqlClient } from './types';

let singleton: Promise<SqlClient> | undefined;

export async function createDb(options?: {
  databaseUrl?: string;
  usePglite?: boolean;
  pgliteDataDir?: string;
}): Promise<SqlClient> {
  const usePglite =
    options?.usePglite ??
    (process.env.INTENTMEANS_USE_PGLITE === '1' ||
      process.env.INTENTMEANS_USE_PGLITE === 'true' ||
      !process.env.DATABASE_URL);
  const db = usePglite
    ? await createPgliteClient(options?.pgliteDataDir ?? process.env.INTENTMEANS_PGLITE_DATA_DIR)
    : createPostgresClient(options?.databaseUrl ?? process.env.DATABASE_URL ?? '');
  await migrate(db);
  return db;
}

export async function getDb(): Promise<SqlClient> {
  if (!singleton) {
    singleton = createDb();
  }
  return singleton;
}

export async function resetDbForTests(): Promise<void> {
  if (singleton) {
    const db = await singleton;
    await db.close();
    singleton = undefined;
  }
}
