import { POST } from '@intentmeans/api/routes/dev-seed-opencloudxr';
import { afterEach, describe, expect, it, vi } from 'vitest';

const post = () =>
  POST(new Request('http://localhost:3000/api/dev/seed-opencloudxr', { method: 'POST' }));

function stubEnv(devUi: string): void {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('CURSOR_APP_ID', '');
  vi.stubEnv('VERCEL', '');
  vi.stubEnv('INTENTMEANS_OPERATOR_SECRET', '');
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'webhook-secret');
  vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
  vi.stubEnv('INTENTMEANS_LOCAL_GITHUB_FAKE', '1');
  vi.stubEnv('INTENTMEANS_DEV_UI', devUi);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/dev/seed-opencloudxr', () => {
  it('is hidden unless the dev gate is open', async () => {
    stubEnv('0');
    expect((await post()).status).toBe(404);
  });

  it('seeds once and returns no token', async () => {
    stubEnv('1');
    const first = await post();
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({
      project_id: 'prj_opencloudxr',
      seeded: true,
      repo_registration: 'active',
    });
    expect(JSON.stringify(body)).not.toContain('token');
    expect(await (await post()).json()).toMatchObject({ seeded: false });
  });
});
