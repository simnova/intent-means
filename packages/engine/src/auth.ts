import type { SqlClient } from '@intentmeans/db';
import {
  type CloserScope,
  hashToken,
  IntentMeansError,
  type PrincipalRole,
} from '@intentmeans/kernel';
import { asIsoOrNull, asJson, asNumberOrNull, asString } from './json.js';

export type AuthPrincipal = {
  projectId: string;
  principalId: string;
  role: PrincipalRole;
  githubUserId: number | null;
  frozenAt: string | null;
  closerScope: CloserScope | null;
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
            p.role, p.github_user_id, p.frozen_at, p.closer_scope, p.revoked_at AS principal_revoked_at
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
    githubUserId: asNumberOrNull(row.github_user_id),
    frozenAt: asIsoOrNull(row.frozen_at),
    closerScope: row.closer_scope ? asJson<CloserScope>(row.closer_scope) : null,
    tokenId: asString(row.token_id),
  };
}

export function closerAllowsConstraint(principal: AuthPrincipal, constraintId: string): boolean {
  if (principal.role === 'owner') {
    return true;
  }
  if (principal.role !== 'delegated_closer' || !principal.closerScope) {
    return false;
  }
  return principal.closerScope.constraint_ids.includes(constraintId);
}

export function closerAllowsSurface(principal: AuthPrincipal, surface: string): boolean {
  if (principal.role === 'owner') {
    return true;
  }
  if (principal.role !== 'delegated_closer' || !principal.closerScope) {
    return false;
  }
  return principal.closerScope.surfaces.includes(surface);
}

export function requireRole(principal: Pick<AuthPrincipal, 'role'>, roles: PrincipalRole[]): void {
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
