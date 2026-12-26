import path from 'node:path';
import { migrate } from './migrate.js';
import { createPgliteClient } from './pglite.js';
import { createPostgresClient } from './postgres.js';
import { resolveDatabaseTarget } from './production.js';
import type { SqlClient } from './types.js';

const SHARED_SYMBOL = Symbol.for('intentmeans.db.shared');
const SHUTDOWN_INSTALLED_SYMBOL = Symbol.for('intentmeans.db.shutdownInstalled');

type GlobalDbState = Record<symbol, unknown>;

function sharedClients(): Map<string, Promise<SqlClient>> {
  const globals = globalThis as unknown as GlobalDbState;
  let clients = globals[SHARED_SYMBOL] as Map<string, Promise<SqlClient>> | undefined;
  if (!clients) {
    clients = new Map<string, Promise<SqlClient>>();
    globals[SHARED_SYMBOL] = clients;
  }
  return clients;
}

async function closeSharedOnDiskClients(): Promise<void> {
  const entries = [...sharedClients().entries()].filter(
    ([key]) => key.startsWith('pglite:') && key !== 'pglite:memory',
  );
  for (const [, promise] of entries) {
    try {
      const client = await promise;
      await client.close();
    } catch (error) {
      console.error(
        'intentmeans: failed to close shared PGLite client during shutdown',
        error instanceof Error ? error.message : error,
      );
    }
  }
}

function installShutdownHandlers(): void {
  const globals = globalThis as unknown as GlobalDbState;
  if (globals[SHUTDOWN_INSTALLED_SYMBOL]) {
    return;
  }
  globals[SHUTDOWN_INSTALLED_SYMBOL] = true;

  const onSigterm = (): void => {
    void (async () => {
      await closeSharedOnDiskClients();
      if (process.listeners('SIGTERM').length <= 1) {
        process.exit(143);
      }
    })();
  };
  const onSigint = (): void => {
    void (async () => {
      await closeSharedOnDiskClients();
      if (process.listeners('SIGINT').length <= 1) {
        process.exit(130);
      }
    })();
  };
  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);
}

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
  try {
    await migrate(db);
  } catch (error) {
    try {
      await db.close();
    } catch {
      // Preserve the migration failure; closing is best-effort cleanup so
      // the PGLite directory guard is released for a retry.
    }
    throw error;
  }
  return db;
}

function wrapSharedClient(
  raw: SqlClient,
  key: string,
  promiseRef: () => Promise<SqlClient>,
): SqlClient {
  let closePromise: Promise<void> | undefined;
  const wrapped: SqlClient = {
    query: (sql, params) => raw.query(sql, params),
    exec: (sql) => raw.exec(sql),
    transaction: (fn) => raw.transaction(fn),
    close: () => {
      if (!closePromise) {
        const clients = sharedClients();
        const current = clients.get(key);
        // promiseRef() is this client's own shared promise once assigned;
        // the entry is removed first so a later getDb() reopens instead of
        // handing out the closing client.
        let currentPromise: Promise<SqlClient> | undefined;
        try {
          currentPromise = promiseRef();
        } catch {
          currentPromise = undefined;
        }
        if (current !== undefined && (currentPromise === undefined || current === currentPromise)) {
          clients.delete(key);
        }
        closePromise = (async () => {
          await raw.close();
        })();
      }
      return closePromise;
    },
  };
  return wrapped;
}

export async function getDb(): Promise<SqlClient> {
  // Resolve on every call so a production configuration error (for example
  // a missing DATABASE_URL) still throws even after an earlier success has
  // populated the shared map.
  const target = resolveDatabaseTarget();
  const dataDir = process.env.INTENTMEANS_PGLITE_DATA_DIR;
  let key: string;
  let onDiskPglite = false;
  if (target.kind === 'postgres') {
    key = `postgres:${target.databaseUrl}`;
  } else if (dataDir) {
    key = `pglite:${path.resolve(dataDir)}`;
    onDiskPglite = true;
  } else {
    key = 'pglite:memory';
  }

  const clients = sharedClients();
  const existing = clients.get(key);
  if (existing) {
    return existing;
  }

  let promise: Promise<SqlClient> | undefined;
  const created: Promise<SqlClient> = (async () => {
    const raw = await createDb();
    if (onDiskPglite) {
      installShutdownHandlers();
    }
    return wrapSharedClient(raw, key, () => {
      if (!promise) {
        throw new Error('shared client promise is not assigned yet');
      }
      return promise;
    });
  })();
  promise = created;
  clients.set(key, created);
  created.catch(() => {
    if (clients.get(key) === created) {
      clients.delete(key);
    }
  });
  return created;
}

export async function pingDb(db: SqlClient): Promise<void> {
  await db.query('SELECT 1 AS ok');
}
