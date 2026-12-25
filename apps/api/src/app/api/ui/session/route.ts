import { isProductionRuntime } from '@intentmeans/db';
import {
  clearSessionCookie,
  deleteUiSession,
  readSessionCookie,
  readUiSession,
} from '@intentmeans/engine';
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
    return Response.json({
      authenticated: false,
      dogfood,
      oauth_configured: oauthConfigured,
    });
  }
  try {
    const session = await readUiSession((await getRuntime()).db, sessionId);
    return Response.json({
      authenticated: true,
      dogfood,
      oauth_configured: oauthConfigured,
      user: { login: session.login, github_user_id: session.githubUserId },
    });
  } catch {
    return Response.json({
      authenticated: false,
      dogfood,
      oauth_configured: oauthConfigured,
    });
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const sessionId = readSessionCookie(request.headers);
  await deleteUiSession((await getRuntime()).db, sessionId);
  return Response.json(
    { ok: true },
    { headers: { 'set-cookie': clearSessionCookie(isProductionRuntime()) } },
  );
}
