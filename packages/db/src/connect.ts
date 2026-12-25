import { migrate } from './migrate.js';
import { createPgliteClient } from './pglite.js';
import { createPostgresClient } from './postgres.js';
import { resolveDatabaseTarget } from './production.js';
import type { SqlClient } from './types.js';

let singleton: Promise<SqlClient> | undefined;

export async function createDb(options?: {
  databaseUrl?: string;
  usePglite?: boolean;
  pgliteDataDir?: string;
}): Promise<SqlClient> {
  const target = resolveDatabaseTarget(options);
  const db =
    target.kind === 'pglite'
      ? await createPgliteClient(options?.pgliteDataDir ?? process.env.INTENTMEANS_PGLITE_DATA_DIR)
      : createPostgresClient(target.databaseUrl);
  await migrate(db);
  return db;
}

export async function getDb(): Promise<SqlClient> {
  if (!singleton) {
    singleton = createDb().catch((error: unknown) => {
      singleton = undefined;
      throw error;
    });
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

export async function pingDb(db: SqlClient): Promise<void> {
  await db.query('SELECT 1 AS ok');
}
