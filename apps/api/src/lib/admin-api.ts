import { readSessionCookie, readUiSession } from '@intentmeans/engine';
import { isIntentMeansError } from '@intentmeans/kernel';
import { getRuntime } from './runtime';

export type AdminSession = {
  githubUserId: number;
  login: string;
  oauthToken: string;
};

export async function requireUiSession(request: Request): Promise<AdminSession> {
  const sessionId = readSessionCookie(request.headers);
  const session = await readUiSession((await getRuntime()).db, sessionId);
  return {
    githubUserId: session.githubUserId,
    login: session.login,
    oauthToken: session.oauthToken,
  };
}

function forbidden(message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), {
    status: 403,
    code: 'FORBIDDEN_ROLE',
  });
}

export function requireSameOrigin(request: Request): void {
  const origin = request.headers.get('origin');
  const secFetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();

  if (secFetchSite === 'cross-site') {
    throw forbidden('Cross-site request blocked');
  }

  if (origin) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      throw forbidden('Invalid Origin header');
    }
    const requestUrl = new URL(request.url);
    const forwardedProto = request.headers
      .get('x-forwarded-proto')
      ?.split(',')[0]
      ?.trim()
      .toLowerCase();
    const expectedProto = forwardedProto ? `${forwardedProto}:` : requestUrl.protocol;
    const host = (request.headers.get('host') ?? requestUrl.host).trim().toLowerCase();
    const sameHost =
      originUrl.host.toLowerCase() === host ||
      originUrl.origin.toLowerCase() === requestUrl.origin.toLowerCase();
    const safeProto = originUrl.protocol === 'https:' || originUrl.protocol === 'http:';
    const sameScheme = originUrl.protocol === expectedProto;
    if (!safeProto || !sameHost || !sameScheme) {
      throw forbidden('Cross-origin request blocked');
    }
    return;
  }

  // No Origin header: require an explicit same-origin browser signal.
  if (secFetchSite === 'same-origin' || secFetchSite === 'none') {
    return;
  }

  throw forbidden('Cross-origin request blocked');
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const contentType =
    (request.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (contentType !== 'application/json') {
    throw Object.assign(new Error('Content-Type application/json is required'), {
      status: 415,
      code: 'VALIDATION_ERROR',
    });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('Request body must be a JSON object'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }
  return body as Record<string, unknown>;
}

export function jsonOk(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set('cache-control', 'no-store');
  return Response.json(body, { ...init, headers });
}

export function jsonError(error: unknown): Response {
  if (isIntentMeansError(error)) {
    return jsonOk({ error: error.code, message: error.message }, { status: error.status });
  }
  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    'code' in error &&
    'message' in error
  ) {
    const e = error as { status: number; code: string; message: string };
    return jsonOk({ error: e.code, message: e.message }, { status: e.status });
  }
  const message = error instanceof Error ? error.message : 'Unknown error';
  console.error('admin api error', message);
  return jsonOk({ error: 'INTERNAL', message: 'Internal error' }, { status: 500 });
}

export function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw Object.assign(new Error(`${field} is required`), {
      status: 422,
      code: 'VALIDATION_ERROR',
    });
  }
  return value.trim();
}
