import { localDogfoodEnabled, spaAssetResponse, spaFallbackResponse } from '@intentmeans/api';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('SPA hosting', () => {
  it('serves the admin shell without loading health or the database', async () => {
    const response = spaFallbackResponse();
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('IntentMeans');
    expect(html).not.toContain('database');
  });

  it('serves hashed admin assets with a JavaScript content type', async () => {
    const html = await spaFallbackResponse().text();
    const match = html.match(/\/assets\/[^"]+\.js/);
    expect(match?.[0]).toBeTruthy();
    const response = spaAssetResponse(match![0]!);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('content-type')).toMatch(/javascript/);
  });

  it('keeps local dogfood off by default outside production and disables it on the published host', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('INTENTMEANS_DEV_UI', '');
    vi.stubEnv('INTENTMEANS_OPERATOR_SECRET', '');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    // Intentional security behaviour change: local PGLite / non-production
    // alone no longer enables dogfood; INTENTMEANS_DEV_UI=1 or the
    // operator secret is required (see dev-ui-gate.test.ts).
    expect(localDogfoodEnabled()).toBe(false);

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CURSOR_APP_ID', 'app_published');
    vi.stubEnv('INTENTMEANS_OPERATOR_SECRET', 'operator');
    expect(localDogfoodEnabled()).toBe(false);
    expect(localDogfoodEnabled(process.env, new Headers({ 'x-operator-secret': 'operator' }))).toBe(
      true,
    );
    expect(localDogfoodEnabled(process.env, new Headers({ 'x-operator-secret': 'wrong' }))).toBe(
      false,
    );
    expect(
      localDogfoodEnabled(process.env, new Headers({ 'x-operator-secret': 'operator-extra' })),
    ).toBe(false);
  });
});
