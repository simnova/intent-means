import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { getDb, type SqlClient } from '@intentmeans/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Statement {
  /** 'pool' for pool.query, otherwise a distinct name per pool.connect(). */
  session: string;
  sql: string;
  params: unknown[];
}

interface Harness {
  database: PGlite;
  statements: Statement[];
  sessions: number;
  /** Runs before each statement; may throw or change the database. */
  before: (statement: Statement) => Promise<void>;
}

const harness = vi.hoisted(() => ({ current: undefined as unknown }));

function current(): Harness {
  return harness.current as Harness;
}

/**
 * Replace pg.Pool with a recorder in front of a real PGLite database, so
 * getDb() runs the production Postgres client and real migration SQL while
 * every statement is attributed to the connection it was sent on. PGLite has a
 * single session, so real lock contention is simulated through `before`.
 */
vi.mock('pg', () => {
  async function run(session: string, sql: string, params: unknown[] = []) {
    const { before, database, statements } = harness.current as Harness;
    const statement = { session, sql, params };
    statements.push(statement);
    await before(statement);
    if (params.length > 0) {
      return database.query(sql, params);
    }
    const results = await database.exec(sql);
    return { rows: results.at(-1)?.rows ?? [] };
  }

  class Pool {
    query = (sql: string, params?: unknown[]) => run('pool', sql, params);
    connect = async () => {
      const state = harness.current as Harness;
      state.sessions += 1;
      const session = `client-${state.sessions}`;
      return {
        query: (sql: string, params?: unknown[]) => run(session, sql, params),
        release: () => undefined,
        on: () => undefined,
        removeListener: () => undefined,
      };
    };
    on = () => this;
    end = async () => undefined;
  }

  return { default: { Pool } };
});

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations',
);
const MIGRATION_IDS = readdirSync(MIGRATIONS_DIR)
  .filter((file) => file.endsWith('.sql'))
  .sort();
const LOCK_SQL = 'SELECT pg_advisory_xact_lock($1)';
const RECHECK_SQL = 'SELECT id FROM schema_migrations WHERE id = $1';
const INSERT_SQL = 'INSERT INTO schema_migrations (id) VALUES ($1)';

function migrationSql(id: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, id), 'utf8');
}

/** The bundled SQL may differ from the .sql files in comments and whitespace. */
function normalize(sql: string): string {
  return sql.replace(/--.*$/gm, '').replace(/\s+/g, ' ').trim();
}

let opened: SqlClient | undefined;

/** getDb caches per URL, so a reopen has to close the earlier client. */
async function closeDb(): Promise<void> {
  await opened?.close();
  opened = undefined;
}

async function openDb(): Promise<void> {
  await closeDb();
  vi.stubEnv('DATABASE_URL', 'postgres://intentmeans@db.internal/intentmeans');
  opened = await getDb();
}

function insertedIds(): unknown[] {
  return current()
    .statements.filter(({ sql }) => sql === INSERT_SQL)
    .map(({ params }) => params[0]);
}

async function recordedIds(): Promise<string[]> {
  const result = await current().database.query<{ id: string }>(
    'SELECT id FROM schema_migrations ORDER BY id',
  );
  return result.rows.map((row) => row.id);
}

/** All statements sent on the connection that re-checked `id`. */
function sessionFor(id: string): Statement[] {
  const { statements } = current();
  const recheck = statements.find(({ sql, params }) => sql === RECHECK_SQL && params[0] === id);
  return statements.filter(({ session }) => session === recheck?.session);
}

describe('runtime migration locking', () => {
  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('NEXT_PHASE', '');
    const database = new PGlite();
    await database.waitReady;
    const state: Harness = {
      database,
      statements: [],
      sessions: 0,
      before: async () => undefined,
    };
    harness.current = state;
  });

  afterEach(async () => {
    await closeDb();
    vi.unstubAllEnvs();
    await current().database.close();
  });

  it('runs lock, re-check, SQL and insert on one transaction client per migration', async () => {
    await openDb();

    for (const id of MIGRATION_IDS) {
      const session = sessionFor(id);
      expect(session.map(({ sql }) => normalize(sql))).toEqual([
        'BEGIN',
        "SET LOCAL lock_timeout = '60s'",
        LOCK_SQL,
        RECHECK_SQL,
        normalize(migrationSql(id)),
        INSERT_SQL,
        'COMMIT',
      ]);
      expect(session[2]?.params).toEqual([7272741]);
      expect(session[5]?.params).toEqual([id]);
      expect(session[0]?.session).not.toBe('pool');
    }
    expect(insertedIds()).toEqual(MIGRATION_IDS);
    expect(await recordedIds()).toEqual(MIGRATION_IDS);
  });

  it('creates schema_migrations under the lock and never uses a session-level lock', async () => {
    await openDb();

    const { statements } = current();
    const create = statements.findIndex(({ sql }) =>
      sql.trimStart().startsWith('CREATE TABLE IF NOT EXISTS schema_migrations'),
    );
    expect(statements[create - 1]?.sql).toBe(LOCK_SQL);
    expect(statements[create]?.session).toBe(statements[create - 1]?.session);
    expect(statements[create]?.session).not.toBe('pool');
    expect(statements.filter(({ sql }) => /pg_(try_)?advisory_(lock|unlock)/.test(sql))).toEqual(
      [],
    );
  });

  it('skips a migration another instance recorded while this one waited', async () => {
    const contested = MIGRATION_IDS[1]!;
    const { database, statements } = current();
    let locksTaken = 0;
    current().before = async ({ sql }) => {
      if (sql !== LOCK_SQL) {
        return;
      }
      locksTaken += 1;
      // Lock 1 creates the table, lock 2 is the first migration, lock 3 the second.
      if (locksTaken === 3) {
        await database.exec(migrationSql(contested));
        await database.query(INSERT_SQL, [contested]);
      }
    };

    await openDb();

    expect(sessionFor(contested).map(({ sql }) => sql)).toEqual([
      'BEGIN',
      "SET LOCAL lock_timeout = '60s'",
      LOCK_SQL,
      RECHECK_SQL,
      'COMMIT',
    ]);
    const contestedSql = normalize(migrationSql(contested));
    expect(statements.some(({ sql }) => normalize(sql) === contestedSql)).toBe(false);
    expect(insertedIds()).toEqual(MIGRATION_IDS.filter((id) => id !== contested));
    expect(await recordedIds()).toEqual(MIGRATION_IDS);
  });

  it('rolls back a failed migration, surfaces its error, and succeeds on retry', async () => {
    const failing = MIGRATION_IDS[2]!;
    const original = new Error('migration blew up');
    current().before = async ({ sql, params }) => {
      // Fail after the migration SQL ran, so the rollback has work to undo.
      if (sql === INSERT_SQL && params[0] === failing) {
        throw original;
      }
    };

    await expect(openDb()).rejects.toBe(original);

    expect(sessionFor(failing).at(-1)?.sql).toBe('ROLLBACK');
    expect(await recordedIds()).toEqual(MIGRATION_IDS.slice(0, 2));
    const table = await current().database.query<{ present: boolean }>(
      `SELECT to_regclass('runtime_status') IS NOT NULL AS present`,
    );
    expect(table.rows[0]?.present).toBe(false);

    current().before = async () => undefined;
    current().statements.length = 0;
    await openDb();

    expect(insertedIds()).toEqual(MIGRATION_IDS.slice(2));
    expect(await recordedIds()).toEqual(MIGRATION_IDS);
  });

  it('surfaces a lock timeout without applying anything', async () => {
    const timeout = Object.assign(new Error('canceling statement due to lock timeout'), {
      code: '55P03',
    });
    current().before = async ({ sql }) => {
      if (sql === LOCK_SQL) {
        throw timeout;
      }
    };

    await expect(openDb()).rejects.toBe(timeout);

    expect(current().statements.at(-1)?.sql).toBe('ROLLBACK');
    expect(insertedIds()).toEqual([]);
  });

  it('takes no lock when every migration is already recorded', async () => {
    await openDb();
    current().statements.length = 0;

    await openDb();

    expect(current().statements.map(({ session }) => session)).toEqual(['pool', 'pool']);
    expect(current().statements.some(({ sql }) => sql.includes('advisory'))).toBe(false);
  });
});
