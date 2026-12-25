import { isProductionRuntime } from '@intentmeans/db';
import { createUiSession, sessionCookie } from '@intentmeans/engine';
import { getRuntime } from '../../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const clientId = process.env.GITHUB_CLIENT_ID?.trim();
  const clientSecret = process.env.GITHUB_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return Response.json(
      { error: 'UNAVAILABLE', message: 'GitHub OAuth is not configured' },
      { status: 503 },
    );
  }
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state') ?? '';
  if (!code) {
    return Response.json({ error: 'VALIDATION_ERROR', message: 'Missing code' }, { status: 422 });
  }
  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
  });
  const tokenBody = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenBody.access_token) {
    return Response.json(
      { error: 'UNAUTHORIZED', message: 'OAuth exchange failed' },
      { status: 401 },
    );
  }
  const runtime = await getRuntime();
  const user = await runtime.github.getAuthenticatedUser(tokenBody.access_token);
  const session = await createUiSession(runtime.db, {
    githubUserId: user.id,
    login: user.login,
    oauthToken: tokenBody.access_token,
  });
  const redirect = state.includes(':') ? state.slice(state.indexOf(':') + 1) || '/' : '/';
  return new Response(null, {
    status: 302,
    headers: {
      location: redirect.startsWith('/') ? redirect : '/',
      'set-cookie': sessionCookie(session.sessionId, session.expiresAt, isProductionRuntime()),
    },
  });
}
