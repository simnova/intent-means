import pg from 'pg';
import { isPublishedHost } from './production';
import type { QueryResultRow, SqlClient } from './types';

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
    try {
      await client.query('BEGIN');
      const tx = new PgClient(this.pool, client);
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (!this.client) {
      await this.pool.end();
    }
  }
}

function needsSsl(connectionString: string): boolean {
  if (connectionString.includes('sslmode=disable')) {
    return false;
  }
  if (connectionString.includes('sslmode=require') || connectionString.includes('sslmode=verify')) {
    return true;
  }
  const local = /localhost|127\.0\.0\.1/.test(connectionString);
  return isPublishedHost() && !local;
}

export function createPostgresClient(connectionString: string): SqlClient {
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    ssl: needsSsl(connectionString) ? { rejectUnauthorized: false } : undefined,
  });
  return new PgClient(pool);
}
