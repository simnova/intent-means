import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createDb, getDb } from '@intentmeans/db';
import { afterEach, describe, expect, it, vi } from 'vitest';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'intentmeans-shared-db-'));
}

function stubDevMemoryEnv(): void {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
  vi.stubEnv('INTENTMEANS_PGLITE_DATA_DIR', '');
  vi.stubEnv('CURSOR_APP_ID', '');
  vi.stubEnv('NEXT_PHASE', '');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('shared getDb()', () => {
  it('returns the same client for concurrent calls and reopens after close', async () => {
    stubDevMemoryEnv();
    const [first, second] = await Promise.all([getDb(), getDb()]);
    expect(second).toBe(first);
    await first.close();
    // Closing again is idempotent and must not throw.
    await expect(first.close()).resolves.toBeUndefined();
    const reopened = await getDb();
    expect(reopened).not.toBe(first);
    await reopened.close();
  });

  it('throws in production without DATABASE_URL even after an earlier success', async () => {
    stubDevMemoryEnv();
    const client = await getDb();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    await expect(getDb()).rejects.toThrow(/DATABASE_URL is not set/);
    // The earlier successful client is still the shared one afterwards.
    stubDevMemoryEnv();
    expect(await getDb()).toBe(client);
    await client.close();
  });
});

describe('one PGLite instance per directory', () => {
  it('refuses a second open of the same directory, including via a relative path', async () => {
    const dir = await tempDir();
    const first = await createDb({ usePglite: true, pgliteDataDir: dir });
    try {
      const relative = path.relative(process.cwd(), dir);
      await expect(createDb({ usePglite: true, pgliteDataDir: relative })).rejects.toThrow(
        'PGLite data directory is already open in this process; use getDb()',
      );
      await expect(createDb({ usePglite: true, pgliteDataDir: dir })).rejects.toThrow(
        /already open in this process/,
      );
    } finally {
      await first.close();
    }
    const reopened = await createDb({ usePglite: true, pgliteDataDir: dir });
    await reopened.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('releases the guard after a failed open so the directory can be retried', async () => {
    const dir = await tempDir();
    const blocker = path.join(dir, 'blocker');
    await writeFile(blocker, 'not a directory');
    await expect(createDb({ usePglite: true, pgliteDataDir: blocker })).rejects.toThrow();
    await rm(blocker, { force: true });
    const db = await createDb({ usePglite: true, pgliteDataDir: blocker });
    await db.query('SELECT 1 AS ok');
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('releases the guard after a failed migration so the directory can be retried', async () => {
    const dir = await tempDir();
    const seeded = await createDb({ usePglite: true, pgliteDataDir: dir });
    const appliedBefore = await seeded.query<{ id: string }>(
      'SELECT id FROM schema_migrations ORDER BY id',
    );
    await seeded.exec('DROP TABLE schema_migrations');
    await seeded.exec('CREATE TABLE schema_migrations (nope TEXT)');
    await seeded.close();

    await expect(createDb({ usePglite: true, pgliteDataDir: dir })).rejects.toThrow(/nope|id/);
    // A retry must get past the directory guard and fail on migration again,
    // not with "already open".
    await expect(createDb({ usePglite: true, pgliteDataDir: dir })).rejects.not.toThrow(
      /already open in this process/,
    );

    const repair = new PGlite(dir);
    await repair.waitReady;
    await repair.exec('DROP TABLE schema_migrations');
    await repair.exec(
      'CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    for (const row of appliedBefore) {
      await repair.query('INSERT INTO schema_migrations (id) VALUES ($1)', [row.id]);
    }
    await repair.close();

    const repaired = await createDb({ usePglite: true, pgliteDataDir: dir });
    const rows = await repaired.query<{ id: string }>('SELECT id FROM schema_migrations');
    expect(rows.length).toBeGreaterThan(0);
    await repaired.close();
    await rm(dir, { recursive: true, force: true });
  });
});

type ChildResult = {
  pid: number;
  stdout: string;
  stderr: string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

function startDbChild(dir: string, script: string): ChildResult {
  const child: ChildProcess = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: WORKSPACE_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: '',
      INTENTMEANS_USE_PGLITE: '1',
      INTENTMEANS_PGLITE_DATA_DIR: dir,
      CURSOR_APP_ID: '',
      NEXT_PHASE: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal: signal as NodeJS.Signals | null }));
  });
  if (child.pid === undefined) {
    throw new Error(`failed to spawn database child: ${stderr}`);
  }
  const pid = child.pid;
  return {
    pid,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    exited,
  };
}

async function waitForOutput(result: ChildResult, marker: string): Promise<void> {
  const deadline = Date.now() + 25_000;
  while (!result.stdout.includes(marker)) {
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${marker}; stdout=${result.stdout} stderr=${result.stderr}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const CHILD_SETUP = `
import { createDb, getDb } from '@intentmeans/db';
const db = await getDb();
const again = await getDb();
console.log('SAME:' + (again === db));
await db.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, payload TEXT)');
await db.query("INSERT INTO probe VALUES (1, $1) ON CONFLICT (id) DO NOTHING", ['x'.repeat(1500)]);
let refused = false;
try {
  const other = await createDb({ usePglite: true });
  await other.close();
} catch (error) {
  refused = /already open in this process/.test(error instanceof Error ? error.message : String(error));
}
console.log('REFUSED:' + refused);
for (let id = 2; id <= 60; id += 1) {
  await db.query('INSERT INTO probe VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [
    id,
    ('y'.repeat(1500) + id),
  ]);
}
console.log('READY');
await new Promise(() => {});
`;

describe('shared database across processes', () => {
  it('survives SIGKILL with every row present after reopen', async () => {
    const dir = await tempDir();
    const child = startDbChild(dir, CHILD_SETUP);
    try {
      await waitForOutput(child, 'READY');
      expect(child.stdout).toContain('SAME:true');
      expect(child.stdout).toContain('REFUSED:true');
      process.kill(child.pid, 'SIGKILL');
      const exit = await child.exited;
      expect(exit.signal).toBe('SIGKILL');
    } finally {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // Child already exited.
      }
      const reopened = await createDb({ usePglite: true, pgliteDataDir: dir });
      try {
        const rows = await reopened.query<{ id: number; n: number }>(
          'SELECT id, length(payload) AS n FROM probe ORDER BY id',
        );
        expect(rows.map((row) => Number(row.id))).toEqual(
          Array.from({ length: 60 }, (_, index) => index + 1),
        );
        expect(Number(rows[0]?.n)).toBe(1500);
      } finally {
        await reopened.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  it('closes cleanly and exits 143 on SIGTERM with no other listener', async () => {
    const dir = await tempDir();
    const child = startDbChild(dir, CHILD_SETUP);
    try {
      await waitForOutput(child, 'READY');
      process.kill(child.pid, 'SIGTERM');
      const exit = await child.exited;
      expect(exit.code).toBe(143);
      expect(exit.signal).toBeNull();
    } finally {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // Child already exited.
      }
      const reopened = await createDb({ usePglite: true, pgliteDataDir: dir });
      try {
        const rows = await reopened.query<{ n: number }>('SELECT count(*)::int AS n FROM probe');
        expect(Number(rows[0]?.n)).toBe(60);
      } finally {
        await reopened.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
