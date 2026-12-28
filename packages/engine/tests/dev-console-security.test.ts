import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  type Runtime,
  resetDevConsole,
  safeInternalRedirect,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const distDir = join(dirname(fileURLToPath(import.meta.url)), '../dist');
const shippedEngine = readdirSync(distDir)
  .filter((file) => file.endsWith('.js'))
  .map((file) => readFileSync(join(distDir, file), 'utf8'))
  .join('\n');

describe('dev console secrets and reset scope', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('does not ship fixed demo bearer tokens', () => {
    expect(shippedEngine).not.toMatch(/im_demo_/);
  });

  it('mints unique tokens that authenticate after seed and rotation', async () => {
    const first = await seedDevConsole(runtime);
    expect(first.owner).toMatch(/^im_[0-9a-f]{64}$/);
    expect(first.owner).not.toBe(first.closer);
    const listed = await handleHttpTool(
      runtime,
      'list_evidence',
      {},
      new Headers({ authorization: `Bearer ${first.owner}` }),
    );
    expect(listed.status).toBe(200);

    const second = await seedDevConsole(runtime);
    expect(second.owner).not.toBe(first.owner);
    const stale = await handleHttpTool(
      runtime,
      'list_evidence',
      {},
      new Headers({ authorization: `Bearer ${first.owner}` }),
    );
    expect(stale.status).toBe(401);
    const fresh = await handleHttpTool(
      runtime,
      'list_evidence',
      {},
      new Headers({ authorization: `Bearer ${second.owner}` }),
    );
    expect(fresh.status).toBe(200);
  });

  it('resets only the demo project', async () => {
    await seedDevConsole(runtime);
    await runtime.db.query(
      `INSERT INTO projects (id, name, intent_version, profile) VALUES ('prj_live', 'Live', 0, '{}'::jsonb)`,
    );
    await resetDevConsole(runtime);
    const live = await runtime.db.query(`SELECT id FROM projects WHERE id = 'prj_live'`);
    const demo = await runtime.db.query(`SELECT id FROM projects WHERE id = 'prj_openclinxr'`);
    expect(live).toHaveLength(1);
    expect(demo).toHaveLength(1);
  });
});

describe('internal redirects', () => {
  it('allows same-origin paths and rejects protocol-relative targets', () => {
    expect(safeInternalRedirect('/map')).toBe('/map');
    expect(safeInternalRedirect('//evil.example')).toBe('/');
    expect(safeInternalRedirect('/\\evil.example')).toBe('/');
    expect(safeInternalRedirect('https://evil.example')).toBe('/');
    expect(safeInternalRedirect('/%2f%2fevil.example')).toBe('/');
  });

  it('rejects control characters that can bypass browser URL normalization', () => {
    expect(safeInternalRedirect('/\t/evil.example')).toBe('/');
    expect(safeInternalRedirect('/%09/evil.example')).toBe('/');
    expect(safeInternalRedirect('/\n/evil.example')).toBe('/');
    expect(safeInternalRedirect('/%0a/evil.example')).toBe('/');
    expect(safeInternalRedirect('/\r/evil.example')).toBe('/');
    expect(safeInternalRedirect('/%0d/evil.example')).toBe('/');
    expect(safeInternalRedirect('/%00/admin')).toBe('/');
    expect(safeInternalRedirect('/%7f/admin')).toBe('/');
    expect(safeInternalRedirect('/\u2028/evil.example')).toBe('/');
    expect(safeInternalRedirect('/\u2029/evil.example')).toBe('/');
    expect(safeInternalRedirect('/%E2%80%A8/evil.example')).toBe('/');
    expect(safeInternalRedirect('/%E2%80%A9/evil.example')).toBe('/');
    // encoded backslash/control mixed cases still rejected
    expect(safeInternalRedirect('/%5c%09/evil.example')).toBe('/');
    // valid path with query/hash preserved
    expect(safeInternalRedirect('/admin?x=1#y')).toBe('/admin?x=1#y');
  });
});
