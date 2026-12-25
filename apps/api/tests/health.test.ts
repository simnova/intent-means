import { getHealth } from '@intentmeans/api';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('health', () => {
  it('reports GitHub as not configured when App credentials are absent', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
    vi.stubEnv('DATABASE_URL', '');
    const health = await getHealth();
    expect(health.github.configured).toBe(false);
    expect(health.database.ok).toBe(true);
    expect(health.ok).toBe(true);
  });

  it('fails loudly in production when DATABASE_URL is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('NEXT_PHASE', '');
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'webhook');
    vi.stubEnv('CRON_SECRET', 'cron');
    vi.stubEnv('INTENTMEANS_OPERATOR_SECRET', 'operator');
    const health = await getHealth();
    expect(health.ok).toBe(false);
    expect(health.database.ok).toBe(false);
    expect(health.database.error).toBe('database unavailable');
    expect(JSON.stringify(health)).not.toMatch(/DATABASE_URL/);
  });
});
