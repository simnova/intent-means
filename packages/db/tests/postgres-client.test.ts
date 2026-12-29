import { getDb, type SqlClient } from '@intentmeans/db';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

interface MockPoolClientInstance {
  query: Mock<(sql: string) => Promise<{ rows: unknown[] }>>;
  release: Mock<(err?: Error | boolean) => void>;
  emit(event: string, error: Error): boolean;
  listenerCount(event: string): number;
}

interface MockPoolInstance {
  client: MockPoolClientInstance;
  connect: Mock<() => Promise<MockPoolClientInstance>>;
  end: Mock<() => Promise<void>>;
  emit(event: string, error: Error): boolean;
}

vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');

  class MockPool extends EventEmitter {
    static instances: MockPoolInstance[] = [];

    client = Object.assign(new EventEmitter(), {
      query: vi.fn(async (_sql: string) => ({ rows: [] as unknown[] })),
      release: vi.fn((_err?: Error | boolean) => undefined),
    });
    connect = vi.fn(async () => this.client);
    end = vi.fn(async () => undefined);
    query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [] as unknown[],
    }));

    constructor(_config?: unknown) {
      super();
      MockPool.instances.push(this as unknown as MockPoolInstance);
    }
  }

  return { default: { Pool: MockPool } };
});

const CONNECTION_STRING = 'postgres://intentmeans:s3cret@db.internal/intentmeans';

function latestPool(): MockPoolInstance {
  const instances = (pg as unknown as { Pool: { instances: MockPoolInstance[] } }).Pool.instances;
  const pool = instances.at(-1);
  if (!pool) {
    throw new Error('Expected a pg Pool to have been constructed');
  }
  return pool;
}

function resetMockPools(): void {
  const instances = (pg as unknown as { Pool: { instances: MockPoolInstance[] } }).Pool.instances;
  instances.length = 0;
}

let opened: SqlClient | undefined;

/** getDb caches per URL, so afterEach closes what each test opened. */
async function openDb(): Promise<SqlClient> {
  vi.stubEnv('DATABASE_URL', CONNECTION_STRING);
  opened = await getDb();
  return opened;
}

/**
 * Build a client against the mocked pg Pool via getDb (which runs the
 * migrations against the mock), then arm the requested COMMIT/ROLLBACK
 * failures and clear the calls made during setup so each test only sees
 * its own transaction.
 */
async function createMockedDb(failures: {
  commitError?: Error;
  rollbackError?: Error;
}): Promise<{ db: SqlClient; pool: MockPoolInstance; client: MockPoolClientInstance }> {
  const db = await openDb();
  const pool = latestPool();
  const client = pool.client;
  client.query.mockImplementation(async (sql: string) => {
    if (sql === 'COMMIT' && failures.commitError) {
      throw failures.commitError;
    }
    if (sql === 'ROLLBACK' && failures.rollbackError) {
      throw failures.rollbackError;
    }
    return { rows: [] };
  });
  client.query.mockClear();
  client.release.mockClear();
  pool.connect.mockClear();
  return { db, pool, client };
}

function statements(client: MockPoolClientInstance): string[] {
  return client.query.mock.calls.map(([sql]) => sql);
}

describe('Postgres client resilience', () => {
  beforeEach(() => {
    resetMockPools();
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('NEXT_PHASE', '');
  });

  afterEach(async () => {
    await opened?.close();
    opened = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('commits and releases the client normally', async () => {
    const { db, client } = await createMockedDb({});

    const result = await db.transaction(async () => 'done');

    expect(result).toBe('done');
    expect(statements(client)).toEqual(['BEGIN', 'COMMIT']);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith();
  });

  it('rolls back and rethrows the original error when fn fails', async () => {
    const { db, client } = await createMockedDb({});
    const original = new Error('fn blew up');

    await expect(
      db.transaction(async () => {
        throw original;
      }),
    ).rejects.toBe(original);

    expect(statements(client)).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith();
  });

  it('keeps the original error and destroys the client when ROLLBACK fails', async () => {
    const rollbackError = new Error('connection terminated');
    const { db, client } = await createMockedDb({ rollbackError });
    const original = new Error('fn blew up');

    await expect(
      db.transaction(async () => {
        throw original;
      }),
    ).rejects.toBe(original);

    expect(statements(client)).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(rollbackError);
  });

  it('surfaces a COMMIT failure and releases normally after a good rollback', async () => {
    const commitError = new Error('commit failed');
    const { db, client } = await createMockedDb({ commitError });

    await expect(db.transaction(async () => 'never returned')).rejects.toBe(commitError);

    expect(statements(client)).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith();
  });

  it('keeps the COMMIT error and destroys the client when its ROLLBACK also fails', async () => {
    const commitError = new Error('commit failed');
    const rollbackError = new Error('connection terminated');
    const { db, client } = await createMockedDb({ commitError, rollbackError });

    await expect(db.transaction(async () => 'never returned')).rejects.toBe(commitError);

    expect(statements(client)).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(rollbackError);
  });

  it('leaves nested transactions on the same client untouched', async () => {
    const { db, pool, client } = await createMockedDb({});

    const result = await db.transaction(async (tx) => tx.transaction(async () => 'nested'));

    expect(result).toBe('nested');
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(statements(client)).toEqual(['BEGIN', 'COMMIT']);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('handles a client error emitted during a transaction', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { db, client } = await createMockedDb({});

    // An 'error' event with no listener makes emit() throw.
    await db.transaction(async () => {
      client.emit('error', new Error('connection dropped'));
    });

    expect(errorSpy).toHaveBeenCalledWith('connection dropped');
    expect(client.listenerCount('error')).toBe(0);
  });

  it('does not throw when the pool emits an idle client error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await openDb();
    const pool = latestPool();
    const idleError = new Error('idle client disconnected');

    expect(() => pool.emit('error', idleError)).not.toThrow();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('idle client disconnected');
    expect(logged).not.toContain(CONNECTION_STRING);
    expect(logged).not.toContain('s3cret');
  });
});
