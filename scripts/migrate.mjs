#!/usr/bin/env node
/**
 * Apply IntentMeans SQL migrations to DATABASE_URL during production builds.
 * Skips when DATABASE_URL is unset so local and preview builds still pass.
 * Uses DATABASE_URL_UNPOOLED when present because advisory locks need a session.
 */
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'packages/db/package.json'));
const pg = require('pg');

const url = process.env.DATABASE_URL_UNPOOLED?.trim() || process.env.DATABASE_URL?.trim() || '';
if (url === '') {
  console.log('migrate: DATABASE_URL unset — skipping');
  process.exit(0);
}
// Reject NUL bytes before pg-protocol serializes startup parameters
// (CVE-2026-142201); `%00` is decoded to a NUL byte by pg-connection-string.
if (url.includes('\0') || /%00/i.test(url)) {
  console.error('migrate: DATABASE_URL must not contain NUL bytes (CVE-2026-142201)');
  process.exit(1);
}

const migrationsDir = join(root, 'packages/db/migrations');
const files = (await readdir(migrationsDir))
  .filter((file) => file.endsWith('.sql'))
  .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
const local = /localhost|127\.0\.0\.1/.test(url);
const client = new pg.Client({
  connectionString: url,
  ssl:
    url.includes('sslmode=disable') || local
      ? undefined
      : url.includes('sslmode=require') ||
          url.includes('sslmode=verify-ca') ||
          url.includes('sslmode=verify-full') ||
          process.env.CURSOR_APP_ID
        ? { rejectUnauthorized: true }
        : undefined,
});
await client.connect();
try {
  await client.query("set lock_timeout = '60s'");
  await client.query('select pg_advisory_lock(7272741)');
  await client.query(`
    create table if not exists schema_migrations (
      id text primary key,
      applied_at timestamptz not null default now()
    )
  `);
  const done = new Set(
    (await client.query('select id from schema_migrations')).rows.map((row) => row.id),
  );
  for (const file of files) {
    if (done.has(file)) {
      continue;
    }
    await client.query('begin');
    try {
      await client.query(await readFile(join(migrationsDir, file), 'utf8'));
      await client.query(
        'insert into schema_migrations (id) values ($1) on conflict (id) do nothing',
        [file],
      );
      await client.query('commit');
      console.log(`migrate: applied ${file}`);
    } catch (error) {
      await client.query('rollback');
      throw error;
    }
  }
  console.log('migrate: up to date');
} finally {
  await client.end();
}
