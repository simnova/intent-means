import { PGlite } from '@electric-sql/pglite';
import type { QueryResultRow, SqlClient } from './types.js';

class PgliteClient implements SqlClient {
  constructor(private readonly db: PGlite) {}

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
    await this.db.close();
  }
}

export async function createPgliteClient(dataDir?: string): Promise<SqlClient> {
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  await db.waitReady;
  return new PgliteClient(db);
}
