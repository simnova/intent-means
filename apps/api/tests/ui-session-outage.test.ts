import { GET } from '@intentmeans/api/routes/ui-session';
import type { SqlClient } from '@intentmeans/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeMock = vi.hoisted(() => ({ getRuntime: vi.fn() }));

vi.mock('../src/lib/runtime', () => ({ getRuntime: runtimeMock.getRuntime }));

type QueryCall = { sql: string; params?: unknown[] };

class FakeDb {
  calls: QueryCall[] = [];
  selectRows: Array<Record<string, unknown>> = [];
  queryError: Error | null = null;

  async query(sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>> {
    this.calls.push({ sql, params });
    if (this.queryError) {
      throw this.queryError;
    }
    if (sql.startsWith('SELECT')) return this.selectRows;
    return [];
  }

  asClient(): SqlClient {
    return this as unknown as SqlClient;
  }
}

function validRow(expiresAt: string): Record<string, unknown> {
  return {
    id: 'hashed-session',
    github_user_id: 7,
    login: 'octo',
    oauth_token: 'plain-token',
    expires_at: expiresAt,
  };
}

function sessionRequest(sessionId?: string): Request {
  return new Request('http://localhost/api/ui/session', {
    headers: sessionId ? { cookie: `im_session=${encodeURIComponent(sessionId)}` } : {},
  });
}

describe('GET /api/ui/session outage handling', () => {
  let db: FakeDb;

  beforeEach(() => {
    db = new FakeDb();
    runtimeMock.getRuntime.mockReset();
    runtimeMock.getRuntime.mockResolvedValue({ db: db.asClient() });
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('CURSOR_APP_ID', '');
    vi.stubEnv('VERCEL', '');
    vi.stubEnv('INTENTMEANS_DEV_UI', '0');
    vi.stubEnv('GITHUB_CLIENT_ID', 'client-id');
    vi.stubEnv('GITHUB_CLIENT_SECRET', 'client-secret');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('returns the signed-in user for a valid session', async () => {
    db.selectRows = [validRow(new Date(Date.now() + 60_000).toISOString())];

    const response = await GET(sessionRequest('im_valid'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      authenticated: true,
      dogfood: false,
      oauth_configured: true,
      user: { login: 'octo', github_user_id: 7 },
    });
  });

  it('returns authenticated:false for an unknown session', async () => {
    db.selectRows = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await GET(sessionRequest('im_unknown'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      authenticated: false,
      dogfood: false,
      oauth_configured: true,
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('returns authenticated:false for an expired session', async () => {
    db.selectRows = [validRow(new Date(Date.now() - 1000).toISOString())];

    const response = await GET(sessionRequest('im_expired'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      authenticated: false,
      dogfood: false,
      oauth_configured: true,
    });
    expect(db.calls.some((call) => call.sql.startsWith('DELETE FROM ui_sessions WHERE id'))).toBe(
      true,
    );
  });

  it('returns authenticated:false for an undecryptable session token', async () => {
    db.selectRows = [
      {
        ...validRow(new Date(Date.now() + 60_000).toISOString()),
        oauth_token: 'enc:v1:AAECAwQFBgcICQoLDA0ODw==',
      },
    ];

    const response = await GET(sessionRequest('im_undecryptable'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      authenticated: false,
      dogfood: false,
      oauth_configured: true,
    });
  });

  it('returns authenticated:false without touching the database when there is no cookie', async () => {
    const response = await GET(sessionRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      authenticated: false,
      dogfood: false,
      oauth_configured: true,
    });
    expect(runtimeMock.getRuntime).not.toHaveBeenCalled();
    expect(db.calls).toHaveLength(0);
  });

  it('returns 503 without leaking details when the session query rejects', async () => {
    const outage = new Error('ECONNREFUSED 127.0.0.1:5432 connection terminated secret detail');
    db.queryError = outage;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await GET(sessionRequest('im_valid'));
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: 'UNAVAILABLE', message: 'session unavailable' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(JSON.stringify(body)).not.toContain(outage.message);
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).toContain(outage.message);
  });

  it('returns 503 without leaking details when the runtime cannot be built', async () => {
    const outage = new Error('GITHUB_WEBHOOK_SECRET is required in production runtime detail');
    runtimeMock.getRuntime.mockRejectedValueOnce(outage);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await GET(sessionRequest('im_valid'));
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: 'UNAVAILABLE', message: 'session unavailable' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(JSON.stringify(body)).not.toContain(outage.message);
    expect(errorSpy).toHaveBeenCalled();
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).toContain(outage.message);
  });

  it('keeps the same cookie working after the lookup recovers from an outage', async () => {
    db.queryError = new Error('connection terminated unexpectedly');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const outageResponse = await GET(sessionRequest('im_valid'));
    expect(outageResponse.status).toBe(503);
    expect(outageResponse.headers.get('set-cookie')).toBeNull();
    await expect(outageResponse.json()).resolves.toEqual({
      error: 'UNAVAILABLE',
      message: 'session unavailable',
    });

    db.queryError = null;
    db.selectRows = [validRow(new Date(Date.now() + 60_000).toISOString())];

    const recoveredResponse = await GET(sessionRequest('im_valid'));
    expect(recoveredResponse.status).toBe(200);
    await expect(recoveredResponse.json()).resolves.toEqual({
      authenticated: true,
      dogfood: false,
      oauth_configured: true,
      user: { login: 'octo', github_user_id: 7 },
    });
  });
});
