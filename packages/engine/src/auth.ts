import type { SqlClient } from '@intentmeans/db';
import { hashToken, IntentMeansError, type PrincipalRole } from '@intentmeans/kernel';
import { asIsoOrNull, asNumber, asString } from './json';

export type AuthPrincipal = {
  projectId: string;
  principalId: string;
  role: PrincipalRole;
  githubUserId: number;
  frozenAt: string | null;
  tokenId: string;
};

export async function authenticateBearer(
  db: SqlClient,
  authorization: string | null,
): Promise<AuthPrincipal> {
  if (!authorization?.startsWith('Bearer ')) {
    throw new IntentMeansError('UNAUTHORIZED', 'Missing bearer token');
  }
  const token = authorization.slice('Bearer '.length).trim();
  if (!token) {
    throw new IntentMeansError('UNAUTHORIZED', 'Missing bearer token');
  }
  const rows = await db.query(
    `SELECT t.id AS token_id, t.project_id, t.principal_id, t.expires_at, t.revoked_at AS token_revoked_at,
            p.role, p.github_user_id, p.frozen_at, p.revoked_at AS principal_revoked_at
     FROM tokens t
     JOIN principals p ON p.project_id = t.project_id AND p.id = t.principal_id
     WHERE t.token_hash = $1`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('UNAUTHORIZED', 'Invalid token');
  }
  if (asIsoOrNull(row.token_revoked_at) || asIsoOrNull(row.principal_revoked_at)) {
    throw new IntentMeansError('UNAUTHORIZED', 'Revoked token or principal');
  }
  if (new Date(asString(row.expires_at)).getTime() <= Date.now()) {
    throw new IntentMeansError('UNAUTHORIZED', 'Expired token');
  }
  return {
    projectId: asString(row.project_id),
    principalId: asString(row.principal_id),
    role: asString(row.role) as PrincipalRole,
    githubUserId: asNumber(row.github_user_id),
    frozenAt: asIsoOrNull(row.frozen_at),
    tokenId: asString(row.token_id),
  };
}

export function requireRole(principal: AuthPrincipal, roles: PrincipalRole[]): void {
  if (!roles.includes(principal.role)) {
    throw new IntentMeansError(
      'FORBIDDEN_ROLE',
      `Role ${principal.role} cannot perform this operation`,
    );
  }
}

export function requireOwner(principal: AuthPrincipal): void {
  requireRole(principal, ['owner']);
}
