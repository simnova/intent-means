import { isProductionRuntime } from '@intentmeans/db';
import {
  clearOauthCookie,
  createUiSession,
  oauthStateMatches,
  sessionCookie,
} from '@intentmeans/engine';
import { getRuntime } from '../../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function unavailableResponse(status: 502 | 503, clearOauth: string, logMessage: string): Response {
  console.error(logMessage);
  return Response.json(
    { error: 'UNAVAILABLE', message: 'GitHub sign-in is unavailable' },
    { status, headers: { 'set-cookie': clearOauth } },
  );
}

function accessTokenFrom(body: unknown): string | undefined {
  if (
    body !== null &&
    typeof body === 'object' &&
    'access_token' in body &&
    typeof body.access_token === 'string' &&
    body.access_token.length > 0
  ) {
    return body.access_token;
  }
  return undefined;
}

export async function GET(request: Request): Promise<Response> {
  const secure = isProductionRuntime();
  const clearOauth = clearOauthCookie(secure);
  const clientId = process.env.GITHUB_CLIENT_ID?.trim();
  const clientSecret = process.env.GITHUB_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return Response.json(
      { error: 'UNAVAILABLE', message: 'GitHub OAuth is not configured' },
      { status: 503, headers: { 'set-cookie': clearOauth } },
    );
  }
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state') ?? '';
  const oauth = oauthStateMatches(request.headers, state);
  if (!oauth) {
    return Response.json(
      { error: 'UNAUTHORIZED', message: 'Invalid OAuth state' },
      { status: 401, headers: { 'set-cookie': clearOauth } },
    );
  }
  if (url.searchParams.get('error')) {
    const headers = new Headers({
      location: oauth.redirect,
    });
    headers.append('set-cookie', clearOauth);
    return new Response(null, {
      status: 302,
      headers,
    });
  }
  if (!code) {
    return Response.json(
      { error: 'VALIDATION_ERROR', message: 'Missing code' },
      { status: 422, headers: { 'set-cookie': clearOauth } },
    );
  }
  let accessToken: string | undefined;
  try {
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    });
    const isSuccess =
      typeof tokenResponse.status === 'number'
        ? tokenResponse.status >= 200 && tokenResponse.status < 300
        : tokenResponse.ok;
    if (!isSuccess) {
      return unavailableResponse(
        502,
        clearOauth,
        'github oauth callback: token exchange unavailable',
      );
    }
    accessToken = accessTokenFrom(await tokenResponse.json());
  } catch {
    return unavailableResponse(
      502,
      clearOauth,
      'github oauth callback: token exchange unavailable',
    );
  }
  if (!accessToken) {
    return Response.json(
      { error: 'UNAUTHORIZED', message: 'OAuth exchange failed' },
      { status: 401, headers: { 'set-cookie': clearOauth } },
    );
  }
  let appRuntime: Awaited<ReturnType<typeof getRuntime>>;
  try {
    appRuntime = await getRuntime();
  } catch {
    return unavailableResponse(503, clearOauth, 'github oauth callback: runtime unavailable');
  }
  let user: Awaited<ReturnType<typeof appRuntime.github.getAuthenticatedUser>>;
  try {
    user = await appRuntime.github.getAuthenticatedUser(accessToken);
  } catch {
    return unavailableResponse(502, clearOauth, 'github oauth callback: user lookup unavailable');
  }
  let sessionCookieValue: string;
  try {
    const session = await createUiSession(appRuntime.db, {
      githubUserId: user.id,
      login: user.login,
      oauthToken: accessToken,
    });
    sessionCookieValue = sessionCookie(session.sessionId, session.expiresAt, secure);
  } catch {
    return unavailableResponse(503, clearOauth, 'github oauth callback: session unavailable');
  }
  const headers = new Headers({
    location: oauth.redirect,
  });
  headers.append('set-cookie', sessionCookieValue);
  headers.append('set-cookie', clearOauth);
  return new Response(null, {
    status: 302,
    headers,
  });
}
