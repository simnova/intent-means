import { assertNoNulBytesInPostgresConnectionString } from './connection-string.js';

export function isBuildPhase(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.npm_lifecycle_event === 'build' || env.NEXT_PHASE === 'phase-production-build';
}

export function isPublishedHost(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CURSOR_APP_ID?.trim() ?? '') !== '' || env.VERCEL === '1';
}

function wantsPglite(env: NodeJS.ProcessEnv = process.env, override?: boolean): boolean {
  if (override !== undefined) {
    return override;
  }
  return env.INTENTMEANS_USE_PGLITE === '1' || env.INTENTMEANS_USE_PGLITE === 'true';
}

export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isBuildPhase(env)) {
    return false;
  }
  if (isPublishedHost(env)) {
    return true;
  }
  return env.NODE_ENV === 'production';
}

class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

export function resolveDatabaseTarget(options?: {
  databaseUrl?: string;
  usePglite?: boolean;
  env?: NodeJS.ProcessEnv;
}): { kind: 'postgres'; databaseUrl: string } | { kind: 'pglite' } {
  const env = options?.env ?? process.env;
  const databaseUrl = (options?.databaseUrl ?? env.DATABASE_URL ?? '').trim();
  const pglite = wantsPglite(env, options?.usePglite);
  const production = isProductionRuntime(env);
  const published = isPublishedHost(env);
  const building = isBuildPhase(env);

  if (!building && published && pglite) {
    throw new DatabaseConfigError(
      'PGLite is not allowed on the published host. Configure DATABASE_URL.',
    );
  }
  if (!building && production && pglite) {
    throw new DatabaseConfigError('PGLite is not allowed in production. Configure DATABASE_URL.');
  }
  if (databaseUrl !== '' && !pglite) {
    assertNoNulBytesInPostgresConnectionString(databaseUrl);
    return { kind: 'postgres', databaseUrl };
  }
  if (!building && (production || published)) {
    throw new DatabaseConfigError(
      'DATABASE_URL is not set. Production refuses to fall back to in-memory PGLite.',
    );
  }
  return { kind: 'pglite' };
}
