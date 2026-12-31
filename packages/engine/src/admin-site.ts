import type { SqlClient } from '@intentmeans/db';
import {
  hashToken,
  IntentMeansError,
  type PrincipalRole,
  randomId,
  randomToken,
} from '@intentmeans/kernel';
import { enqueuePrincipalPrs, recordEvent } from './events.js';
import {
  asIso,
  asIsoOrNull,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
  rowIntent,
  rowProfile,
} from './json.js';

type UiSessionUser = {
  githubUserId: number;
  login: string;
  oauthToken: string;
};

type AdminProject = {
  project_id: string;
  name: string;
  role: PrincipalRole;
};

type PendingInvite = {
  id: string;
  project_id: string;
  project_name: string;
  github_login: string;
  github_user_id: number;
  role: PrincipalRole;
  closer_scope: CloserScope | null;
  invited_by: string;
  created_at: string;
  expires_at: string;
};

type AdminMember = {
  principal_id: string;
  project_id: string;
  role: PrincipalRole;
  github_user_id: number | null;
  github_login: string | null;
  frozen_at: string | null;
  revoked_at: string | null;
  status: 'active' | 'revoked' | 'frozen';
};

type AdminToken = {
  id: string;
  project_id: string;
  principal_id: string;
  principal_role: PrincipalRole;
  github_login: string | null;
  github_user_id: number | null;
  issued_by: string | null;
  expires_at: string;
  revoked_at: string | null;
  status: 'active' | 'revoked' | 'expired';
};

type CloserScope = { constraint_ids: string[]; surfaces: string[] };

type AdminInvite = {
  id: string;
  project_id: string;
  github_login: string;
  github_user_id: number;
  role: PrincipalRole;
  closer_scope: CloserScope | null;
  invited_by: string;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  accepted_principal_id: string | null;
  revoked_at: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
};

function parseCloserScope(raw: unknown): CloserScope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'closer_scope requires constraint_ids[] and surfaces[]',
    );
  }
  const scope = raw as { constraint_ids?: unknown; surfaces?: unknown };
  if (
    !Array.isArray(scope.constraint_ids) ||
    !Array.isArray(scope.surfaces) ||
    scope.constraint_ids.some((entry) => typeof entry !== 'string') ||
    scope.surfaces.some((entry) => typeof entry !== 'string')
  ) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'closer_scope requires constraint_ids[] and surfaces[]',
    );
  }
  return {
    constraint_ids: scope.constraint_ids as string[],
    surfaces: scope.surfaces as string[],
  };
}

function asCloserScopeOrNull(value: unknown): CloserScope | null {
  if (value === null || value === undefined) {
    return null;
  }
  return parseCloserScope(value);
}

type GithubUserResolver = {
  getUserByLogin(
    oauthToken: string,
    login: string,
  ): Promise<{ id: number; login: string; type?: string } | null>;
};

const GITHUB_LOGIN_RE = /^(?!-)(?!.*--)[A-Za-z0-9-]{1,39}(?<!-)$/;

function normalizeGithubLogin(input: string): string {
  const login = input.trim();
  if (!GITHUB_LOGIN_RE.test(login)) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'GitHub username must be 1-39 characters: letters, numbers, single hyphens, and cannot start or end with a hyphen',
    );
  }
  return login.toLowerCase();
}

async function resolveGithubUser(
  resolver: GithubUserResolver,
  oauthToken: string,
  login: string,
): Promise<{ id: number; login: string }> {
  const normalized = normalizeGithubLogin(login);
  const user = await resolver.getUserByLogin(oauthToken, normalized);
  if (!user) {
    throw new IntentMeansError('NOT_FOUND', `GitHub user "${normalized}" was not found`);
  }
  if (user.type && user.type !== 'User') {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'Only GitHub user accounts can be invited (not organizations)',
    );
  }
  const resolvedLogin = normalizeGithubLogin(user.login);
  if (!Number.isSafeInteger(user.id) || user.id <= 0) {
    throw new IntentMeansError('VALIDATION_ERROR', 'GitHub user id is invalid');
  }
  return { id: user.id, login: resolvedLogin };
}

function inviteStatus(row: Record<string, unknown>, now = Date.now()): AdminInvite['status'] {
  if (asIsoOrNull(row.accepted_at)) return 'accepted';
  const revokedAt = asIsoOrNull(row.revoked_at);
  const expiresAtMs = new Date(asString(row.expires_at)).getTime();
  if (revokedAt) {
    // Expiration at/before cleanup revocation means the row expired; an explicit
    // revoke/decline before expiry must remain revoked.
    if (expiresAtMs <= new Date(revokedAt).getTime()) return 'expired';
    return 'revoked';
  }
  if (expiresAtMs <= now) return 'expired';
  return 'pending';
}

function tokenStatus(row: Record<string, unknown>, now = Date.now()): AdminToken['status'] {
  if (asIsoOrNull(row.revoked_at)) return 'revoked';
  if (new Date(asString(row.expires_at)).getTime() <= now) return 'expired';
  return 'active';
}

function memberStatus(row: Record<string, unknown>): AdminMember['status'] {
  if (asIsoOrNull(row.revoked_at)) return 'revoked';
  if (asIsoOrNull(row.frozen_at)) return 'frozen';
  return 'active';
}

const ROLE_RANK: Record<PrincipalRole, number> = {
  owner: 0,
  delegated_closer: 1,
  worker: 2,
};

export async function listAdminProjects(
  db: SqlClient,
  session: UiSessionUser,
): Promise<{ projects: AdminProject[]; pending_invites: PendingInvite[] }> {
  const projectRows = await db.query(
    `SELECT p.id AS project_id, p.name, pr.role
     FROM principals pr
     JOIN projects p ON p.id = pr.project_id
     WHERE pr.github_user_id = $1 AND pr.revoked_at IS NULL
     ORDER BY p.name ASC, p.id ASC`,
    [session.githubUserId],
  );
  const byProject = new Map<string, AdminProject>();
  for (const row of projectRows) {
    const project: AdminProject = {
      project_id: asString(row.project_id),
      name: asString(row.name),
      role: asString(row.role) as PrincipalRole,
    };
    const existing = byProject.get(project.project_id);
    if (!existing || ROLE_RANK[project.role] < ROLE_RANK[existing.role]) {
      byProject.set(project.project_id, project);
    }
  }
  const projects = Array.from(byProject.values());

  const inviteRows = await db.query(
    `SELECT i.id, i.project_id, p.name AS project_name, i.github_login, i.github_user_id, i.role,
            i.closer_scope, i.invited_by, i.created_at, i.expires_at
     FROM project_invites i
     JOIN projects p ON p.id = i.project_id
     WHERE i.github_user_id = $1
       AND i.accepted_at IS NULL
       AND i.revoked_at IS NULL
       AND i.expires_at > now()
     ORDER BY i.created_at DESC`,
    [session.githubUserId],
  );
  const pending_invites = inviteRows.map((row) => ({
    id: asString(row.id),
    project_id: asString(row.project_id),
    project_name: asString(row.project_name),
    github_login: asString(row.github_login),
    github_user_id: asNumber(row.github_user_id),
    role: asString(row.role) as PrincipalRole,
    closer_scope: asCloserScopeOrNull(row.closer_scope),
    invited_by: asString(row.invited_by),
    created_at: asIso(row.created_at),
    expires_at: asIso(row.expires_at),
  }));

  return { projects, pending_invites };
}

export async function requireProjectMember(
  db: SqlClient,
  session: UiSessionUser,
  projectId: string,
): Promise<{ principalId: string; role: PrincipalRole }> {
  const rows = await db.query(
    `SELECT id, role FROM principals
     WHERE project_id = $1 AND github_user_id = $2 AND revoked_at IS NULL
     ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'delegated_closer' THEN 1 ELSE 2 END
     LIMIT 1`,
    [projectId, session.githubUserId],
  );
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('FORBIDDEN_ROLE', 'You are not a member of this project');
  }
  return { principalId: asString(row.id), role: asString(row.role) as PrincipalRole };
}

export async function requireProjectOwner(
  db: SqlClient,
  session: UiSessionUser,
  projectId: string,
): Promise<{ principalId: string; role: 'owner' }> {
  const member = await requireProjectMember(db, session, projectId);
  if (member.role !== 'owner') {
    throw new IntentMeansError('FORBIDDEN_ROLE', 'Owner role required');
  }
  return { principalId: member.principalId, role: 'owner' };
}

export async function listMembers(db: SqlClient, projectId: string): Promise<AdminMember[]> {
  const rows = await db.query(
    `SELECT project_id, id, role, github_user_id, github_login, frozen_at, revoked_at
     FROM principals
     WHERE project_id = $1
     ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'delegated_closer' THEN 1 ELSE 2 END, id ASC`,
    [projectId],
  );
  return rows.map((row) => ({
    principal_id: asString(row.id),
    project_id: asString(row.project_id),
    role: asString(row.role) as PrincipalRole,
    github_user_id: asNumberOrNull(row.github_user_id),
    github_login: asStringOrNull(row.github_login),
    frozen_at: asIsoOrNull(row.frozen_at),
    revoked_at: asIsoOrNull(row.revoked_at),
    status: memberStatus(row),
  }));
}

export async function revokeMember(
  db: SqlClient,
  projectId: string,
  principalId: string,
  actorPrincipalId?: string,
): Promise<AdminMember> {
  return db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT project_id, id, role, github_user_id, github_login, frozen_at, revoked_at
       FROM principals WHERE project_id = $1 AND id = $2`,
      [projectId, principalId],
    );
    const row = rows[0];
    if (!row) {
      throw new IntentMeansError('NOT_FOUND', 'Member not found');
    }
    if (asIsoOrNull(row.revoked_at)) {
      throw new IntentMeansError('VALIDATION_ERROR', 'Member is already revoked');
    }
    const role = asString(row.role) as PrincipalRole;
    if (role === 'owner') {
      // Lock active owner rows so concurrent revocations cannot remove the last owner.
      const owners = await tx.query(
        `SELECT id FROM principals
         WHERE project_id = $1 AND role = 'owner' AND revoked_at IS NULL
         FOR UPDATE`,
        [projectId],
      );
      if (owners.length <= 1) {
        throw new IntentMeansError('VALIDATION_ERROR', 'Cannot revoke the last active owner');
      }
    }
    const revokedAt = new Date().toISOString();
    await tx.query(
      `UPDATE principals SET revoked_at = $3
       WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL`,
      [projectId, principalId, revokedAt],
    );
    await tx.query(
      `UPDATE tokens SET revoked_at = $3
       WHERE project_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
      [projectId, principalId, revokedAt],
    );
    // M2: a removed member's pending invites must not remain acceptable.
    await tx.query(
      `UPDATE project_invites SET revoked_at = $3
       WHERE project_id = $1 AND invited_by = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [projectId, principalId, revokedAt],
    );
    // M3: match revokePrincipal tool enforcement (close scopes + re-evaluate open PRs).
    await tx.query(
      `UPDATE branch_scopes SET closed_at = now(), closed_by_pr = NULL
       WHERE project_id = $1 AND holder_id = $2 AND closed_at IS NULL`,
      [projectId, principalId],
    );
    const revokedGithubUserId = asNumberOrNull(row.github_user_id);
    if (revokedGithubUserId !== null) {
      await enqueuePrincipalPrs(tx, projectId, revokedGithubUserId);
    }
    await recordEvent(tx, {
      projectId,
      kind: 'admin_member_revoked',
      refId: principalId,
      principalId: actorPrincipalId ?? null,
      payload: { target_principal_id: principalId, target_role: role },
    });
    return {
      principal_id: asString(row.id),
      project_id: asString(row.project_id),
      role,
      github_user_id: asNumberOrNull(row.github_user_id),
      github_login: asStringOrNull(row.github_login),
      frozen_at: asIsoOrNull(row.frozen_at),
      revoked_at: revokedAt,
      status: 'revoked' as const,
    };
  });
}

export async function listTokens(db: SqlClient, projectId: string): Promise<AdminToken[]> {
  const rows = await db.query(
    `SELECT t.id, t.project_id, t.principal_id, t.issued_by, t.expires_at, t.revoked_at,
            p.role AS principal_role, p.github_login, p.github_user_id
     FROM tokens t
     JOIN principals p ON p.project_id = t.project_id AND p.id = t.principal_id
     WHERE t.project_id = $1
     ORDER BY t.expires_at DESC, t.id ASC`,
    [projectId],
  );
  return rows.map((row) => ({
    id: asString(row.id),
    project_id: asString(row.project_id),
    principal_id: asString(row.principal_id),
    principal_role: asString(row.principal_role) as PrincipalRole,
    github_login: asStringOrNull(row.github_login),
    github_user_id: asNumberOrNull(row.github_user_id),
    issued_by: asStringOrNull(row.issued_by),
    expires_at: asIso(row.expires_at),
    revoked_at: asIsoOrNull(row.revoked_at),
    status: tokenStatus(row),
  }));
}

export async function issueTokenForPrincipal(
  db: SqlClient,
  projectId: string,
  principalId: string,
  actorPrincipalId?: string,
): Promise<{ token: string; token_record: AdminToken }> {
  return db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT id, role, github_login, github_user_id, revoked_at
       FROM principals WHERE project_id = $1 AND id = $2
       FOR UPDATE`,
      [projectId, principalId],
    );
    const principal = rows[0];
    if (!principal) {
      throw new IntentMeansError('NOT_FOUND', 'Member not found');
    }
    if (asIsoOrNull(principal.revoked_at)) {
      throw new IntentMeansError('VALIDATION_ERROR', 'Cannot issue a token for a revoked member');
    }
    const token = randomToken();
    const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const id = randomId('tok');
    const issuedBy = actorPrincipalId ?? null;
    await tx.query(
      `INSERT INTO tokens (id, project_id, principal_id, token_hash, expires_at, issued_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, projectId, principalId, hashToken(token), expiresAt, issuedBy],
    );
    await recordEvent(tx, {
      projectId,
      kind: 'admin_token_issued',
      refId: id,
      principalId: actorPrincipalId ?? null,
      payload: { target_principal_id: principalId },
    });
    return {
      token,
      token_record: {
        id,
        project_id: projectId,
        principal_id: principalId,
        principal_role: asString(principal.role) as PrincipalRole,
        github_login: asStringOrNull(principal.github_login),
        github_user_id: asNumberOrNull(principal.github_user_id),
        issued_by: issuedBy,
        expires_at: expiresAt,
        revoked_at: null,
        status: 'active' as const,
      },
    };
  });
}

export async function revokeToken(
  db: SqlClient,
  projectId: string,
  tokenId: string,
  actorPrincipalId?: string,
): Promise<AdminToken> {
  return db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT t.id, t.project_id, t.principal_id, t.issued_by, t.expires_at, t.revoked_at,
              p.role AS principal_role, p.github_login, p.github_user_id
       FROM tokens t
       JOIN principals p ON p.project_id = t.project_id AND p.id = t.principal_id
       WHERE t.project_id = $1 AND t.id = $2
       FOR UPDATE OF t`,
      [projectId, tokenId],
    );
    const row = rows[0];
    if (!row) {
      throw new IntentMeansError('NOT_FOUND', 'Token not found');
    }
    if (asIsoOrNull(row.revoked_at)) {
      throw new IntentMeansError('VALIDATION_ERROR', 'Token is already revoked');
    }
    const revokedAt = new Date().toISOString();
    const updated = await tx.query(
      `UPDATE tokens SET revoked_at = $3
       WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [projectId, tokenId, revokedAt],
    );
    if (!updated[0]) {
      throw new IntentMeansError('VALIDATION_ERROR', 'Token is already revoked');
    }
    await recordEvent(tx, {
      projectId,
      kind: 'admin_token_revoked',
      refId: tokenId,
      principalId: actorPrincipalId ?? null,
      payload: { target_principal_id: asString(row.principal_id) },
    });
    return {
      id: asString(row.id),
      project_id: asString(row.project_id),
      principal_id: asString(row.principal_id),
      principal_role: asString(row.principal_role) as PrincipalRole,
      github_login: asStringOrNull(row.github_login),
      github_user_id: asNumberOrNull(row.github_user_id),
      issued_by: asStringOrNull(row.issued_by),
      expires_at: asIso(row.expires_at),
      revoked_at: revokedAt,
      status: 'revoked' as const,
    };
  });
}

export async function listInvites(db: SqlClient, projectId: string): Promise<AdminInvite[]> {
  const rows = await db.query(
    `SELECT id, project_id, github_login, github_user_id, role, closer_scope, invited_by, created_at, expires_at,
            accepted_at, accepted_principal_id, revoked_at
     FROM project_invites
     WHERE project_id = $1
     ORDER BY created_at DESC, id ASC`,
    [projectId],
  );
  return rows.map((row) => ({
    id: asString(row.id),
    project_id: asString(row.project_id),
    github_login: asString(row.github_login),
    github_user_id: asNumber(row.github_user_id),
    role: asString(row.role) as PrincipalRole,
    closer_scope: asCloserScopeOrNull(row.closer_scope),
    invited_by: asString(row.invited_by),
    created_at: asIso(row.created_at),
    expires_at: asIso(row.expires_at),
    accepted_at: asIsoOrNull(row.accepted_at),
    accepted_principal_id: asStringOrNull(row.accepted_principal_id),
    revoked_at: asIsoOrNull(row.revoked_at),
    status: inviteStatus(row),
  }));
}

export async function createInvite(
  db: SqlClient,
  input: {
    projectId: string;
    invitedBy: string;
    role: PrincipalRole;
    githubLogin: string;
    closerScope?: unknown;
    resolver: GithubUserResolver;
    oauthToken: string;
  },
): Promise<AdminInvite> {
  const role = input.role;
  if (role !== 'owner' && role !== 'worker' && role !== 'delegated_closer') {
    throw new IntentMeansError('VALIDATION_ERROR', 'Invalid role');
  }
  let closerScope: CloserScope | null = null;
  if (input.closerScope !== undefined && input.closerScope !== null) {
    if (role !== 'delegated_closer') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'closer_scope is only valid for delegated_closer invites',
      );
    }
    closerScope = parseCloserScope(input.closerScope);
  }
  const user = await resolveGithubUser(input.resolver, input.oauthToken, input.githubLogin);

  return db.transaction(async (tx) => {
    if (closerScope) {
      const projectRows = await tx.query(`SELECT * FROM projects WHERE id = $1`, [input.projectId]);
      const project = projectRows[0];
      if (!project) {
        throw new IntentMeansError('NOT_FOUND', 'Unknown project');
      }
      const profile = rowProfile(project);
      const intentVersion = asNumber(project.intent_version);
      let intentConstraints: { id: string; status: string }[] = [];
      if (intentVersion === 0) {
        intentConstraints = [];
      } else {
        const intentRows = await tx.query(
          'SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2',
          [input.projectId, intentVersion],
        );
        const intentRow = intentRows[0];
        if (!intentRow) {
          throw new IntentMeansError('NOT_FOUND', 'Intent version missing');
        }
        intentConstraints = rowIntent(intentRow).constraints;
      }
      const activeConstraintIds = new Set(
        intentConstraints
          .filter((constraint) => constraint.status === 'active')
          .map((constraint) => constraint.id),
      );
      const unknownConstraints = [
        ...new Set(closerScope.constraint_ids.filter((id) => !activeConstraintIds.has(id))),
      ];
      const surfaceIds = new Set(profile.surfaces.map((surface) => surface.id));
      const unknownSurfaces = [
        ...new Set(closerScope.surfaces.filter((id) => !surfaceIds.has(id))),
      ];
      if (unknownConstraints.length > 0 || unknownSurfaces.length > 0) {
        const parts: string[] = [];
        if (unknownConstraints.length > 0) {
          parts.push(
            `closer_scope references unknown or inactive constraints: ${unknownConstraints.join(', ')}`,
          );
        }
        if (unknownSurfaces.length > 0) {
          parts.push(`closer_scope references unknown surfaces: ${unknownSurfaces.join(', ')}`);
        }
        throw new IntentMeansError('VALIDATION_ERROR', parts.join('; '));
      }
    }

    // Clear expired pending invites that would block the unique index.
    await tx.query(
      `UPDATE project_invites
       SET revoked_at = now()
       WHERE project_id = $1
         AND github_user_id = $2
         AND accepted_at IS NULL
         AND revoked_at IS NULL
         AND expires_at <= now()`,
      [input.projectId, user.id],
    );

    const existingMember = await tx.query(
      `SELECT id FROM principals
       WHERE project_id = $1 AND github_user_id = $2 AND revoked_at IS NULL
       LIMIT 1`,
      [input.projectId, user.id],
    );
    if (existingMember[0]) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'That GitHub user is already an active member of this project',
      );
    }

    const pending = await tx.query(
      `SELECT id FROM project_invites
       WHERE project_id = $1 AND github_user_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
       LIMIT 1`,
      [input.projectId, user.id],
    );
    if (pending[0]) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'An active invite already exists for that GitHub user',
      );
    }

    const id = randomId('inv');
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    try {
      await tx.query(
        `INSERT INTO project_invites (
          id, project_id, github_login, github_user_id, role, closer_scope, invited_by, created_at, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [
          id,
          input.projectId,
          user.login,
          user.id,
          role,
          closerScope ? JSON.stringify(closerScope) : null,
          input.invitedBy,
          createdAt,
          expiresAt,
        ],
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('project_invites_pending_unique') || message.includes('duplicate key')) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'An active invite already exists for that GitHub user',
        );
      }
      throw error;
    }
    await recordEvent(tx, {
      projectId: input.projectId,
      kind: 'admin_invite_created',
      refId: id,
      principalId: input.invitedBy,
      payload: { target_github_login: user.login, target_github_user_id: user.id, role },
    });
    return {
      id,
      project_id: input.projectId,
      github_login: user.login,
      github_user_id: user.id,
      role,
      closer_scope: closerScope,
      invited_by: input.invitedBy,
      created_at: createdAt,
      expires_at: expiresAt,
      accepted_at: null,
      accepted_principal_id: null,
      revoked_at: null,
      status: 'pending' as const,
    };
  });
}

export async function revokeInvite(
  db: SqlClient,
  projectId: string,
  inviteId: string,
  actorPrincipalId?: string,
): Promise<AdminInvite> {
  return db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT id, project_id, github_login, github_user_id, role, closer_scope, invited_by, created_at, expires_at,
              accepted_at, accepted_principal_id, revoked_at
       FROM project_invites WHERE project_id = $1 AND id = $2
       FOR UPDATE`,
      [projectId, inviteId],
    );
    const row = rows[0];
    if (!row) {
      throw new IntentMeansError('NOT_FOUND', 'Invite not found');
    }
    const status = inviteStatus(row);
    if (status !== 'pending') {
      throw new IntentMeansError('VALIDATION_ERROR', `Invite is ${status} and cannot be revoked`);
    }
    const revokedAt = new Date().toISOString();
    const updated = await tx.query(
      `UPDATE project_invites
       SET revoked_at = $3
       WHERE project_id = $1 AND id = $2 AND accepted_at IS NULL AND revoked_at IS NULL
       RETURNING id`,
      [projectId, inviteId, revokedAt],
    );
    if (!updated[0]) {
      throw new IntentMeansError('VALIDATION_ERROR', 'Invite is no longer pending');
    }
    await recordEvent(tx, {
      projectId,
      kind: 'admin_invite_revoked',
      refId: inviteId,
      principalId: actorPrincipalId ?? null,
      payload: {
        target_github_login: asString(row.github_login),
        target_role: asString(row.role),
      },
    });
    return {
      id: asString(row.id),
      project_id: asString(row.project_id),
      github_login: asString(row.github_login),
      github_user_id: asNumber(row.github_user_id),
      role: asString(row.role) as PrincipalRole,
      closer_scope: asCloserScopeOrNull(row.closer_scope),
      invited_by: asString(row.invited_by),
      created_at: asIso(row.created_at),
      expires_at: asIso(row.expires_at),
      accepted_at: asIsoOrNull(row.accepted_at),
      accepted_principal_id: asStringOrNull(row.accepted_principal_id),
      revoked_at: revokedAt,
      status: 'revoked',
    };
  });
}

export async function acceptInvite(
  db: SqlClient,
  session: UiSessionUser,
  inviteId: string,
): Promise<{ invite: AdminInvite; principal: AdminMember }> {
  return db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT id, project_id, github_login, github_user_id, role, closer_scope, invited_by, created_at, expires_at,
              accepted_at, accepted_principal_id, revoked_at
       FROM project_invites WHERE id = $1
       FOR UPDATE`,
      [inviteId],
    );
    const row = rows[0];
    if (!row) {
      throw new IntentMeansError('NOT_FOUND', 'Invite not found');
    }

    const invitedGithubUserId = asNumber(row.github_user_id);
    if (invitedGithubUserId !== session.githubUserId) {
      throw new IntentMeansError(
        'FORBIDDEN_ROLE',
        'This invite belongs to a different GitHub user',
      );
    }
    const status = inviteStatus(row);
    if (status !== 'pending') {
      throw new IntentMeansError('VALIDATION_ERROR', `Invite is ${status} and cannot be accepted`);
    }

    const projectId = asString(row.project_id);
    const role = asString(row.role) as PrincipalRole;
    const closerScope = asCloserScopeOrNull(row.closer_scope);

    // M2: an invite from a removed owner must not grant access.
    const inviterRows = await tx.query(
      `SELECT id FROM principals
       WHERE project_id = $1 AND id = $2 AND role = 'owner' AND revoked_at IS NULL
       LIMIT 1`,
      [projectId, asString(row.invited_by)],
    );
    if (!inviterRows[0]) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'Inviter is no longer an active owner of this project',
      );
    }

    const existingActive = await tx.query(
      `SELECT id
       FROM principals
       WHERE project_id = $1 AND github_user_id = $2 AND revoked_at IS NULL
       LIMIT 1`,
      [projectId, session.githubUserId],
    );
    if (existingActive[0]) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'You are already an active member of this project',
      );
    }

    const principalId = randomId(role === 'owner' ? 'own' : role === 'worker' ? 'wrk' : 'cls');
    const acceptedAt = new Date().toISOString();

    try {
      await tx.query(
        `INSERT INTO principals (project_id, id, role, github_user_id, github_login, closer_scope)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          projectId,
          principalId,
          role,
          session.githubUserId,
          normalizeGithubLogin(session.login),
          closerScope ? JSON.stringify(closerScope) : null,
        ],
      );
    } catch (error) {
      // Respect unique indexes (e.g. active owner/delegated_closer per GitHub user).
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('principals_active_closer_gh') || message.includes('duplicate key')) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'You already have an active principal that conflicts with this invite',
        );
      }
      throw error;
    }

    const updated = await tx.query(
      `UPDATE project_invites
       SET accepted_at = $3, accepted_principal_id = $4
       WHERE id = $1 AND project_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL
       RETURNING id`,
      [inviteId, projectId, acceptedAt, principalId],
    );
    if (!updated[0]) {
      // Should not happen because row is locked, but keep it defensive.
      throw new IntentMeansError('VALIDATION_ERROR', 'Invite is no longer pending');
    }

    if (role === 'owner') {
      await enqueuePrincipalPrs(tx, projectId, session.githubUserId);
    }

    await recordEvent(tx, {
      projectId,
      kind: 'admin_invite_accepted',
      refId: inviteId,
      principalId,
      payload: { github_user_id: session.githubUserId, role },
    });

    const invite: AdminInvite = {
      id: asString(row.id),
      project_id: projectId,
      github_login: asString(row.github_login),
      github_user_id: invitedGithubUserId,
      role,
      closer_scope: closerScope,
      invited_by: asString(row.invited_by),
      created_at: asIso(row.created_at),
      expires_at: asIso(row.expires_at),
      accepted_at: acceptedAt,
      accepted_principal_id: principalId,
      revoked_at: null,
      status: 'accepted',
    };
    const principal: AdminMember = {
      principal_id: principalId,
      project_id: projectId,
      role,
      github_user_id: session.githubUserId,
      github_login: normalizeGithubLogin(session.login),
      frozen_at: null,
      revoked_at: null,
      status: 'active',
    };
    return { invite, principal };
  });
}

export async function declineInvite(
  db: SqlClient,
  session: UiSessionUser,
  inviteId: string,
): Promise<AdminInvite> {
  return db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT id, project_id, github_login, github_user_id, role, closer_scope, invited_by, created_at, expires_at,
              accepted_at, accepted_principal_id, revoked_at
       FROM project_invites WHERE id = $1
       FOR UPDATE`,
      [inviteId],
    );
    const row = rows[0];
    if (!row) {
      throw new IntentMeansError('NOT_FOUND', 'Invite not found');
    }
    const invitedGithubUserId = asNumber(row.github_user_id);
    if (invitedGithubUserId !== session.githubUserId) {
      throw new IntentMeansError(
        'FORBIDDEN_ROLE',
        'This invite belongs to a different GitHub user',
      );
    }
    const status = inviteStatus(row);
    if (status !== 'pending') {
      throw new IntentMeansError('VALIDATION_ERROR', `Invite is ${status} and cannot be declined`);
    }
    const revokedAt = new Date().toISOString();
    const updated = await tx.query(
      `UPDATE project_invites
       SET revoked_at = $2
       WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
       RETURNING id`,
      [inviteId, revokedAt],
    );
    if (!updated[0]) {
      throw new IntentMeansError('VALIDATION_ERROR', 'Invite is no longer pending');
    }
    await recordEvent(tx, {
      projectId: asString(row.project_id),
      kind: 'admin_invite_declined',
      refId: inviteId,
      principalId: null,
      payload: {
        github_user_id: session.githubUserId,
        github_login: asString(row.github_login),
      },
    });
    return {
      id: asString(row.id),
      project_id: asString(row.project_id),
      github_login: asString(row.github_login),
      github_user_id: invitedGithubUserId,
      role: asString(row.role) as PrincipalRole,
      closer_scope: asCloserScopeOrNull(row.closer_scope),
      invited_by: asString(row.invited_by),
      created_at: asIso(row.created_at),
      expires_at: asIso(row.expires_at),
      accepted_at: asIsoOrNull(row.accepted_at),
      accepted_principal_id: asStringOrNull(row.accepted_principal_id),
      revoked_at: revokedAt,
      status: 'revoked',
    };
  });
}
