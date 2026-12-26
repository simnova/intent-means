import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDogfoodEnabled } from '@intentmeans/api';
import {
  GET as devBootstrap,
  POST as devBootstrapPost,
} from '@intentmeans/api/routes/dev-bootstrap';
import { POST as devReset } from '@intentmeans/api/routes/dev-reset';
import { POST as devStaleHead } from '@intentmeans/api/routes/dev-stale-head';
import { GET as uiSession } from '@intentmeans/api/routes/ui-session';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

type EnvOverrides = Record<string, string | undefined>;

function envWith(overrides: EnvOverrides = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    INTENTMEANS_USE_PGLITE: '1',
    INTENTMEANS_DEV_UI: '',
    INTENTMEANS_LOCAL_GITHUB_FAKE: '',
    INTENTMEANS_OPERATOR_SECRET: '',
    CURSOR_APP_ID: '',
    VERCEL: '',
    npm_lifecycle_event: '',
    NEXT_PHASE: '',
    ...overrides,
  } as NodeJS.ProcessEnv;
}

function stubLocalEnv(overrides: EnvOverrides = {}): void {
  const env = envWith(overrides);
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value ?? '');
  }
  vi.stubEnv('DATABASE_URL', '');
}

describe('dev UI gate', () => {
  it('returns 404 for /api/dev/bootstrap with INTENTMEANS_DEV_UI=0 and PGLite on', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('INTENTMEANS_DEV_UI', '0');
    const response = await devBootstrap(new Request('http://localhost:3000/api/dev/bootstrap'));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'NOT_FOUND' });
  });

  it('keeps dogfood off by default for local PGLite and non-production', () => {
    expect(localDogfoodEnabled(envWith())).toBe(false);
    expect(localDogfoodEnabled(envWith({ NODE_ENV: 'development' }))).toBe(false);
    expect(localDogfoodEnabled(envWith({ INTENTMEANS_USE_PGLITE: 'true' }))).toBe(false);
  });

  it('returns 404 and no token from /api/dev/bootstrap by default', async () => {
    stubLocalEnv();
    const response = await devBootstrap(new Request('http://localhost:3000/api/dev/bootstrap'));
    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body).toMatchObject({ error: 'NOT_FOUND' });
    expect(body).not.toHaveProperty('personas');
    expect(JSON.stringify(body)).not.toContain('token');

    const postResponse = await devBootstrapPost(
      new Request('http://localhost:3000/api/dev/bootstrap', { method: 'POST' }),
    );
    expect(postResponse.status).toBe(404);
    expect(JSON.stringify(await postResponse.json())).not.toContain('token');
  });

  it('enables dogfood only with INTENTMEANS_DEV_UI=1 or the correct operator secret', () => {
    expect(localDogfoodEnabled(envWith({ INTENTMEANS_DEV_UI: '1' }))).toBe(true);

    const withSecret = envWith({ INTENTMEANS_OPERATOR_SECRET: 'operator' });
    expect(localDogfoodEnabled(withSecret, new Headers({ 'x-operator-secret': 'operator' }))).toBe(
      true,
    );
    expect(localDogfoodEnabled(withSecret, new Headers({ 'x-operator-secret': 'wrong' }))).toBe(
      false,
    );
    expect(localDogfoodEnabled(withSecret)).toBe(false);
  });

  it('forces dogfood off with INTENTMEANS_DEV_UI=0, even with the correct operator secret', () => {
    const env = envWith({
      INTENTMEANS_DEV_UI: '0',
      INTENTMEANS_OPERATOR_SECRET: 'operator',
    });
    expect(localDogfoodEnabled(env, new Headers({ 'x-operator-secret': 'operator' }))).toBe(false);
    expect(localDogfoodEnabled(env)).toBe(false);
  });

  it('still requires the operator secret on production and published hosts', () => {
    const production = envWith({
      NODE_ENV: 'production',
      INTENTMEANS_DEV_UI: '1',
      INTENTMEANS_OPERATOR_SECRET: 'operator',
    });
    expect(localDogfoodEnabled(production)).toBe(false);
    expect(localDogfoodEnabled(production, new Headers({ 'x-operator-secret': 'operator' }))).toBe(
      true,
    );
    expect(localDogfoodEnabled(production, new Headers({ 'x-operator-secret': 'wrong' }))).toBe(
      false,
    );

    const published = envWith({
      INTENTMEANS_DEV_UI: '1',
      INTENTMEANS_OPERATOR_SECRET: 'operator',
      CURSOR_APP_ID: 'app_published',
    });
    expect(localDogfoodEnabled(published)).toBe(false);
    expect(localDogfoodEnabled(published, new Headers({ 'x-operator-secret': 'operator' }))).toBe(
      true,
    );
    expect(localDogfoodEnabled(published, new Headers({ 'x-operator-secret': 'wrong' }))).toBe(
      false,
    );
  });

  it('applies the same gate to /api/dev/reset, /api/dev/stale-head and the /api/ui/session dogfood flag', async () => {
    stubLocalEnv();
    const resetResponse = await devReset(
      new Request('http://localhost:3000/api/dev/reset', { method: 'POST' }),
    );
    expect(resetResponse.status).toBe(404);
    expect(JSON.stringify(await resetResponse.json())).not.toContain('token');

    const staleHeadResponse = await devStaleHead(
      new Request('http://localhost:3000/api/dev/stale-head', { method: 'POST' }),
    );
    expect(staleHeadResponse.status).toBe(404);
    expect(await staleHeadResponse.json()).toMatchObject({ error: 'NOT_FOUND' });

    const sessionResponse = await uiSession(new Request('http://localhost:3000/api/ui/session'));
    expect(sessionResponse.status).toBe(200);
    expect(await sessionResponse.json()).toMatchObject({ authenticated: false, dogfood: false });

    vi.stubEnv('INTENTMEANS_DEV_UI', '1');
    const enabledSession = await uiSession(new Request('http://localhost:3000/api/ui/session'));
    expect(enabledSession.status).toBe(200);
    expect(await enabledSession.json()).toMatchObject({
      authenticated: false,
      dogfood: true,
    });
  });

  it('binds the dev and start scripts and the Vite servers to 127.0.0.1', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const readScripts = (path: string): Record<string, string> =>
      (JSON.parse(readFileSync(path, 'utf8')) as { scripts?: Record<string, string> }).scripts ??
      {};

    const apiScripts = readScripts(join(here, '../package.json'));
    expect(apiScripts.dev).toContain('--hostname 127.0.0.1');
    expect(apiScripts.start).toContain('--hostname 127.0.0.1');

    const rootScripts = readScripts(join(here, '../../../package.json'));
    expect(rootScripts.start).toContain('--hostname 127.0.0.1');

    const viteConfig = readFileSync(join(here, '../../admin/vite.config.ts'), 'utf8');
    expect(viteConfig).toMatch(/server:\s*\{[^}]*host:\s*['"]127\.0\.0\.1['"]/su);
    expect(viteConfig).toMatch(/preview:\s*\{[^}]*host:\s*['"]127\.0\.0\.1['"]/su);
  });
});
