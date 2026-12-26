import { GET as devBootstrap } from '@intentmeans/api/routes/dev-bootstrap';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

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
});
