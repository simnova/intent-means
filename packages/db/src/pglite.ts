import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { QueryResultRow, SqlClient } from './types.js';

const OPEN_DIRS_SYMBOL = Symbol.for('intentmeans.pglite.open');

type GlobalWithOpenDirs = Record<symbol, Set<string> | undefined>;

function openDataDirs(): Set<string> {
  const globals = globalThis as unknown as GlobalWithOpenDirs;
  let dirs = globals[OPEN_DIRS_SYMBOL];
  if (!dirs) {
    dirs = new Set<string>();
    globals[OPEN_DIRS_SYMBOL] = dirs;
  }
  return dirs;
}

class PgliteClient implements SqlClient {
  private closePromise: Promise<void> | undefined;

  constructor(
    private readonly db: PGlite,
    private readonly onClose?: (resolvedDir: string) => void,
    private readonly resolvedDir?: string,
  ) {}

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const result = await this.db.query<T>(sql, params);
    return result.rows;
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const client: SqlClient = {
        query: async <R extends QueryResultRow = QueryResultRow>(
          sql: string,
          params: unknown[] = [],
        ) => {
          const result = await tx.query<R>(sql, params);
          return result.rows;
        },
        exec: async (sql: string) => {
          await tx.exec(sql);
        },
        transaction: async <R>(inner: (nested: SqlClient) => Promise<R>) => inner(client),
        close: async () => undefined,
      };
      return fn(client);
    });
  }

  async close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = (async () => {
        try {
          await this.db.close();
        } finally {
          if (this.resolvedDir !== undefined) {
            this.onClose?.(this.resolvedDir);
          }
        }
      })();
    }
    return this.closePromise;
  }
}

export async function createPgliteClient(dataDir?: string): Promise<SqlClient> {
  if (!dataDir) {
    const db = new PGlite();
    await db.waitReady;
    return new PgliteClient(db);
  }
  const resolvedDir = path.resolve(dataDir);
  const openDirs = openDataDirs();
  if (openDirs.has(resolvedDir)) {
    throw new Error('PGLite data directory is already open in this process; use getDb()');
  }
  openDirs.add(resolvedDir);
  const db = new PGlite(dataDir);
  try {
    await db.waitReady;
  } catch (error) {
    openDirs.delete(resolvedDir);
    try {
      await db.close();
    } catch {
      // The failed instance may not be closable; releasing the guard above
      // is what lets a later caller retry this directory.
    }
    throw error;
  }
  return new PgliteClient(
    db,
    (dir) => {
      openDirs.delete(dir);
    },
    resolvedDir,
  );
}
