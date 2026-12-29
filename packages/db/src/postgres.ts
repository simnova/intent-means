import pg from 'pg';
import { assertNoNulBytesInPostgresConnectionString } from './connection-string.js';
import { isPublishedHost } from './production.js';
import { postgresSslOption } from './ssl.js';
import type { QueryResultRow, SqlClient } from './types.js';

class PgClient implements SqlClient {
  constructor(
    private readonly pool: pg.Pool,
    private readonly client?: pg.PoolClient,
  ) {}

  private executor(): pg.Pool | pg.PoolClient {
    return this.client ?? this.pool;
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const result = await this.executor().query(sql, params);
    return result.rows as T[];
  }

  async exec(sql: string): Promise<void> {
    await this.executor().query(sql);
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    if (this.client) {
      return fn(this);
    }
    const client = await this.pool.connect();
    // pg-pool drops its own 'error' listener while a client is checked out,
    // so a connection dropping mid-transaction would terminate the process.
    const onError = (error: Error): void => {
      console.error(error.message);
    };
    client.on('error', onError);
    let releaseError: Error | boolean | undefined;
    try {
      await client.query('BEGIN');
      const tx = new PgClient(this.pool, client);
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        // The connection is unusable, so pg must destroy this client
        // instead of returning it to the pool. The original error is
        // still the one reported to the caller.
        releaseError = rollbackError instanceof Error ? rollbackError : true;
      }
      throw error;
    } finally {
      client.removeListener('error', onError);
      if (releaseError === undefined) {
        client.release();
      } else {
        client.release(releaseError);
      }
    }
  }

  async close(): Promise<void> {
    if (!this.client) {
      await this.pool.end();
    }
  }
}

export function createPostgresClient(connectionString: string): SqlClient {
  assertNoNulBytesInPostgresConnectionString(connectionString);
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    ssl: postgresSslOption(connectionString, isPublishedHost()),
  });
  // pg emits 'error' on the pool when an idle client loses its
  // connection; without a listener that event terminates the process.
  // Log the message only — never the connection string.
  pool.on('error', (error) => {
    console.error(error.message);
  });
  return new PgClient(pool);
}
