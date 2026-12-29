import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { SqlClient } from '@intentmeans/db';
import { hashToken, IntentMeansError, randomId, randomToken, safeEqual } from '@intentmeans/kernel';
import { asIso, asNumber, asString } from './json.js';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ENC_PREFIX = 'enc:v1:';

function sessionSecret(): string | null {
  // A blank (empty or whitespace-only) value counts as unset, so fall through
  // to the next candidate. A nonblank value is used exactly as configured
  // (never trimmed) so sessions encrypted with e.g. surrounding whitespace
  // still decrypt.
  for (const candidate of [
    process.env.INTENTMEANS_SESSION_SECRET,
    process.env.GITHUB_CLIENT_SECRET,
  ]) {
    if (candidate !== undefined && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return null;
}

function sessionKey(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

function encryptOauthToken(token: string): string {
  const secret = sessionSecret();
  if (!secret) {
    return token;
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sessionKey(secret), iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENC_PREFIX + Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

function decryptOauthToken(value: string): string {
  if (!value.startsWith(ENC_PREFIX)) {
    return value;
  }
  const secret = sessionSecret();
  if (!secret) {
    throw new IntentMeansError('UNAUTHORIZED', 'Invalid UI session');
  }
  try {
    const raw = Buffer.from(value.slice(ENC_PREFIX.length), 'base64');
    if (raw.length < 12 + 16 + 1) {
      throw new Error('ciphertext too short');
    }
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', sessionKey(secret), iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    // Missing/changed secret or tampered ciphertext: treat as invalid session.
    throw new IntentMeansError('UNAUTHORIZED', 'Invalid UI session');
  }
}

type UiSession = {
  id: string;
  githubUserId: number;
  login: string;
  oauthToken: string;
  expiresAt: string;
};

async function purgeExpiredUiSessions(db: SqlClient): Promise<number> {
  const rows = await db.query<{ id: string }>(
    `DELETE FROM ui_sessions WHERE expires_at <= now() RETURNING id`,
  );
  return rows.length;
}

export async function createUiSession(
  db: SqlClient,
  input: { githubUserId: number; login: string; oauthToken: string },
): Promise<{ sessionId: string; expiresAt: string }> {
  await purgeExpiredUiSessions(db);
  const sessionId = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db.query(
    `INSERT INTO ui_sessions (id, github_user_id, login, oauth_token, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      hashToken(sessionId),
      input.githubUserId,
      input.login,
      encryptOauthToken(input.oauthToken),
      expiresAt,
    ],
  );
  return { sessionId, expiresAt };
}

export async function readUiSession(db: SqlClient, sessionId: string | null): Promise<UiSession> {
  if (!sessionId) {
    throw new IntentMeansError('UNAUTHORIZED', 'Missing UI session');
  }
  const hashed = hashToken(sessionId);
  const rows = await db.query(`SELECT * FROM ui_sessions WHERE id = $1`, [hashed]);
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('UNAUTHORIZED', 'Invalid UI session');
  }
  if (new Date(asString(row.expires_at)).getTime() <= Date.now()) {
    await db.query(`DELETE FROM ui_sessions WHERE id = $1`, [hashed]);
    throw new IntentMeansError('UNAUTHORIZED', 'Expired UI session');
  }
  return {
    id: asString(row.id),
    githubUserId: asNumber(row.github_user_id),
    login: asString(row.login),
    oauthToken: decryptOauthToken(asString(row.oauth_token)),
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

function isUnsafeRedirectTarget(value: string): boolean {
  return (
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.startsWith('/\\') ||
    value.includes('\\') ||
    hasControlOrLineSeparator(value) ||
    /^\/[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)
  );
}

export function safeInternalRedirect(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '/';
  }
  const value = raw.trim();
  if (isUnsafeRedirectTarget(value)) {
    return '/';
  }
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return '/';
  }
  if (isUnsafeRedirectTarget(decoded)) {
    return '/';
  }
  try {
    // Placeholder origin only for parsing relative redirects; never fetched.
    const base = 'https://internal.invalid';
    const url = new URL(value, base);
    if (url.origin !== base) {
      return '/';
    }
    const result = `${url.pathname}${url.search}${url.hash}` || '/';
    // Path normalization can turn "/..//evil.example" into "//evil.example".
    // Validate the final normalized result, not only the input.
    if (isUnsafeRedirectTarget(result)) {
      return '/';
    }
    return result;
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
