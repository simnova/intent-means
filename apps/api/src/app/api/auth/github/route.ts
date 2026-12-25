import { isProductionRuntime } from '@intentmeans/db';
import {
  encodeOauthCookie,
  newOauthState,
  oauthCookie,
  safeInternalRedirect,
} from '@intentmeans/engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const clientId = process.env.GITHUB_CLIENT_ID?.trim();
  if (!clientId) {
    return Response.json(
      { error: 'UNAVAILABLE', message: 'GitHub OAuth is not configured' },
      { status: 503 },
    );
  }
  const url = new URL(request.url);
  const redirect = safeInternalRedirect(url.searchParams.get('redirect'));
  const state = newOauthState();
  const callback = `${url.origin}/api/auth/github/callback`;
  const authorize = new URL('https://github.com/login/oauth/authorize');
  authorize.searchParams.set('client_id', clientId);
  authorize.searchParams.set('redirect_uri', callback);
  authorize.searchParams.set('scope', 'read:org repo');
  authorize.searchParams.set('state', state);
  return new Response(null, {
    status: 302,
    headers: {
      location: authorize.toString(),
      'set-cookie': oauthCookie(encodeOauthCookie(state, redirect), isProductionRuntime()),
    },
  });
}
