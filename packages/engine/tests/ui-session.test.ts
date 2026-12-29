import type { SqlClient } from '@intentmeans/db';
import {
  clearOauthCookie,
  clearSessionCookie,
  createUiSession,
  deleteUiSession,
  encodeOauthCookie,
  newOauthState,
  oauthCookie,
  oauthStateMatches,
  readSessionCookie,
  readUiSession,
  safeInternalRedirect,
  sessionCookie,
} from '@intentmeans/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';

type QueryCall = { sql: string; params?: unknown[] };

class FakeDb {
  calls: QueryCall[] = [];
  selectRows: Array<Record<string, unknown>> = [];

  async query(sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>> {
    this.calls.push({ sql, params });
    if (sql.startsWith('SELECT')) return this.selectRows;
    return [];
  }

  asClient(): SqlClient {
    return this as unknown as SqlClient;
  }
}

function headersWithCookie(cookie: string): Headers {
  return new Headers({ cookie });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('safeInternalRedirect', () => {
  it('falls back to / for missing or empty values', () => {
    expect(safeInternalRedirect(null)).toBe('/');
    expect(safeInternalRedirect(undefined)).toBe('/');
    expect(safeInternalRedirect('')).toBe('/');
    expect(safeInternalRedirect('   ')).toBe('/');
  });

  it('keeps internal absolute paths with query and hash intact', () => {
    expect(safeInternalRedirect('/dashboard')).toBe('/dashboard');
    expect(safeInternalRedirect('/closer/review?task=t1#top')).toBe('/closer/review?task=t1#top');
    expect(safeInternalRedirect('  /padded  ')).toBe('/padded');
  });

  it('rejects protocol-relative, backslash, scheme, and absolute-url values', () => {
    expect(safeInternalRedirect('//evil.example/phish')).toBe('/');
    expect(safeInternalRedirect('/\\evil.example')).toBe('/');
    expect(safeInternalRedirect('/path\\with-backslash')).toBe('/');
    expect(safeInternalRedirect('https://evil.example/phish')).toBe('/');
    expect(safeInternalRedirect('javascript:alert(1)')).toBe('/');
    expect(safeInternalRedirect('relative/path')).toBe('/');
  });

  it('rejects control characters and malformed percent-encoding', () => {
    expect(safeInternalRedirect('/ok\nSet-Cookie: forged')).toBe('/');
    expect(safeInternalRedirect('/ok%0aSet-Cookie:%20forged')).toBe('/');
    expect(safeInternalRedirect('/%E0%A4%A')).toBe('/');
  });
});

describe('session and oauth cookies', () => {
  it('builds session cookies with and without Secure', () => {
    const expires = '2030-01-01T00:00:00.000Z';
    expect(sessionCookie('im abc', expires, false)).toContain('im_session=im%20abc');
    expect(sessionCookie('im abc', expires, false)).not.toContain('Secure');
    expect(sessionCookie('im abc', expires, true)).toContain('Secure');
    expect(sessionCookie('im abc', expires, true)).toContain(
      `Expires=${new Date(expires).toUTCString()}`,
    );
    expect(clearSessionCookie(false)).toContain('Max-Age=0');
    expect(clearSessionCookie(true)).toContain('Secure');
  });

  it('reads the session cookie back, tolerating absence and bad encoding', () => {
    expect(readSessionCookie(headersWithCookie('im_session=abc%20def'))).toBe('abc def');
    expect(readSessionCookie(headersWithCookie('other=1; im_session=xyz'))).toBe('xyz');
    expect(readSessionCookie(new Headers())).toBeNull();
    expect(readSessionCookie(headersWithCookie('im_session=%E0%A4%A'))).toBeNull();
  });

  it('builds oauth cookies and clears them', () => {
    expect(oauthCookie('a b', false)).toContain('im_oauth=a%20b');
    expect(oauthCookie('a b', false)).not.toContain('Secure');
    expect(oauthCookie('a b', true)).toContain('Secure');
    expect(clearOauthCookie(false)).toContain('Max-Age=0');
    expect(clearOauthCookie(true)).toContain('Secure');
  });

  it('generates oauth state ids', () => {
    expect(newOauthState()).toMatch(/^oauth_[0-9a-f]{24}$/);
  });

  it('round-trips the oauth state cookie and rejects mismatches', () => {
    const state = newOauthState();
    const encoded = encodeOauthCookie(state, '/after-login?x=1');
    const headers = headersWithCookie(`im_oauth=${encoded}`);
    expect(oauthStateMatches(headers, state)).toEqual({ state, redirect: '/after-login?x=1' });
    expect(oauthStateMatches(headers, 'different-state')).toBeNull();
    expect(oauthStateMatches(headers, '')).toBeNull();
    expect(oauthStateMatches(new Headers(), state)).toBeNull();
  });

  it('sanitizes the stored redirect and rejects malformed cookie payloads', () => {
    const state = newOauthState();
    const external = encodeOauthCookie(state, 'https://evil.example/phish');
    expect(oauthStateMatches(headersWithCookie(`im_oauth=${external}`), state)).toEqual({
      state,
      redirect: '/',
    });

    const badShape = Buffer.from(JSON.stringify({ state: 42, redirect: '/x' }), 'utf8').toString(
      'base64url',
    );
    expect(oauthStateMatches(headersWithCookie(`im_oauth=${badShape}`), state)).toBeNull();

    expect(oauthStateMatches(headersWithCookie('im_oauth=%%%not-base64%%%'), state)).toBeNull();
  });
});

describe('ui session persistence', () => {
  it('creates a session, stores the hashed id, and purges expired rows first', async () => {
    const db = new FakeDb();
    const before = Date.now();
    const { sessionId, expiresAt } = await createUiSession(db.asClient(), {
      githubUserId: 7,
      login: 'octo',
      oauthToken: 'plain-token',
    });
    expect(sessionId).toMatch(/^im_[0-9a-f]{64}$/);
    expect(new Date(expiresAt).getTime()).toBeGreaterThanOrEqual(before + 11 * 60 * 60 * 1000);
    expect(db.calls[0]?.sql).toContain('DELETE FROM ui_sessions WHERE expires_at <= now()');
    const insert = db.calls[1];
    expect(insert?.sql).toContain('INSERT INTO ui_sessions');
    expect(insert?.params).toHaveLength(5);
    // The stored token is the plaintext only when no session secret is set.
    expect(insert?.params?.[3]).toBe('plain-token');
    expect(insert?.params?.[0]).not.toBe(sessionId);
  });

  it('encrypts the stored oauth token when a session secret is configured', async () => {
    vi.stubEnv('INTENTMEANS_SESSION_SECRET', 'test-secret');
    const db = new FakeDb();
    const { sessionId } = await createUiSession(db.asClient(), {
      githubUserId: 7,
      login: 'octo',
      oauthToken: 'secret-token',
    });
    const stored = db.calls[1]?.params?.[3] as string;
    expect(stored).toMatch(/^enc:v1:/);
    expect(stored).not.toContain('secret-token');

    db.selectRows = [
      {
        id: db.calls[1]?.params?.[0],
        github_user_id: 7,
        login: 'octo',
        oauth_token: stored,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    ];
    const session = await readUiSession(db.asClient(), sessionId);
    expect(session.oauthToken).toBe('secret-token');
    expect(session.githubUserId).toBe(7);
    expect(session.login).toBe('octo');
  });

  it('rejects missing, unknown, and expired sessions', async () => {
    const db = new FakeDb();
    await expect(readUiSession(db.asClient(), null)).rejects.toThrow('Missing UI session');
    await expect(readUiSession(db.asClient(), 'im_unknown')).rejects.toThrow('Invalid UI session');

    db.selectRows = [
      {
        id: 'hashed',
        github_user_id: 7,
        login: 'octo',
        oauth_token: 'plain',
        expires_at: new Date(Date.now() - 1000).toISOString(),
      },
    ];
    await expect(readUiSession(db.asClient(), 'im_expired')).rejects.toThrow('Expired UI session');
    expect(db.calls.some((call) => call.sql.startsWith('DELETE FROM ui_sessions WHERE id'))).toBe(
      true,
    );
  });

  it('rejects encrypted tokens when the secret is gone or the ciphertext is tampered', async () => {
    const db = new FakeDb();
    db.selectRows = [
      {
        id: 'hashed',
        github_user_id: 7,
        login: 'octo',
        oauth_token: 'enc:v1:AAECAwQFBgcICQoLDA0ODw==',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    ];
    await expect(readUiSession(db.asClient(), 'im_x')).rejects.toThrow('Invalid UI session');

    vi.stubEnv('INTENTMEANS_SESSION_SECRET', 'wrong-secret');
    await expect(readUiSession(db.asClient(), 'im_x')).rejects.toThrow('Invalid UI session');
  });

  it('deletes sessions by hashed id and ignores missing ids', async () => {
    const db = new FakeDb();
    await deleteUiSession(db.asClient(), null);
    expect(db.calls).toHaveLength(0);
    await deleteUiSession(db.asClient(), 'im_someone');
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0]?.sql).toContain('DELETE FROM ui_sessions WHERE id = $1');
    expect(db.calls[0]?.params?.[0]).not.toBe('im_someone');
  });
});
