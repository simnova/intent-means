import { GET as startGithubOauth } from '@intentmeans/api/routes/auth-github';
import { GET as finishGithubOauth } from '@intentmeans/api/routes/auth-github-callback';
import { encodeOauthCookie } from '@intentmeans/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GitHub OAuth routes', () => {
  it('stores state in a cookie and ignores protocol-relative redirects', async () => {
    vi.stubEnv('GITHUB_CLIENT_ID', 'client-id');
    const response = await startGithubOauth(
      new Request('http://localhost:3000/api/auth/github?redirect=//evil.example'),
    );
    expect(response.status).toBe(302);
    const location = response.headers.get('location') ?? '';
    expect(location).toContain('https://github.com/login/oauth/authorize');
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('im_oauth=');
    expect(cookie).toContain('HttpOnly');
    const state = new URL(location).searchParams.get('state') ?? '';
    expect(state.startsWith('oauth_')).toBe(true);
    expect(state.includes('://')).toBe(false);
  });

  it('rejects a callback whose state is not bound to the browser cookie', async () => {
    vi.stubEnv('GITHUB_CLIENT_ID', 'client-id');
    vi.stubEnv('GITHUB_CLIENT_SECRET', 'client-secret');
    const response = await finishGithubOauth(
      new Request('http://localhost:3000/api/auth/github/callback?code=abc&state=oauth_forged', {
        headers: { cookie: `im_oauth=${encodeURIComponent(encodeOauthCookie('oauth_real', '/'))}` },
      }),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'UNAUTHORIZED' });
  });
});
