import { POST as createProjectRoute } from '@intentmeans/api/routes/v1';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('local GitHub fake gate', () => {
  it('does not return a token for built-in fake credentials with PGLite on and no fake flag', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('INTENTMEANS_USE_PGLITE', '1');
    vi.stubEnv('INTENTMEANS_LOCAL_GITHUB_FAKE', '');
    vi.stubEnv('INTENTMEANS_DEV_UI', '');
    vi.stubEnv('INTENTMEANS_OPERATOR_SECRET', '');
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'dev-webhook-secret');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('NEXT_PHASE', '');
    // Without the fake client, the unconfigured client validates the OAuth
    // token against GitHub; stub that lookup so the test is deterministic
    // offline and cannot mint a token for the built-in credentials.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 }),
      ),
    );

    for (const token of ['local-oauth', 'oauth-owner']) {
      const response = await createProjectRoute(
        new Request('http://localhost:3000/v1/create_project', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Demo', github_oauth_token: token }),
        }),
        { params: Promise.resolve({ name: 'create_project' }) },
      );
      expect(response.status).not.toBe(200);
      const body = await response.json();
      expect(body).not.toHaveProperty('token');
      expect(JSON.stringify(body)).not.toContain('"token"');
    }
  });
});
