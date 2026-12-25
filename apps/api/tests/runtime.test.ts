import { getRuntime, githubConfigured } from '@intentmeans/api';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('githubConfigured', () => {
  it('is false without App credentials', () => {
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
    expect(githubConfigured()).toBe(false);
  });

  it('is true with App credentials', () => {
    vi.stubEnv('GITHUB_APP_ID', 'app-id');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', 'private-key');
    expect(githubConfigured()).toBe(true);
  });
});

describe('getRuntime', () => {
  it('throws in production when the webhook secret is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', '');
    await expect(getRuntime()).rejects.toThrow(/GITHUB_WEBHOOK_SECRET is required/);
  });

  it('creates a runtime in local dev with PGLite', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'dev-webhook-secret');
    const runtime = await getRuntime();
    expect(runtime).toBeTruthy();
  });
});
