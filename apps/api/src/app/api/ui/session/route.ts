import { isProductionRuntime } from '@intentmeans/db';
import {
  clearSessionCookie,
  deleteUiSession,
  readSessionCookie,
  readUiSession,
} from '@intentmeans/engine';
import { isIntentMeansError } from '@intentmeans/kernel';
import { jsonError, jsonOk, requireSameOrigin } from '../../../../lib/admin-api';
import { localDogfoodEnabled } from '../../../../lib/dogfood';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const dogfood = localDogfoodEnabled(process.env, request.headers);
  const oauthConfigured = Boolean(
    process.env.GITHUB_CLIENT_ID?.trim() && process.env.GITHUB_CLIENT_SECRET?.trim(),
  );
  const sessionId = readSessionCookie(request.headers);
  if (!sessionId) {
    return jsonOk({
      authenticated: false,
      dogfood,
      oauth_configured: oauthConfigured,
    });
  }
  try {
    const session = await readUiSession((await getRuntime()).db, sessionId);
    return jsonOk({
      authenticated: true,
      dogfood,
      oauth_configured: oauthConfigured,
      user: { login: session.login, github_user_id: session.githubUserId },
    });
  } catch (error) {
    if (isIntentMeansError(error) && error.code === 'UNAUTHORIZED') {
      return jsonOk({
        authenticated: false,
        dogfood,
        oauth_configured: oauthConfigured,
      });
    }
    console.error(
      'ui session lookup failed',
      error instanceof Error ? error.message : String(error),
    );
    return jsonOk({ error: 'UNAVAILABLE', message: 'session unavailable' }, { status: 503 });
  }
}

export async function DELETE(request: Request): Promise<Response> {
  try {
    requireSameOrigin(request);
    const sessionId = readSessionCookie(request.headers);
    await deleteUiSession((await getRuntime()).db, sessionId);
    return jsonOk(
      { ok: true },
      { headers: { 'set-cookie': clearSessionCookie(isProductionRuntime()) } },
    );
  } catch (error) {
    return jsonError(error);
  }
}
