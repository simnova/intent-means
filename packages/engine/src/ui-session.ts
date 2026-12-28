import type { SqlClient } from '@intentmeans/db';
import { hashToken, IntentMeansError, randomId, randomToken, safeEqual } from '@intentmeans/kernel';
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
  if (!match?.[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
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

function hasControlOrLineSeparator(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

export function safeInternalRedirect(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '/';
  }
  const value = raw.trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) {
    return '/';
  }
  if (value.includes('\\') || hasControlOrLineSeparator(value)) {
    return '/';
  }
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return '/';
  }
  if (
    hasControlOrLineSeparator(decoded) ||
    decoded.startsWith('//') ||
    decoded.startsWith('/\\') ||
    decoded.includes('\\') ||
    /^\/[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)
  ) {
    return '/';
  }
  try {
    const base = 'http://internal.invalid';
    const url = new URL(value, base);
    if (url.origin !== base) {
      return '/';
    }
    return `${url.pathname}${url.search}${url.hash}` || '/';
  } catch {
    return '/';
  }
}

type OauthCookiePayload = {
  state: string;
  redirect: string;
};

export function encodeOauthCookie(state: string, redirect: string): string {
  return Buffer.from(
    JSON.stringify({ state, redirect: safeInternalRedirect(redirect) }),
    'utf8',
  ).toString('base64url');
}

function readOauthCookie(headers: Headers): OauthCookiePayload | null {
  const cookie = headers.get('cookie') ?? '';
  const match = cookie.match(/(?:^|;\s*)im_oauth=([^;]+)/);
  if (!match?.[1]) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(decodeURIComponent(match[1]), 'base64url').toString('utf8'),
    ) as OauthCookiePayload;
    if (typeof parsed.state !== 'string' || typeof parsed.redirect !== 'string') {
      return null;
    }
    return { state: parsed.state, redirect: safeInternalRedirect(parsed.redirect) };
  } catch {
    return null;
  }
}

export function oauthStateMatches(headers: Headers, state: string): OauthCookiePayload | null {
  const stored = readOauthCookie(headers);
  if (!stored || !state || !safeEqual(stored.state, state)) {
    return null;
  }
  return stored;
}

export function oauthCookie(value: string, secure: boolean): string {
  const parts = [
    `im_oauth=${encodeURIComponent(value)}`,
    'Path=/api/auth/github',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=600',
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function clearOauthCookie(secure: boolean): string {
  const parts = ['im_oauth=', 'Path=/api/auth/github', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
