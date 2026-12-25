import type { SqlClient } from '@intentmeans/db';
import { hashToken, IntentMeansError, randomId, randomToken } from '@intentmeans/kernel';
import { asIso, asNumber, asString } from './json.js';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

type UiSession = {
  id: string;
  githubUserId: number;
  login: string;
  oauthToken: string;
  expiresAt: string;
};

export async function createUiSession(
  db: SqlClient,
  input: { githubUserId: number; login: string; oauthToken: string },
): Promise<{ sessionId: string; expiresAt: string }> {
  const sessionId = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db.query(
    `INSERT INTO ui_sessions (id, github_user_id, login, oauth_token, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [hashToken(sessionId), input.githubUserId, input.login, input.oauthToken, expiresAt],
  );
  return { sessionId, expiresAt };
}

export async function readUiSession(db: SqlClient, sessionId: string | null): Promise<UiSession> {
  if (!sessionId) {
    throw new IntentMeansError('UNAUTHORIZED', 'Missing UI session');
  }
  const rows = await db.query(`SELECT * FROM ui_sessions WHERE id = $1`, [hashToken(sessionId)]);
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('UNAUTHORIZED', 'Invalid UI session');
  }
  if (new Date(asString(row.expires_at)).getTime() <= Date.now()) {
    throw new IntentMeansError('UNAUTHORIZED', 'Expired UI session');
  }
  return {
    id: asString(row.id),
    githubUserId: asNumber(row.github_user_id),
    login: asString(row.login),
    oauthToken: asString(row.oauth_token),
    expiresAt: asIso(row.expires_at),
  };
}

export async function deleteUiSession(db: SqlClient, sessionId: string | null): Promise<void> {
  if (!sessionId) {
    return;
  }
  await db.query(`DELETE FROM ui_sessions WHERE id = $1`, [hashToken(sessionId)]);
}

export function readSessionCookie(headers: Headers): string | null {
  const cookie = headers.get('cookie') ?? '';
  const match = cookie.match(/(?:^|;\s*)im_session=([^;]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export function sessionCookie(sessionId: string, expiresAt: string, secure: boolean): string {
  const parts = [
    `im_session=${encodeURIComponent(sessionId)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function clearSessionCookie(secure: boolean): string {
  const parts = ['im_session=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function newOauthState(): string {
  return randomId('oauth');
}
