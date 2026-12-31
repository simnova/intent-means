import type { SqlClient } from '@intentmeans/db';
import {
  buildCapsule,
  type CapsuleRequest,
  DEFAULT_PROFILE,
  ENVIRONMENT_TIERS,
  type EnvironmentTier,
  type EvidenceByEnvironment,
  filesFingerprintSha256,
  filterRepoPrefixes,
  hashToken,
  INTENTMEANS_SKILL_MD,
  IntentMeansError,
  normalizePrefix,
  type PrincipalRole,
  parseAdvisoryList,
  parseConstraints,
  parseOutcomes,
  pathCoveredByPrefixes,
  pathTreeSha,
  prefixesOverlap,
  randomId,
  randomToken,
  safeEqual,
  validateProfile,
  type WorkflowMode,
} from '@intentmeans/kernel';
import {
  type AuthPrincipal,
  authenticateBearer,
  closerAllowsConstraint,
  closerAllowsSurface,
  requireOwner,
  requireRole,
} from './auth.js';
import { assertCloserScopeKnown } from './closer-scope.js';
import { confirmHumanVerdict, getConsoleState } from './console.js';
import { getDecision, mutateDecision, selectWinner } from './decisions.js';
import {
  archiveBoundedContext,
  archiveGlossaryTerm,
  listBoundedContexts,
  listGlossaryTerms,
  loadBoundedContexts,
  loadGlossaryTerms,
  upsertBoundedContext,
  upsertGlossaryTerm,
} from './domain-model.js';
import {
  enqueuePrincipalPrs,
  enqueueProjectPrs,
  enqueuePrsForClosedScopes,
  recordEvent,
} from './events.js';
import { loadRepoByGithubId, resolveHumanVerdictHeadSha } from './human-verdict-sha.js';
import {
  asIso,
  asIsoOrNull,
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
  rowDecision,
  rowIntent,
  rowProfile,
} from './json.js';
import { loadOperatingMeans, recordNote } from './notes.js';
import { loadOpenPullRequests } from './open-prs.js';
import {
  applyAgentPersona,
  listAgentPersonas,
  loadProjectPersonas,
  personaFromUnknown,
  registerAgentPersona,
} from './personas.js';
import { loadProjectRepoHealth, refreshDefaultBranchProtection } from './repo-health.js';
import { pathLookupFor, type Runtime } from './runtime.js';
import { getTastingFlight } from './tasting.js';

const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const RATE_LIMIT_CAPACITY = 20;
const RATE_LIMIT_REFILL_PER_SEC = 10;
const rateBuckets = new Map<string, { tokens: number; last: number }>();

function checkWorkerRateLimit(key: string): void {
  const now = Date.now();
  const bucket = rateBuckets.get(key) ?? { tokens: RATE_LIMIT_CAPACITY, last: now };
  const elapsed = (now - bucket.last) / 1000;
  bucket.tokens = Math.min(
    RATE_LIMIT_CAPACITY,
    bucket.tokens + elapsed * RATE_LIMIT_REFILL_PER_SEC,
  );
  bucket.last = now;
  if (bucket.tokens < 1) {
    rateBuckets.set(key, bucket);
    throw new IntentMeansError('RATE_LIMITED', 'rate limit exceeded');
  }
  bucket.tokens -= 1;
  rateBuckets.set(key, bucket);
}

const WORKER_MUTATION_TOOLS = new Set([
  'claim_branch_scope',
  'release_branch_scope',
  'record_evidence',
  'decision',
  'record_note',
]);

type Json = Record<string, unknown>;

function asObject(input: unknown): Json {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Request body must be an object');
  }
  return input as Json;
}

function requireString(body: Json, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} is required`);
  }
  return value;
}

function optionalString(body: Json, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a string`);
  }
  return value;
}

function requireNumber(body: Json, field: string): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a number`);
  }
  return value;
}

function requireRepoId(body: Json, field: string): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a positive integer`);
  }
  return value;
}

function parsePagination(body: Json): { limit: number; offset: number } {
  let limit = 50;
  let offset = 0;
  if (body.limit !== undefined && body.limit !== null) {
    if (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 0) {
      throw new IntentMeansError('VALIDATION_ERROR', 'limit must be a non-negative integer');
    }
    limit = body.limit;
  }
  if (body.offset !== undefined && body.offset !== null) {
    if (typeof body.offset !== 'number' || !Number.isInteger(body.offset) || body.offset < 0) {
      throw new IntentMeansError('VALIDATION_ERROR', 'offset must be a non-negative integer');
    }
    offset = body.offset;
  }
  if (limit > 200) {
    limit = 200;
  }
  return { limit, offset };
}

function optionalEnum(body: Json, field: string, allowed: readonly string[]): string | undefined {
  const value = optionalString(body, field);
  if (value !== undefined && !allowed.includes(value)) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} is invalid`);
  }
  return value;
}

async function loadProject(db: SqlClient, projectId: string) {
  const rows = await db.query('SELECT * FROM projects WHERE id = $1', [projectId]);
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown project');
  }
  return row;
}

async function loadCurrentIntent(db: SqlClient, projectId: string, intentVersion: number) {
  if (intentVersion === 0) {
    return {
      version: 0,
      purpose: '',
      end_state: '',
      outcomes: [],
      constraints: [],
      forbidden: [],
      unlocked: [],
    };
  }
  const rows = await db.query(
    'SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2',
    [projectId, intentVersion],
  );
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('NOT_FOUND', 'Intent version missing');
  }
  return rowIntent(row);
}

async function issueToken(
  db: SqlClient,
  projectId: string,
  principalId: string,
  issuedBy?: string | null,
): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
  await db.query(
    `INSERT INTO tokens (id, project_id, principal_id, token_hash, expires_at, issued_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomId('tok'), projectId, principalId, hashToken(token), expiresAt, issuedBy ?? null],
  );
  return { token, expiresAt };
}

async function createProject(
  runtime: Runtime,
  bodyUnknown: unknown,
  headers: Headers,
): Promise<unknown> {
  const body = asObject(bodyUnknown);
  if (runtime.config.requireOperatorSecret && !runtime.config.operatorSecret) {
    throw new IntentMeansError(
      'UNAUTHORIZED',
      'create_project is refused until INTENTMEANS_OPERATOR_SECRET is set',
    );
  }
  if (runtime.config.operatorSecret) {
    const provided = headers.get('x-operator-secret') ?? '';
    if (!safeEqual(provided, runtime.config.operatorSecret)) {
      throw new IntentMeansError('UNAUTHORIZED', 'Invalid operator secret');
    }
  }
  const oauth =
    headers.get('authorization')?.startsWith('Bearer ') === true
      ? headers.get('authorization')!.slice('Bearer '.length)
      : optionalString(body, 'github_oauth_token');
  if (!oauth) {
    throw new IntentMeansError('UNAUTHORIZED', 'GitHub OAuth token required');
  }
  const user = await runtime.github.getAuthenticatedUser(oauth);
  const name = requireString(body, 'name');
  const profile = body.profile === undefined ? DEFAULT_PROFILE : validateProfile(body.profile);
  const projectId = randomId('prj');
  const ownerId = randomId('own');
  await runtime.db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO projects (id, name, intent_version, profile) VALUES ($1, $2, 0, $3::jsonb)',
      [projectId, name, JSON.stringify(profile)],
    );
    await tx.query(
      `INSERT INTO principals (project_id, id, role, github_user_id) VALUES ($1, $2, 'owner', $3)`,
      [projectId, ownerId, user.id],
    );
  });
  const issued = await issueToken(runtime.db, projectId, ownerId, ownerId);
  await recordEvent(runtime.db, {
    projectId,
    kind: 'profile_updated',
    principalId: ownerId,
    payload: { bootstrap: true },
  });
  return {
    project_id: projectId,
    owner_principal_id: ownerId,
    token: issued.token,
    expires_at: issued.expiresAt,
    skill_md: INTENTMEANS_SKILL_MD,
  };
}

async function upsertProfile(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const hasProfile = body.profile !== undefined;
  const hasClaimsFlag = body.branch_claims_enabled !== undefined;
  if (!hasProfile && !hasClaimsFlag) {
    // Preserve the previous behaviour: a profile is required unless the
    // caller is only toggling branch claims.
    validateProfile(body.profile);
  }
  if (hasClaimsFlag && typeof body.branch_claims_enabled !== 'boolean') {
    throw new IntentMeansError('VALIDATION_ERROR', 'branch_claims_enabled must be a boolean');
  }
  const validatedProfile = hasProfile ? validateProfile(body.profile) : undefined;

  return runtime.db.transaction(async (tx) => {
    const locked = await tx.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      principal.projectId,
    ]);
    const project = locked[0];
    if (!project) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown project');
    }

    if (validatedProfile !== undefined) {
      const nextSurfaceIds = new Set(validatedProfile.surfaces.map((surface) => surface.id));
      const intentVersion = asNumber(project.intent_version);
      const missing = new Map<string, string[]>();

      const addMissing = (surfaceId: string, usedBy: string) => {
        if (nextSurfaceIds.has(surfaceId)) return;
        const users = missing.get(surfaceId) ?? [];
        users.push(usedBy);
        missing.set(surfaceId, users);
      };

      if (intentVersion > 0) {
        const intent = await loadCurrentIntent(tx, principal.projectId, intentVersion);
        for (const outcome of intent.outcomes) {
          if (typeof outcome.surface === 'string' && outcome.surface.length > 0) {
            addMissing(outcome.surface, `outcome ${outcome.id}`);
          }
        }
        for (const constraint of intent.constraints) {
          if (typeof constraint.surface === 'string' && constraint.surface.length > 0) {
            addMissing(constraint.surface, `constraint ${constraint.id}`);
          }
        }
      }

      const blockingDecisions = await tx.query(
        `SELECT id, surface FROM decisions
         WHERE project_id = $1 AND status IN ('open', 'awaiting_real_surface', 'revisit_flagged')`,
        [principal.projectId],
      );
      for (const row of blockingDecisions) {
        addMissing(asString(row.surface), `decision ${asString(row.id)}`);
      }

      if (missing.size > 0) {
        const details = [...missing.entries()]
          .map(([surfaceId, users]) => `${surfaceId} (used by ${users.join(', ')})`)
          .join('; ');
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `profile removes surface(s) still in use: ${details}`,
        );
      }

      await tx.query('UPDATE projects SET profile = $2::jsonb WHERE id = $1', [
        principal.projectId,
        JSON.stringify(validatedProfile),
      ]);
    }

    if (hasClaimsFlag) {
      // Owner-only (requireOwner above). Note: re-seeding a project resets
      // branch_claims_enabled to the seed default; enable claims again after
      // any re-seed that should keep them on.
      await tx.query('UPDATE projects SET branch_claims_enabled = $2 WHERE id = $1', [
        principal.projectId,
        body.branch_claims_enabled,
      ]);
    }
    if (validatedProfile !== undefined) {
      await enqueueProjectPrs(tx, principal.projectId);
    }
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'profile_updated',
      principalId: principal.principalId,
    });
    const rows = await tx.query('SELECT branch_claims_enabled FROM projects WHERE id = $1', [
      principal.projectId,
    ]);
    return {
      ...(validatedProfile !== undefined ? { profile: validatedProfile } : {}),
      branch_claims_enabled: rows[0]?.branch_claims_enabled !== false,
    };
  });
}

async function registerRepo(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const githubRepoId = requireRepoId(body, 'github_repo_id');
  const installationId = requireNumber(body, 'installation_id');
  const oauth = requireString(body, 'github_oauth_token');
  const requestedWorkflowMode = optionalEnum(body, 'workflow_mode', ['pr_gated', 'trunk_direct']) as
    | WorkflowMode
    | undefined;
  const user = await runtime.github.getAuthenticatedUser(oauth);
  if (principal.githubUserId === null || user.id !== principal.githubUserId) {
    throw new IntentMeansError('FORBIDDEN_ROLE', 'OAuth user must match owner principal');
  }
  if (!(await runtime.github.userIsAdmin(oauth, githubRepoId))) {
    throw new IntentMeansError(
      'GITHUB_ADMIN_REQUIRED',
      'Owner must be a GitHub admin of the repository',
    );
  }
  if (!(await runtime.github.installationOwnsRepo(installationId, githubRepoId))) {
    throw new IntentMeansError('VALIDATION_ERROR', 'installation_id does not own github_repo_id');
  }
  const repo = await runtime.github.getRepo(oauth, githubRepoId);
  const existing = await runtime.db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2`,
    [principal.projectId, githubRepoId],
  );
  if (existing[0] && asIsoOrNull(existing[0].archived_at) === null) {
    const oldDefaultBranch = asString(existing[0].default_branch);
    const currentWorkflowMode: WorkflowMode =
      asString(existing[0].workflow_mode ?? 'pr_gated') === 'trunk_direct'
        ? 'trunk_direct'
        : 'pr_gated';
    const nextWorkflowMode: WorkflowMode = requestedWorkflowMode ?? currentWorkflowMode;
    if (
      nextWorkflowMode === 'trunk_direct' &&
      requestedWorkflowMode === 'trunk_direct' &&
      asString(existing[0].enforcement_status) !== 'notify_only'
    ) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'Cannot move repo to trunk_direct while enforcement_status is not notify_only; set_enforcement_status to notify_only first',
      );
    }
    await runtime.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE project_repos
         SET installation_id = $3, repo_full_name = $4, default_branch = $5, workflow_mode = $6
         WHERE project_id = $1 AND github_repo_id = $2`,
        [
          principal.projectId,
          githubRepoId,
          installationId,
          repo.full_name,
          repo.default_branch,
          nextWorkflowMode,
        ],
      );
      if (oldDefaultBranch !== repo.default_branch) {
        // The new default branch has no CI evidence yet: reset the old
        // branch's recorded health instead of presenting it as the new
        // branch's health.
        await tx.query(
          `UPDATE project_repos
           SET ci_health_status = 'unknown',
               ci_last_green_sha = NULL,
               ci_last_checked_sha = NULL,
               ci_last_checked_commit_at = NULL,
               default_branch_tip_sha = NULL,
               ci_health_updated_at = NULL,
               ci_consecutive_red_count = 0,
               ci_prior_green_sha = NULL,
               ci_prior_red_count = NULL,
               ci_failing_checks = '[]'::jsonb
           WHERE project_id = $1 AND github_repo_id = $2`,
          [principal.projectId, githubRepoId],
        );
        await tx.query(
          `UPDATE pr_evaluations
           SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
           WHERE project_id = $1 AND pr_state = 'open'
             AND base_branch IN ($2, $3)`,
          [principal.projectId, oldDefaultBranch, repo.default_branch],
        );
      }
    });
    const refreshed = await runtime.db.query(
      `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2`,
      [principal.projectId, githubRepoId],
    );
    await refreshDefaultBranchProtection(runtime.db, runtime.github, refreshed[0]!);
    if (nextWorkflowMode !== currentWorkflowMode) {
      await recordEvent(runtime.db, {
        projectId: principal.projectId,
        kind: 'workflow_mode_changed',
        principalId: principal.principalId,
        payload: { github_repo_id: githubRepoId, from: currentWorkflowMode, to: nextWorkflowMode },
      });
    }
    const openPrs = await loadOpenPullRequests(runtime, refreshed[0]!);
    const health = (await loadProjectRepoHealth(runtime.db, principal.projectId, githubRepoId))[0];
    return {
      github_repo_id: githubRepoId,
      repo_full_name: repo.full_name,
      default_branch: repo.default_branch,
      open_prs: openPrs,
      enforcement_status: asString(existing[0].enforcement_status),
      workflow_mode: health?.workflow_mode ?? nextWorkflowMode,
      default_branch_protection: health?.default_branch_protection,
      default_branch_ci: health?.default_branch_ci,
    };
  }
  const taken = await runtime.db.query(
    `SELECT project_id FROM project_repos WHERE github_repo_id = $1 AND archived_at IS NULL`,
    [githubRepoId],
  );
  if (taken[0] && asString(taken[0].project_id) !== principal.projectId) {
    throw new IntentMeansError(
      'REPO_ALREADY_REGISTERED',
      'Repository is registered to another project',
    );
  }
  const attachWorkflowMode: WorkflowMode = requestedWorkflowMode ?? 'pr_gated';
  if (existing[0]) {
    // Re-activation starts from a clean slate: CI evidence recorded before
    // the repo was unregistered must not come back as current health.
    await runtime.db.query(
      `UPDATE project_repos
       SET archived_at = NULL, installation_id = $3, repo_full_name = $4, default_branch = $5, enforcement_status = 'notify_only', workflow_mode = $6,
           ci_health_status = 'unknown',
           ci_last_green_sha = NULL,
           ci_last_checked_sha = NULL,
           ci_last_checked_commit_at = NULL,
           default_branch_tip_sha = NULL,
           ci_health_updated_at = NULL,
           ci_consecutive_red_count = 0,
           ci_prior_green_sha = NULL,
           ci_prior_red_count = NULL,
           ci_failing_checks = '[]'::jsonb
       WHERE project_id = $1 AND github_repo_id = $2`,
      [
        principal.projectId,
        githubRepoId,
        installationId,
        repo.full_name,
        repo.default_branch,
        attachWorkflowMode,
      ],
    );
    // Re-home evaluation rows to this project and reset check/exception state.
    await runtime.db.query(
      `UPDATE pr_evaluations
       SET project_id = $1, scope_status = NULL, proof_status = NULL, check_run_id = NULL,
           check_run_head_sha = NULL, exception_id = NULL, publish_pending = false,
           needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
       WHERE github_repo_id = $2`,
      [principal.projectId, githubRepoId],
    );
    await runtime.db.query(
      `UPDATE merge_group_evaluations
       SET project_id = $1, proof_status = NULL, check_run_id = NULL,
           check_run_head_sha = NULL, publish_pending = false,
           needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
       WHERE github_repo_id = $2`,
      [principal.projectId, githubRepoId],
    );
    await runtime.db.query(
      `UPDATE branch_scopes SET closed_at = now()
       WHERE github_repo_id = $1 AND project_id <> $2 AND closed_at IS NULL`,
      [githubRepoId, principal.projectId],
    );
  } else {
    await runtime.db.query(
      `INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch, workflow_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomId('repo'),
        principal.projectId,
        githubRepoId,
        installationId,
        repo.full_name,
        repo.default_branch,
        attachWorkflowMode,
      ],
    );
  }
  const stored = await runtime.db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
    [principal.projectId, githubRepoId],
  );
  // Re-home any evaluation rows left by a previous project and reset check/exception state.
  await runtime.db.query(
    `UPDATE pr_evaluations
     SET project_id = $1, scope_status = NULL, proof_status = NULL, check_run_id = NULL,
         check_run_head_sha = NULL, exception_id = NULL, publish_pending = false,
         needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
     WHERE github_repo_id = $2`,
    [principal.projectId, githubRepoId],
  );
  await runtime.db.query(
    `UPDATE merge_group_evaluations
     SET project_id = $1, proof_status = NULL, check_run_id = NULL,
         check_run_head_sha = NULL, publish_pending = false,
         needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
     WHERE github_repo_id = $2`,
    [principal.projectId, githubRepoId],
  );
  if (stored[0]) {
    await refreshDefaultBranchProtection(runtime.db, runtime.github, stored[0]);
  }
  const openPrs = stored[0] ? await loadOpenPullRequests(runtime, stored[0]) : undefined;
  const health = (await loadProjectRepoHealth(runtime.db, principal.projectId, githubRepoId))[0];
  return {
    github_repo_id: githubRepoId,
    repo_full_name: repo.full_name,
    default_branch: repo.default_branch,
    open_prs: openPrs,
    enforcement_status: 'notify_only',
    workflow_mode: health?.workflow_mode ?? attachWorkflowMode,
    default_branch_protection: health?.default_branch_protection,
    default_branch_ci: health?.default_branch_ci,
  };
}

async function unregisterRepo(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const githubRepoId = requireRepoId(body, 'github_repo_id');
  return runtime.db.transaction(async (tx) => {
    await loadRepoByGithubId(tx, principal.projectId, githubRepoId);
    const openScopes = await tx.query(
      `SELECT id FROM branch_scopes WHERE project_id = $1 AND github_repo_id = $2 AND closed_at IS NULL`,
      [principal.projectId, githubRepoId],
    );
    const openPrs = await tx.query(
      `SELECT pr_number FROM pr_evaluations WHERE project_id = $1 AND github_repo_id = $2 AND pr_state = 'open'`,
      [principal.projectId, githubRepoId],
    );
    if (openScopes.length > 0 || openPrs.length > 0) {
      throw new IntentMeansError(
        'OPEN_SCOPES_EXIST',
        'Cannot unregister a repo with open scopes or PRs',
      );
    }
    await tx.query(`DELETE FROM pr_evaluations WHERE project_id = $1 AND github_repo_id = $2`, [
      principal.projectId,
      githubRepoId,
    ]);
    await tx.query(
      `DELETE FROM merge_group_evaluations WHERE project_id = $1 AND github_repo_id = $2`,
      [principal.projectId, githubRepoId],
    );
    await tx.query(
      `UPDATE project_repos SET archived_at = now() WHERE project_id = $1 AND github_repo_id = $2`,
      [principal.projectId, githubRepoId],
    );
    return { github_repo_id: githubRepoId, archived: true };
  });
}

async function setEnforcementStatus(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const status = requireString(body, 'enforcement_status');
  if (status !== 'notify_only' && status !== 'enforced') {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'enforcement_status must be notify_only or enforced',
    );
  }
  let githubRepoId: number | undefined;
  if (body.github_repo_id !== undefined) {
    if (body.github_repo_id === null) {
      throw new IntentMeansError('VALIDATION_ERROR', 'github_repo_id must be a number');
    }
    if (
      typeof body.github_repo_id !== 'number' ||
      !Number.isSafeInteger(body.github_repo_id) ||
      body.github_repo_id <= 0
    ) {
      throw new IntentMeansError('VALIDATION_ERROR', 'github_repo_id must be a positive integer');
    }
    githubRepoId = body.github_repo_id;
  }
  const repos = await runtime.db.query(
    githubRepoId === undefined
      ? `SELECT * FROM project_repos WHERE project_id = $1 AND archived_at IS NULL`
      : `SELECT * FROM project_repos WHERE project_id = $1 AND archived_at IS NULL AND github_repo_id = $2`,
    githubRepoId === undefined ? [principal.projectId] : [principal.projectId, githubRepoId],
  );
  if (githubRepoId !== undefined && repos.length === 0) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown repo');
  }
  if (status === 'enforced') {
    const trunkDirect = repos.filter(
      (repo) => asString(repo.workflow_mode ?? 'pr_gated') === 'trunk_direct',
    );
    if (trunkDirect.length > 0) {
      const names = trunkDirect
        .map((repo) => `${asString(repo.repo_full_name)} (${asNumber(repo.github_repo_id)})`)
        .join(', ');
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `Cannot set enforcement_status to enforced for trunk_direct repositories: ${names}. Enforcement relies on PR protection; change workflow_mode to pr_gated or keep notify_only.`,
      );
    }
    const unprotected: string[] = [];
    for (const repo of repos) {
      const protection = await refreshDefaultBranchProtection(runtime.db, runtime.github, repo);
      if (protection.status !== 'protected') {
        unprotected.push(
          `${asString(repo.repo_full_name)} (${asString(repo.default_branch)}): ${protection.status}. ${protection.reasons.join(' ')} Enable branch protection or an active ruleset that requires pull requests on the default branch, then retry set_enforcement_status.`,
        );
      }
    }
    if (unprotected.length > 0) {
      throw new IntentMeansError('DEFAULT_BRANCH_UNPROTECTED', unprotected.join(' | '));
    }
    const appId = Number(runtime.config.githubAppId ?? '0');
    const failures: string[] = [];
    for (const repo of repos) {
      const audit = await runtime.github.auditBranchProtection(
        asNumber(repo.installation_id),
        asString(repo.repo_full_name),
        asString(repo.default_branch),
        appId,
      );
      if (!audit.ok) {
        failures.push(`${asString(repo.repo_full_name)}: ${audit.reasons.join('; ')}`);
      }
    }
    if (failures.length > 0) {
      throw new IntentMeansError('AUDIT_FAILED', failures.join(' | '));
    }
  }
  await runtime.db.transaction(async (tx) => {
    for (const repo of repos) {
      await tx.query(
        `UPDATE project_repos SET enforcement_status = $3 WHERE project_id = $1 AND github_repo_id = $2`,
        [principal.projectId, asNumber(repo.github_repo_id), status],
      );
    }
    await enqueueProjectPrs(tx, principal.projectId);
  });
  await recordEvent(runtime.db, {
    projectId: principal.projectId,
    kind: 'enforcement_changed',
    principalId: principal.principalId,
    payload: { enforcement_status: status },
  });
  return {
    enforcement_status: status,
    repos: await loadProjectRepoHealth(runtime.db, principal.projectId, githubRepoId),
  };
}

async function getRepoStatus(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown ?? {});
  let githubRepoId: number | undefined;
  if (body.github_repo_id !== undefined) {
    if (body.github_repo_id === null) {
      throw new IntentMeansError('VALIDATION_ERROR', 'github_repo_id must be a number');
    }
    if (
      typeof body.github_repo_id !== 'number' ||
      !Number.isSafeInteger(body.github_repo_id) ||
      body.github_repo_id <= 0
    ) {
      throw new IntentMeansError('VALIDATION_ERROR', 'github_repo_id must be a positive integer');
    }
    githubRepoId = body.github_repo_id;
  }
  const refresh = body.refresh !== false;
  const rows = await runtime.db.query(
    githubRepoId === undefined
      ? `SELECT * FROM project_repos WHERE project_id = $1 AND archived_at IS NULL`
      : `SELECT * FROM project_repos WHERE project_id = $1 AND archived_at IS NULL AND github_repo_id = $2`,
    githubRepoId === undefined ? [principal.projectId] : [principal.projectId, githubRepoId],
  );
  if (githubRepoId !== undefined && rows.length === 0) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown repo');
  }
  if (refresh) {
    for (const repo of rows) {
      await refreshDefaultBranchProtection(runtime.db, runtime.github, repo);
    }
  }
  return {
    repos: await loadProjectRepoHealth(runtime.db, principal.projectId, githubRepoId),
  };
}

async function createPrincipal(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const role = requireString(body, 'role') as PrincipalRole;
  if (role !== 'owner' && role !== 'worker' && role !== 'delegated_closer') {
    throw new IntentMeansError('VALIDATION_ERROR', 'Invalid role');
  }
  let githubUserId: number | null = null;
  if (body.github_user_id !== undefined && body.github_user_id !== null) {
    githubUserId = requireNumber(body, 'github_user_id');
  }
  if ((role === 'owner' || role === 'delegated_closer') && githubUserId === null) {
    throw new IntentMeansError('VALIDATION_ERROR', 'github_user_id is required for this role');
  }
  let closerScope: { constraint_ids: string[]; surfaces: string[] } | null = null;
  if (role === 'delegated_closer') {
    const raw = body.closer_scope;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'closer_scope is required for delegated_closer',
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
    closerScope = {
      constraint_ids: scope.constraint_ids as string[],
      surfaces: scope.surfaces as string[],
    };
  }
  const principalId = randomId(
    role === 'owner' ? 'own' : role === 'delegated_closer' ? 'cls' : 'wrk',
  );
  return runtime.db.transaction(async (tx) => {
    if (closerScope) {
      await assertCloserScopeKnown(tx, principal.projectId, closerScope, {
        skipConstraintCheckWhenIntentVersionZero: true,
      });
    }
    // The unique index decides, so two simultaneous requests cannot both pass.
    const inserted = await tx.query(
      `INSERT INTO principals (project_id, id, role, github_user_id, closer_scope) VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (project_id, github_user_id)
         WHERE role IN ('owner', 'delegated_closer') AND revoked_at IS NULL
       DO NOTHING RETURNING id`,
      [
        principal.projectId,
        principalId,
        role,
        githubUserId,
        closerScope ? JSON.stringify(closerScope) : null,
      ],
    );
    if (inserted.length === 0) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'GitHub user already has an active owner or delegated_closer principal in this project',
      );
    }
    const issued =
      body.issue_token === false
        ? null
        : await issueToken(tx, principal.projectId, principalId, principal.principalId);
    if (role === 'owner' && githubUserId !== null) {
      await enqueuePrincipalPrs(tx, principal.projectId, githubUserId);
    }
    return {
      principal_id: principalId,
      token: issued?.token,
      expires_at: issued?.expiresAt,
    };
  });
}

async function revokePrincipal(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const principalId = requireString(body, 'principal_id');
  return runtime.db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT role, github_user_id FROM principals WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL`,
      [principal.projectId, principalId],
    );
    const row = rows[0];
    if (!row) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown principal');
    }
    const role = asString(row.role) as PrincipalRole;
    if (role === 'owner') {
      // Lock active owner rows so concurrent revocations cannot remove the last owner.
      const owners = await tx.query(
        `SELECT id FROM principals
         WHERE project_id = $1 AND role = 'owner' AND revoked_at IS NULL
         FOR UPDATE`,
        [principal.projectId],
      );
      if (owners.length <= 1) {
        throw new IntentMeansError('VALIDATION_ERROR', 'Cannot revoke the last active owner');
      }
    }
    await tx.query(
      `UPDATE principals SET revoked_at = now() WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL`,
      [principal.projectId, principalId],
    );
    await tx.query(
      `UPDATE tokens SET revoked_at = now() WHERE project_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
      [principal.projectId, principalId],
    );
    // Revoke pending invites created by the removed principal (same rule as revokeMember).
    await tx.query(
      `UPDATE project_invites SET revoked_at = now()
       WHERE project_id = $1 AND invited_by = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [principal.projectId, principalId],
    );
    const closedScopes = await tx.query(
      `UPDATE branch_scopes SET closed_at = now(), closed_by_pr = NULL
       WHERE project_id = $1 AND holder_id = $2 AND closed_at IS NULL
       RETURNING github_repo_id, branch`,
      [principal.projectId, principalId],
    );
    await enqueuePrsForClosedScopes(
      tx,
      principal.projectId,
      closedScopes.map((scope) => ({
        github_repo_id: scope.github_repo_id as number | string,
        branch: asString(scope.branch),
      })),
    );
    const revokedGithubUserId = asNumberOrNull(row.github_user_id);
    if (revokedGithubUserId !== null) {
      await enqueuePrincipalPrs(tx, principal.projectId, revokedGithubUserId);
    }
    return { principal_id: principalId, revoked: true };
  });
}

async function issueTokenTool(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const principalId = requireString(body, 'principal_id');
  const rows = await runtime.db.query(
    `SELECT id FROM principals WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL`,
    [principal.projectId, principalId],
  );
  if (!rows[0]) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown principal');
  }
  const issued = await issueToken(
    runtime.db,
    principal.projectId,
    principalId,
    principal.principalId,
  );
  return { principal_id: principalId, token: issued.token, expires_at: issued.expiresAt };
}

async function revokeToken(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const tokenId = requireString(body, 'token_id');
  const updated = await runtime.db.query(
    `UPDATE tokens SET revoked_at = now()
     WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL
     RETURNING id`,
    [principal.projectId, tokenId],
  );
  if (!updated[0]) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown token');
  }
  return { token_id: tokenId, revoked: true };
}

async function upsertIntent(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const expected = requireNumber(body, 'expected_intent_version');
  const purpose = requireString(body, 'purpose');
  const endState = requireString(body, 'end_state');
  const project = await loadProject(runtime.db, principal.projectId);
  const profile = rowProfile(project);
  const currentVersion = asNumber(project.intent_version);
  if (currentVersion !== expected) {
    throw new IntentMeansError('VERSION_CONFLICT', 'expected_intent_version does not match');
  }
  const outcomes = parseOutcomes(body.outcomes, profile);
  const constraints = parseConstraints(body.constraints, profile);
  const forbidden = parseAdvisoryList(body.forbidden ?? [], 'forbidden', 25);
  const unlocked = parseAdvisoryList(body.unlocked ?? [], 'unlocked', 25);
  if (currentVersion > 0) {
    const previous = await loadCurrentIntent(runtime.db, principal.projectId, currentVersion);
    const nextIds = new Set(outcomes.map((outcome) => outcome.id));
    for (const outcome of previous.outcomes) {
      const retiredOrRemoved =
        !nextIds.has(outcome.id) ||
        outcomes.find((item) => item.id === outcome.id)?.status === 'retired';
      if (retiredOrRemoved) {
        const decisions = await runtime.db.query(
          `SELECT id FROM decisions WHERE project_id = $1 AND outcome_id = $2 AND status <> 'retired'`,
          [principal.projectId, outcome.id],
        );
        if (decisions.length > 0) {
          throw new IntentMeansError(
            'VERSION_CONFLICT',
            `Cannot retire outcome ${outcome.id} referenced by Decisions`,
          );
        }
      }
    }
  }
  const nextVersion = currentVersion + 1;
  await runtime.db.transaction(async (tx) => {
    const locked = await tx.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      principal.projectId,
    ]);
    const lockedProject = locked[0];
    if (!lockedProject) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown project');
    }
    const lockedVersion = asNumber(lockedProject.intent_version);
    if (lockedVersion !== expected) {
      throw new IntentMeansError('VERSION_CONFLICT', 'expected_intent_version does not match');
    }
    if (lockedVersion > 0) {
      const previousIntent = await loadCurrentIntent(tx, principal.projectId, lockedVersion);
      const nextConstraintIds = new Set(constraints.map((constraint) => constraint.id));
      const removedConstraintIds = previousIntent.constraints
        .filter((constraint) => !nextConstraintIds.has(constraint.id))
        .map((constraint) => constraint.id);
      if (removedConstraintIds.length > 0) {
        const decisions = await tx.query(
          `SELECT id, constraint_ids FROM decisions
           WHERE project_id = $1 AND status <> 'retired'`,
          [principal.projectId],
        );
        const conflicts: string[] = [];
        for (const constraintId of removedConstraintIds) {
          const decisionIds = decisions
            .filter((row) => {
              const ids = row.constraint_ids;
              return Array.isArray(ids) && ids.includes(constraintId);
            })
            .map((row) => asString(row.id));
          if (decisionIds.length > 0) {
            conflicts.push(`${constraintId} (used by Decisions: ${decisionIds.join(', ')})`);
          }
        }
        if (conflicts.length > 0) {
          throw new IntentMeansError(
            'VERSION_CONFLICT',
            `Cannot remove constraint(s) referenced by live Decisions: ${conflicts.join('; ')}`,
          );
        }
      }
    }
    const cas = await tx.query(
      `UPDATE projects SET intent_version = $2 WHERE id = $1 AND intent_version = $3 RETURNING intent_version`,
      [principal.projectId, nextVersion, expected],
    );
    if (cas.length === 0) {
      throw new IntentMeansError('VERSION_CONFLICT', 'intent_version CAS failed');
    }
    await tx.query(
      `INSERT INTO intent_versions (project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9)`,
      [
        principal.projectId,
        nextVersion,
        purpose,
        endState,
        JSON.stringify(outcomes),
        JSON.stringify(constraints),
        JSON.stringify(forbidden),
        JSON.stringify(unlocked),
        principal.principalId,
      ],
    );
    await enqueueProjectPrs(tx, principal.projectId);
  });
  await recordEvent(runtime.db, {
    projectId: principal.projectId,
    kind: 'intent_updated',
    principalId: principal.principalId,
    payload: { intent_version: nextVersion },
  });
  return {
    intent_version: nextVersion,
    definition_hashes: {
      outcomes: Object.fromEntries(
        outcomes.map((outcome) => [outcome.id, outcome.definition_sha256]),
      ),
      constraints: Object.fromEntries(
        constraints.map((constraint) => [constraint.id, constraint.definition_sha256]),
      ),
    },
  };
}

async function getIntentContext(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown ?? {});
  const project = await loadProject(runtime.db, principal.projectId);
  const intent = await loadCurrentIntent(
    runtime.db,
    principal.projectId,
    asNumber(project.intent_version),
  );
  let githubRepoId: number | undefined;
  if (body.github_repo_id !== undefined) {
    githubRepoId = requireRepoId(body, 'github_repo_id');
    const repoRows = await runtime.db.query(
      `SELECT github_repo_id FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
      [principal.projectId, githubRepoId],
    );
    if (!repoRows[0]) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown repo');
    }
  }
  if (!githubRepoId && typeof body.repo_full_name === 'string') {
    const repos = await runtime.db.query(
      `SELECT github_repo_id FROM project_repos WHERE project_id = $1 AND repo_full_name = $2 AND archived_at IS NULL`,
      [principal.projectId, body.repo_full_name],
    );
    if (!repos[0]) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown repo');
    }
    githubRepoId = asNumber(repos[0].github_repo_id);
  }
  const [
    exceptions,
    scopes,
    decisions,
    repoHealth,
    boundedContexts,
    glossaryTerms,
    evidenceEnvironmentRows,
  ] = await Promise.all([
    runtime.db.query(
      `SELECT id, github_repo_id, scope_type, scope_value, expires_at
         FROM exceptions
         WHERE project_id = $1 AND revoked_at IS NULL AND expires_at > now()
         ORDER BY expires_at ASC`,
      [principal.projectId],
    ),
    runtime.db.query(
      `SELECT github_repo_id, branch, holder_id, outcome_id, paths, advisory_paths,
                external_ref, claimed_at, expires_at, base_sha, host
         FROM branch_scopes WHERE project_id = $1 AND closed_at IS NULL`,
      [principal.projectId],
    ),
    runtime.db.query(`SELECT * FROM decisions WHERE project_id = $1`, [principal.projectId]),
    loadProjectRepoHealth(runtime.db, principal.projectId, githubRepoId),
    loadBoundedContexts(runtime.db, principal.projectId),
    loadGlossaryTerms(runtime.db, principal.projectId),
    runtime.db.query(
      `SELECT environment_tier,
                COUNT(*) FILTER (WHERE result = 'pass')::int AS pass,
                COUNT(*) FILTER (WHERE result = 'fail')::int AS fail,
                COUNT(*) FILTER (WHERE result = 'partial')::int AS partial,
                COUNT(*) FILTER (WHERE result = 'info')::int AS info
         FROM evidence
         WHERE project_id = $1 AND environment_tier IS NOT NULL
         GROUP BY environment_tier`,
      [principal.projectId],
    ),
  ]);
  const request: CapsuleRequest = {};
  if (githubRepoId !== undefined) request.github_repo_id = githubRepoId;
  if (typeof body.repo_full_name === 'string') request.repo_full_name = body.repo_full_name;
  if (Array.isArray(body.paths))
    request.paths = body.paths.filter((entry): entry is string => typeof entry === 'string');
  if (Array.isArray(body.outcome_ids)) {
    request.outcome_ids = body.outcome_ids.filter(
      (entry): entry is string => typeof entry === 'string',
    );
  }
  if (typeof body.include_rationale === 'boolean')
    request.include_rationale = body.include_rationale;
  if (typeof body.include_all_matched === 'boolean')
    request.include_all_matched = body.include_all_matched;
  if (typeof body.include_all_decisions === 'boolean')
    request.include_all_decisions = body.include_all_decisions;
  if (typeof body.include_all_outcomes === 'boolean')
    request.include_all_outcomes = body.include_all_outcomes;
  if (typeof body.surface === 'string') request.surface = body.surface;
  if (typeof body.include_session === 'boolean') request.include_session = body.include_session;
  if (body.context_keys !== undefined) {
    if (
      !Array.isArray(body.context_keys) ||
      body.context_keys.some((entry) => typeof entry !== 'string')
    ) {
      throw new IntentMeansError('VALIDATION_ERROR', 'context_keys must be a string array');
    }
    request.context_keys = [...body.context_keys];
  }
  // The viewer always comes from the authenticated token; any
  // viewer_principal_id in the request body is ignored.
  request.viewer_principal_id = principal.principalId;
  const nowIso = new Date().toISOString();
  request.now = nowIso;
  const operatingMeans = await loadOperatingMeans(runtime.db, principal.projectId, nowIso);
  const evidenceEnvironments: EvidenceByEnvironment = {};
  for (const row of evidenceEnvironmentRows) {
    const tier = asString(row.environment_tier);
    if (!(ENVIRONMENT_TIERS as readonly string[]).includes(tier)) {
      continue;
    }
    evidenceEnvironments[tier as EnvironmentTier] = {
      pass: asNumber(row.pass ?? 0),
      fail: asNumber(row.fail ?? 0),
      partial: asNumber(row.partial ?? 0),
      info: asNumber(row.info ?? 0),
    };
  }
  const capsule = buildCapsule({
    request,
    intent,
    exceptions: exceptions.map((row) => ({
      id: asString(row.id),
      github_repo_id: asNumberOrNull(row.github_repo_id),
      scope_type: asString(row.scope_type),
      scope_value: asJson(row.scope_value),
      expires_at: asIso(row.expires_at),
    })),
    branchScopes: scopes.map((row) => ({
      github_repo_id: asNumber(row.github_repo_id),
      branch: asString(row.branch),
      holder_id: asString(row.holder_id),
      outcome_id: asString(row.outcome_id),
      paths: asJson<string[]>(row.paths),
      advisory_paths: asJson<string[]>(row.advisory_paths ?? []),
      external_ref: asStringOrNull(row.external_ref),
      claimed_at: asIsoOrNull(row.claimed_at),
      expires_at: asIsoOrNull(row.expires_at),
      base_sha: asStringOrNull(row.base_sha),
      host: asStringOrNull(row.host),
    })),
    decisions: decisions.map((row) => rowDecision(row)),
    repos: repoHealth,
    boundedContexts,
    glossaryTerms,
    evidenceEnvironments,
    operatingMeans,
    now: nowIso,
  });
  if (typeof body.if_none_match === 'string' && body.if_none_match === capsule.etag) {
    return { not_modified: true, etag: capsule.etag };
  }
  return capsule;
}

function parsePaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new IntentMeansError('VALIDATION_ERROR', 'paths must be a string array');
  }
  return value.map((entry) => {
    const normalized = normalizePrefix(entry);
    if (normalized.length > 512) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'paths entries must be 512 characters or fewer',
      );
    }
    return normalized;
  });
}

/**
 * Advisory paths are coordination-only: they may fall outside the outcome's
 * watch paths, must not be the repo root, and never affect the scope gate.
 */
function parseAdvisoryPaths(value: unknown): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new IntentMeansError('VALIDATION_ERROR', 'advisory_paths must be a string array');
  }
  if (value.length > 100) {
    throw new IntentMeansError('VALIDATION_ERROR', 'advisory_paths accepts at most 100 entries');
  }
  return value.map((entry) => {
    const normalized = normalizePrefix(entry);
    if (normalized.length > 512) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'advisory_paths entries must be 512 characters or fewer',
      );
    }
    if (normalized === '') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'advisory_paths must not include the repo root',
      );
    }
    return normalized;
  });
}

function parseOptionalIsoField(body: Json, field: string): string | null {
  const value = optionalString(body, field);
  if (value === undefined) {
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be an ISO timestamp`);
  }
  return parsed.toISOString();
}

function parseOptionalShortString(body: Json, field: string): string | null {
  const value = optionalString(body, field);
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a non-empty string`);
  }
  return trimmed;
}

/** Coordination fields reach other agents' capsules, so keep them short and structured. */
function parseBaseSha(body: Json): string | null {
  const value = parseOptionalShortString(body, 'base_sha');
  if (value !== null && !/^[0-9a-fA-F]{7,64}$/u.test(value)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'base_sha must be a hex string');
  }
  return value;
}

function parseHostSlug(body: Json): string | null {
  const value = parseOptionalShortString(body, 'host');
  if (value !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'host must be a simple slug');
  }
  return value;
}

function parseExternalRef(body: Json): string | undefined {
  const value = optionalString(body, 'external_ref');
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'external_ref must be a non-empty string of 128 characters or fewer',
    );
  }
  return trimmed;
}

function sharedPathsBetween(mine: string[], theirs: string[]): string[] {
  const shared: string[] = [];
  for (const left of mine) {
    for (const right of theirs) {
      if (!prefixesOverlap(left, right)) {
        continue;
      }
      const strip = (value: string): string => (value.endsWith('/') ? value.slice(0, -1) : value);
      const candidate = strip(left).length >= strip(right).length ? left : right;
      if (!shared.includes(candidate)) {
        shared.push(candidate);
      }
    }
  }
  shared.sort((a, b) => {
    const strip = (value: string): string => (value.endsWith('/') ? value.slice(0, -1) : value);
    const byLength = strip(b).length - strip(a).length;
    return byLength !== 0 ? byLength : a.localeCompare(b);
  });
  return shared;
}

function overlappingBranchScopes(
  peerRows: Array<Record<string, unknown>>,
  paths: string[],
  advisoryPaths: string[] = [],
): Array<{
  scope_id: string;
  branch: string;
  paths: string[];
  holder_id: string;
  principal_id: string;
  shared_paths: string[];
}> {
  const mine = [...paths, ...advisoryPaths];
  return peerRows
    .map((row) => {
      const peerPaths = asJson<string[]>(row.paths);
      const peerAdvisory = asJson<string[]>(row.advisory_paths ?? []);
      return {
        scope_id: asString(row.id),
        branch: asString(row.branch),
        paths: peerPaths,
        holder_id: asString(row.holder_id),
        principal_id: asString(row.holder_id),
        shared_paths: sharedPathsBetween(mine, [...peerPaths, ...peerAdvisory]),
      };
    })
    .filter((peer) => peer.shared_paths.length > 0);
}

const BRANCH_CLAIMS_DISABLED_MESSAGE =
  "Branch claims are disabled for this project; use the project's own lease system (e.g. BothyBoard).";

async function branchClaimsDisabled(db: SqlClient, projectId: string): Promise<boolean> {
  const rows = await db.query(`SELECT branch_claims_enabled FROM projects WHERE id = $1`, [
    projectId,
  ]);
  return rows[0]?.branch_claims_enabled === false;
}

async function claimBranchScope(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker']);
  if (await branchClaimsDisabled(runtime.db, principal.projectId)) {
    return {
      branch_claims_enabled: false,
      claimed: false,
      message: BRANCH_CLAIMS_DISABLED_MESSAGE,
    };
  }
  const body = asObject(bodyUnknown);
  const githubRepoId = requireRepoId(body, 'github_repo_id');
  const branch = requireString(body, 'branch');
  if (branch.length > 255) {
    throw new IntentMeansError('VALIDATION_ERROR', 'branch must be 255 characters or fewer');
  }
  const outcomeId = requireString(body, 'outcome_id');
  const paths = parsePaths(body.paths);
  const advisoryPaths = parseAdvisoryPaths(body.advisory_paths);
  const hasAdvisory = body.advisory_paths !== undefined && body.advisory_paths !== null;
  const expiresAt = parseOptionalIsoField(body, 'expires_at');
  // An explicit null expires_at on a re-claim clears the expiry; omitting
  // the field leaves the stored value unchanged.
  const hasExpires = body.expires_at !== undefined;
  const baseSha = parseBaseSha(body);
  const hasBaseSha = body.base_sha !== undefined && body.base_sha !== null;
  const host = parseHostSlug(body);
  const hasHost = body.host !== undefined && body.host !== null;
  const decisionId = optionalString(body, 'decision_id');
  const contenderId = optionalString(body, 'contender_id');
  const externalRef = parseExternalRef(body);
  const hasExternalRef = body.external_ref !== undefined && body.external_ref !== null;
  if (decisionId && !contenderId) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'contender_id is required when decision_id is set',
    );
  }
  return runtime.db.transaction(async (tx) => {
    const locked = await tx.query(
      `SELECT * FROM principals WHERE project_id = $1 AND id = $2 FOR UPDATE`,
      [principal.projectId, principal.principalId],
    );
    const holder = locked[0];
    if (!holder) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown principal');
    }
    if (asIsoOrNull(holder.frozen_at)) {
      throw new IntentMeansError('FROZEN', 'Principal is frozen');
    }
    if (asIsoOrNull(holder.revoked_at)) {
      throw new IntentMeansError('FORBIDDEN_ROLE', 'Principal is revoked');
    }
    const project = await loadProject(tx, principal.projectId);
    const profile = rowProfile(project);
    const openCount = await tx.query(
      `SELECT id FROM branch_scopes WHERE project_id = $1 AND holder_id = $2 AND closed_at IS NULL`,
      [principal.projectId, principal.principalId],
    );
    await loadRepoByGithubId(tx, principal.projectId, githubRepoId);
    const intent = await loadCurrentIntent(
      tx,
      principal.projectId,
      asNumber(project.intent_version),
    );
    const outcome = intent.outcomes.find(
      (item) => item.id === outcomeId && item.status === 'active',
    );
    if (!outcome) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown active outcome');
    }
    const allowed = filterRepoPrefixes(outcome.watch_paths, githubRepoId);
    if (allowed.length > 0) {
      const notSubset = paths.some(
        (path) =>
          !allowed.some((prefix) => {
            if (prefix === '') {
              return true;
            }
            if (path === prefix) {
              return true;
            }
            const claimed = path.endsWith('/') ? path.slice(0, -1) : path;
            return pathCoveredByPrefixes(claimed, [prefix]);
          }),
      );
      if (notSubset) {
        throw new IntentMeansError(
          'SCOPE_EXCEEDS_OUTCOME',
          'paths must be a subset of outcome watch_paths',
        );
      }
    } else if (paths.length === 0 || paths.includes('')) {
      throw new IntentMeansError(
        'SCOPE_EXCEEDS_OUTCOME',
        'Outcome has no watch_paths for this repo; declare explicit non-root prefixes',
      );
    }
    if (decisionId) {
      const decisions = await tx.query(
        `SELECT * FROM decisions WHERE project_id = $1 AND id = $2`,
        [principal.projectId, decisionId],
      );
      if (!decisions[0] || asString(decisions[0].outcome_id) !== outcomeId) {
        throw new IntentMeansError('VALIDATION_ERROR', 'decision.outcome_id must match outcome_id');
      }
      if (asString(decisions[0].status) === 'retired') {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'cannot claim a scope on a retired Decision',
        );
      }
      const contenders = asJson<Array<{ id: string }>>(decisions[0].contenders);
      if (!contenderId || !contenders.some((contender) => contender.id === contenderId)) {
        throw new IntentMeansError('VALIDATION_ERROR', 'contender_id must belong to the Decision');
      }
    }
    const existing = await tx.query(
      `SELECT * FROM branch_scopes WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
      [principal.projectId, githubRepoId, branch],
    );
    if (existing[0]) {
      const holderRows = await tx.query(
        `SELECT revoked_at, frozen_at FROM principals WHERE project_id = $1 AND id = $2`,
        [principal.projectId, asString(existing[0].holder_id)],
      );
      const holderRevoked = holderRows[0] && asIsoOrNull(holderRows[0].revoked_at);
      const holderFrozen = holderRows[0] && asIsoOrNull(holderRows[0].frozen_at);
      if (holderRevoked) {
        await tx.query(
          `UPDATE branch_scopes SET closed_at = now() WHERE project_id = $1 AND id = $2`,
          [principal.projectId, asString(existing[0].id)],
        );
        // fall through to insert
      } else if (asString(existing[0].holder_id) !== principal.principalId) {
        throw new IntentMeansError('SCOPE_HELD', 'Branch scope is held by another principal');
      } else if (holderFrozen && asString(existing[0].holder_id) === principal.principalId) {
        throw new IntentMeansError('FROZEN', 'Principal is frozen');
      } else {
        let immutableField: string | null = null;
        if (outcomeId !== asStringOrNull(existing[0].outcome_id)) {
          immutableField = 'outcome_id';
        } else if (
          decisionId !== undefined &&
          decisionId !== asStringOrNull(existing[0].decision_id)
        ) {
          immutableField = 'decision_id';
        } else if (
          contenderId !== undefined &&
          contenderId !== asStringOrNull(existing[0].contender_id)
        ) {
          immutableField = 'contender_id';
        }
        if (immutableField) {
          throw new IntentMeansError(
            'VALIDATION_ERROR',
            `${immutableField} is immutable on an open branch scope; release the scope first and re-claim it to change ${immutableField}`,
          );
        }
        const oldPaths = asJson<string[]>(existing[0].paths);
        const pathsChanged = JSON.stringify(oldPaths) !== JSON.stringify(paths);
        const oldAdvisory = asJson<string[]>(existing[0].advisory_paths ?? []);
        const nextAdvisory = hasAdvisory ? advisoryPaths : oldAdvisory;
        const nextExpires = hasExpires ? expiresAt : asIsoOrNull(existing[0].expires_at);
        const nextBaseSha = hasBaseSha ? baseSha : asStringOrNull(existing[0].base_sha);
        const nextHost = hasHost ? host : asStringOrNull(existing[0].host);
        const nextExternalRef = hasExternalRef
          ? (externalRef ?? null)
          : asStringOrNull(existing[0].external_ref);
        await tx.query(
          `UPDATE branch_scopes
           SET paths = $2::jsonb, advisory_paths = $3::jsonb, claimed_at = now(),
               expires_at = $4, base_sha = $5, host = $6, external_ref = $7
           WHERE project_id = $1 AND id = $8`,
          [
            principal.projectId,
            JSON.stringify(paths),
            JSON.stringify(nextAdvisory),
            nextExpires,
            nextBaseSha,
            nextHost,
            nextExternalRef,
            asString(existing[0].id),
          ],
        );
        if (pathsChanged || JSON.stringify(oldAdvisory) !== JSON.stringify(nextAdvisory)) {
          await tx.query(
            `UPDATE pr_evaluations
             SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
             WHERE project_id = $1 AND github_repo_id = $2 AND head_branch = $3 AND pr_state = 'open'`,
            [principal.projectId, githubRepoId, branch],
          );
        }
        const peerRows = await tx.query(
          `SELECT id, branch, holder_id, paths, advisory_paths FROM branch_scopes
           WHERE project_id = $1 AND github_repo_id = $2 AND closed_at IS NULL AND branch <> $3`,
          [principal.projectId, githubRepoId, branch],
        );
        const overlaps = overlappingBranchScopes(peerRows, paths, nextAdvisory);
        return { scope_id: asString(existing[0].id), updated: true, overlaps, warnings: overlaps };
      }
    }
    if (contenderId && !decisionId) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'decision_id is required when contender_id is set',
      );
    }
    if (openCount.length >= profile.scope_gate.max_open_scopes_per_principal) {
      throw new IntentMeansError('SCOPE_LIMIT_EXCEEDED', 'max_open_scopes_per_principal exceeded');
    }
    const scopeId = randomId('scp');
    const inserted = await tx.query(
      `INSERT INTO branch_scopes (project_id, id, github_repo_id, branch, holder_id, outcome_id, decision_id, contender_id, external_ref, paths, advisory_paths, claimed_at, expires_at, base_sha, host)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,now(),$12,$13,$14)
       ON CONFLICT (project_id, github_repo_id, branch) WHERE closed_at IS NULL DO NOTHING
       RETURNING id`,
      [
        principal.projectId,
        scopeId,
        githubRepoId,
        branch,
        principal.principalId,
        outcomeId,
        decisionId ?? null,
        contenderId ?? null,
        externalRef ?? null,
        JSON.stringify(paths),
        JSON.stringify(advisoryPaths),
        expiresAt,
        baseSha,
        host,
      ],
    );
    if (!inserted[0]) {
      throw new IntentMeansError('SCOPE_HELD', 'Branch scope is held by another principal');
    }
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'scope_claimed',
      refId: scopeId,
      principalId: principal.principalId,
    });
    await tx.query(
      `UPDATE pr_evaluations
       SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
       WHERE project_id = $1 AND github_repo_id = $2 AND head_branch = $3 AND pr_state = 'open'`,
      [principal.projectId, githubRepoId, branch],
    );
    const peerRows = await tx.query(
      `SELECT id, branch, holder_id, paths, advisory_paths FROM branch_scopes
       WHERE project_id = $1 AND github_repo_id = $2 AND closed_at IS NULL AND branch <> $3 AND id <> $4`,
      [principal.projectId, githubRepoId, branch, scopeId],
    );
    const overlaps = overlappingBranchScopes(peerRows, paths, advisoryPaths);
    return { scope_id: scopeId, updated: false, overlaps, warnings: overlaps };
  });
}

async function releaseBranchScope(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker']);
  if (await branchClaimsDisabled(runtime.db, principal.projectId)) {
    return {
      branch_claims_enabled: false,
      claimed: false,
      released: false,
      message: BRANCH_CLAIMS_DISABLED_MESSAGE,
    };
  }
  const body = asObject(bodyUnknown);
  const githubRepoId = requireRepoId(body, 'github_repo_id');
  const branch = requireString(body, 'branch');
  const openPrs = await runtime.db.query(
    `SELECT pr_number FROM pr_evaluations
     WHERE project_id = $1 AND github_repo_id = $2 AND head_branch = $3 AND pr_state = 'open' AND head_repo_id = github_repo_id`,
    [principal.projectId, githubRepoId, branch],
  );
  if (openPrs.length > 0) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'Cannot release a scope while an open in-repo PR exists',
    );
  }
  const updated = await runtime.db.query(
    `UPDATE branch_scopes SET closed_at = now()
     WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL
       AND (holder_id = $4 OR $5 = 'owner')
     RETURNING id`,
    [principal.projectId, githubRepoId, branch, principal.principalId, principal.role],
  );
  if (!updated[0]) {
    throw new IntentMeansError('NOT_FOUND', 'Open branch scope not found');
  }
  await recordEvent(runtime.db, {
    projectId: principal.projectId,
    kind: 'scope_released',
    refId: asString(updated[0].id),
    principalId: principal.principalId,
  });
  await runtime.db.query(
    `UPDATE pr_evaluations
     SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
     WHERE project_id = $1 AND github_repo_id = $2 AND head_branch = $3 AND pr_state = 'open'`,
    [principal.projectId, githubRepoId, branch],
  );
  return { scope_id: asString(updated[0].id), released: true };
}

async function assertContenderBudget(
  db: SqlClient,
  projectId: string,
  contenderId: string,
  budget: { max_rounds: number } | null,
): Promise<void> {
  if (!budget) return;
  const counted = await db.query(
    `SELECT id FROM evidence
     WHERE project_id = $1 AND target_type = 'contender' AND target_id = $2 AND tier = 'agent_harness'`,
    [projectId, contenderId],
  );
  if (counted.length >= budget.max_rounds) {
    throw new IntentMeansError('BUDGET_EXCEEDED', 'contender evidence budget exceeded');
  }
}

/**
 * Locks the Decision row so agent rounds on its contenders are counted and
 * inserted one writer at a time, and returns the budget as of the lock.
 */
async function lockDecisionBudget(
  tx: SqlClient,
  projectId: string,
  decisionId: string,
): Promise<{ max_rounds: number } | null> {
  // The evidence foreign key takes this project lock anyway. Taking it first
  // matches decision(reopen), which locks the project and then the Decision.
  await tx.query(`SELECT id FROM projects WHERE id = $1 FOR KEY SHARE`, [projectId]);
  const rows = await tx.query(
    `SELECT * FROM decisions WHERE project_id = $1 AND id = $2 FOR NO KEY UPDATE`,
    [projectId, decisionId],
  );
  if (!rows[0]) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown decision');
  }
  return rowDecision(rows[0]).budget;
}

export async function recordEvidence(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown);
  const targetType = requireString(body, 'target_type');
  const targetId = requireString(body, 'target_id');
  const kind = requireString(body, 'kind');
  const uri = requireString(body, 'uri');
  const result = requireString(body, 'result');
  if (!['outcome', 'constraint', 'decision', 'contender'].includes(targetType)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Invalid target_type');
  }
  if (!['pass', 'fail', 'partial', 'info'].includes(result)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Invalid result');
  }
  const requestedTier = optionalString(body, 'tier');
  if (principal.role === 'worker' && requestedTier === 'real_surface_verdict') {
    throw new IntentMeansError('FORBIDDEN_ROLE', 'Workers cannot stamp real_surface_verdict');
  }
  const tier = requestedTier ?? 'agent_harness';
  if (tier !== 'agent_harness' && tier !== 'real_surface_verdict') {
    throw new IntentMeansError('VALIDATION_ERROR', 'Invalid tier');
  }
  const requestedReviewSurface = optionalEnum(body, 'review_surface', [
    'web_reviewed',
    'headset_worn',
    'automated',
  ]);
  if (tier === 'real_surface_verdict' && requestedReviewSurface === 'automated') {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'review_surface automated cannot be a real_surface_verdict',
    );
  }
  // agent_harness defaults to automated unless explicitly given. A human
  // verdict (real_surface_verdict) with an omitted surface is stored NULL
  // (unspecified): it must never silently become headset_worn, and a
  // post-011 unspecified verdict cannot satisfy a headset_worn
  // requirement — only an explicit headset_worn verdict can. Legacy
  // pre-011 NULL rows keep their prior meaning (see review-surface.ts).
  const reviewSurface: string | null =
    requestedReviewSurface ?? (tier === 'real_surface_verdict' ? null : 'automated');
  // Descriptive only: stored exactly as given (NULL when omitted, never
  // inferred) and never read by any gate, tier or role check below.
  const requestedEnvironmentTier = optionalEnum(body, 'environment_tier', ENVIRONMENT_TIERS);
  const environmentTier: string | null = requestedEnvironmentTier ?? null;
  const summary = optionalString(body, 'summary') ?? null;

  const project = await loadProject(runtime.db, principal.projectId);
  const profile = rowProfile(project);
  const intent = await loadCurrentIntent(
    runtime.db,
    principal.projectId,
    asNumber(project.intent_version),
  );
  let definitionSha: string | null = null;
  let githubRepoId: number | null = null;
  if (body.github_repo_id !== undefined && body.github_repo_id !== null) {
    if (
      typeof body.github_repo_id !== 'number' ||
      !Number.isSafeInteger(body.github_repo_id) ||
      body.github_repo_id <= 0
    ) {
      throw new IntentMeansError('VALIDATION_ERROR', 'github_repo_id must be a positive integer');
    }
    githubRepoId = body.github_repo_id;
  }
  let headSha = optionalString(body, 'head_sha') ?? null;
  let watchTreeSha: string | null = null;
  let cappedDecisionId: string | null = null;

  if (targetType === 'constraint') {
    const constraint = intent.constraints.find((item) => item.id === targetId);
    if (!constraint) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown constraint');
    }
    definitionSha = constraint.definition_sha256;
    if (
      principal.role === 'delegated_closer' &&
      !closerAllowsConstraint(principal, constraint.id)
    ) {
      throw new IntentMeansError('FORBIDDEN_SCOPE', 'constraint is outside closer_scope');
    }
    if (tier === 'real_surface_verdict') {
      if (constraint.surface === null) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'surface-null constraints are capsule-advisory',
        );
      }
      const surface = profile.surfaces.find((item) => item.id === constraint.surface);
      if (!surface?.accepted_kinds.includes(kind)) {
        throw new IntentMeansError('VALIDATION_ERROR', 'kind must be in surface.accepted_kinds');
      }
      if (
        principal.role === 'delegated_closer' &&
        !(principal.closerScope?.surfaces ?? []).includes(constraint.surface)
      ) {
        throw new IntentMeansError('FORBIDDEN_SCOPE', 'surface is outside closer_scope');
      }
    }
    if (constraint.watch_paths.length === 0) {
      if (githubRepoId !== null || headSha !== null) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'pathless constraints require github_repo_id and head_sha to be null',
        );
      }
    } else {
      if (githubRepoId === null || !headSha) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'code constraints require github_repo_id and head_sha',
        );
      }
      const repo = await loadRepoByGithubId(runtime.db, principal.projectId, githubRepoId);
      if (tier === 'real_surface_verdict') {
        headSha = await resolveHumanVerdictHeadSha(
          runtime,
          principal.projectId,
          githubRepoId,
          headSha,
        );
      }
      const lookup = pathLookupFor(
        runtime.github,
        asNumber(repo.installation_id),
        asString(repo.repo_full_name),
      );
      try {
        const tree = await pathTreeSha(githubRepoId, headSha, constraint.watch_paths, lookup);
        if (tree.allMissing) {
          if (
            process.env.INTENTMEANS_LOCAL_GITHUB_FAKE === '1' ||
            process.env.INTENTMEANS_USE_PGLITE === '1' ||
            process.env.INTENTMEANS_DEV_UI === '1'
          ) {
            watchTreeSha = null;
          } else {
            throw new IntentMeansError(
              'ALL_WATCH_PATHS_MISSING',
              'Every watched path resolved to MISSING',
            );
          }
        } else {
          watchTreeSha = tree.sha;
        }
      } catch (error) {
        // Without a GitHub App we cannot compute a watch tree. agent_harness
        // evidence never satisfies a gate, so it may be recorded with a null
        // tree; real_surface_verdicts stay fail-closed.
        if (
          tier === 'agent_harness' &&
          error instanceof IntentMeansError &&
          error.code === 'SERVICE_UNAVAILABLE'
        ) {
          watchTreeSha = null;
        } else {
          throw error;
        }
      }
    }
  } else if (targetType === 'outcome') {
    const outcome = intent.outcomes.find((item) => item.id === targetId);
    if (!outcome) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown outcome');
    }
    definitionSha = outcome.definition_sha256;
    // closer_scope carries surfaces and constraint ids only, never outcome
    // ids, so a delegated_closer can never stamp a human verdict on an
    // outcome. agent_harness evidence is unaffected.
    if (principal.role === 'delegated_closer' && tier === 'real_surface_verdict') {
      throw new IntentMeansError(
        'FORBIDDEN_SCOPE',
        'delegated_closer cannot stamp real_surface_verdict on an outcome',
      );
    }
    if (tier === 'real_surface_verdict' && headSha !== null) {
      headSha = await resolveHumanVerdictHeadSha(
        runtime,
        principal.projectId,
        githubRepoId,
        headSha,
      );
    }
  } else if (targetType === 'decision' || targetType === 'contender') {
    if (principal.role === 'delegated_closer' && targetType === 'contender') {
      throw new IntentMeansError('FORBIDDEN_ROLE', 'delegated_closer cannot grade contenders');
    }
    const decisionId = targetType === 'contender' ? targetId.split(':opt-')[0] : targetId;
    const decisions = await runtime.db.query(
      `SELECT * FROM decisions WHERE project_id = $1 AND id = $2`,
      [principal.projectId, decisionId],
    );
    if (!decisions[0]) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown decision');
    }
    const decision = rowDecision(decisions[0]);
    // Same closer_scope rules as select_winner: a delegated_closer may only
    // stamp a human verdict on a decision whose surface and every
    // constraint are in scope. agent_harness evidence is unaffected, and
    // the contender ban above still applies to closers regardless of tier.
    if (
      targetType === 'decision' &&
      tier === 'real_surface_verdict' &&
      principal.role === 'delegated_closer'
    ) {
      if (!closerAllowsSurface(principal, decision.surface)) {
        throw new IntentMeansError('FORBIDDEN_SCOPE', 'decision.surface is outside closer_scope');
      }
      if (decision.constraint_ids.length === 0) {
        throw new IntentMeansError(
          'FORBIDDEN_SCOPE',
          'delegated_closer verdict requires non-empty constraint_ids',
        );
      }
      if (!decision.constraint_ids.every((id) => closerAllowsConstraint(principal, id))) {
        throw new IntentMeansError(
          'FORBIDDEN_SCOPE',
          'decision.constraint_ids must be a subset of closer_scope',
        );
      }
    }
    if (targetType === 'contender') {
      if (!decision.contenders.some((contender) => contender.id === targetId)) {
        throw new IntentMeansError('NOT_FOUND', 'Unknown contender');
      }
      const contender = decision.contenders.find((item) => item.id === targetId)!;
      if (githubRepoId === null || !headSha) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'contender evidence requires github_repo_id and head_sha',
        );
      }
      if (githubRepoId !== contender.github_repo_id) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'contender github_repo_id must match the Decision contender',
        );
      }
      // The budget caps agent rounds only (DESIGN.md: "hard cap on
      // per-contender agent_harness evidence rows"). A human verdict
      // (real_surface_verdict) must still be recordable once agents have
      // spent the rounds, and it never consumes a round because the count
      // query filters to tier = 'agent_harness'.
      if (decision.budget && tier === 'agent_harness') {
        // Refuses a spent budget before any GitHub call. The write transaction
        // repeats this check under a lock, and that one is authoritative.
        await assertContenderBudget(runtime.db, principal.projectId, targetId, decision.budget);
        cappedDecisionId = decision.id;
      }
    }
    if (tier === 'real_surface_verdict') {
      const surface = profile.surfaces.find((item) => item.id === decision.surface);
      if (!surface?.accepted_kinds.includes(kind)) {
        throw new IntentMeansError('VALIDATION_ERROR', 'kind must be in surface.accepted_kinds');
      }
    }
    if (tier === 'real_surface_verdict' && headSha !== null) {
      headSha = await resolveHumanVerdictHeadSha(
        runtime,
        principal.projectId,
        githubRepoId,
        headSha,
      );
    }
    if (githubRepoId !== null && headSha) {
      const repo = await loadRepoByGithubId(runtime.db, principal.projectId, githubRepoId);
      const lookup = pathLookupFor(
        runtime.github,
        asNumber(repo.installation_id),
        asString(repo.repo_full_name),
      );
      const prefixes = intent.constraints
        .filter((constraint) => decision.constraint_ids.includes(constraint.id))
        .flatMap((constraint) => constraint.watch_paths);
      if (prefixes.length > 0) {
        try {
          const tree = await pathTreeSha(githubRepoId, headSha, prefixes, lookup);
          watchTreeSha = tree.sha;
        } catch (error) {
          if (
            tier === 'agent_harness' &&
            error instanceof IntentMeansError &&
            error.code === 'SERVICE_UNAVAILABLE'
          ) {
            watchTreeSha = null;
          } else {
            throw error;
          }
        }
      }
    }
  }

  const evidenceId = randomId('ev');
  const inserted = await runtime.db.transaction(async (tx) => {
    if (cappedDecisionId !== null) {
      const budget = await lockDecisionBudget(tx, principal.projectId, cappedDecisionId);
      await assertContenderBudget(tx, principal.projectId, targetId, budget);
    }
    const rows = await tx.query(
      `INSERT INTO evidence (project_id, id, definition_sha256, github_repo_id, head_sha, watch_tree_sha, target_type, target_id, tier, kind, uri, content_sha256, metrics, result, actor_id, summary, review_surface, environment_tier)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18)
       RETURNING seq`,
      [
        principal.projectId,
        evidenceId,
        definitionSha,
        githubRepoId,
        headSha,
        watchTreeSha,
        targetType,
        targetId,
        tier,
        kind,
        uri,
        optionalString(body, 'content_sha256') ?? null,
        JSON.stringify(body.metrics && typeof body.metrics === 'object' ? body.metrics : {}),
        result,
        principal.principalId,
        summary,
        reviewSurface,
        environmentTier,
      ],
    );
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'evidence_recorded',
      refId: evidenceId,
      principalId: principal.principalId,
    });
    if (!(tier === 'agent_harness' || result === 'info')) {
      await enqueueProjectPrs(tx, principal.projectId);
    }
    return rows[0];
  });
  return {
    evidence_id: evidenceId,
    seq: asNumber(inserted?.seq),
    watch_tree_sha: watchTreeSha,
    summary: summary ?? null,
    review_surface: reviewSurface,
    environment_tier: environmentTier,
  };
}

async function listEvidence(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown ?? {});
  const { limit, offset } = parsePagination(body);
  const targetType = optionalEnum(body, 'target_type', [
    'outcome',
    'constraint',
    'decision',
    'contender',
  ]);
  const tier = optionalEnum(body, 'tier', ['agent_harness', 'real_surface_verdict']);
  const result = optionalEnum(body, 'result', ['pass', 'fail', 'partial', 'info']);
  const reviewSurface = optionalEnum(body, 'review_surface', [
    'web_reviewed',
    'headset_worn',
    'automated',
  ]);
  const environmentTier = optionalEnum(body, 'environment_tier', ENVIRONMENT_TIERS);
  const targetId = optionalString(body, 'target_id');
  const kind = optionalString(body, 'kind');
  const clauses: string[] = ['project_id = $1'];
  const params: unknown[] = [principal.projectId];
  const filters: Array<[string, string | undefined]> = [
    ['target_type', targetType],
    ['target_id', targetId],
    ['tier', tier],
    ['kind', kind],
    ['result', result],
    ['review_surface', reviewSurface],
    ['environment_tier', environmentTier],
  ];
  for (const [column, value] of filters) {
    if (value !== undefined) {
      params.push(value);
      clauses.push(`${column} = $${params.length}`);
    }
  }
  const where = clauses.join(' AND ');
  const totalRows = await runtime.db.query(
    `SELECT COUNT(*)::int AS total FROM evidence WHERE ${where}`,
    params,
  );
  const total = asNumber(totalRows[0]?.total ?? 0);
  const rows = await runtime.db.query(
    `SELECT id, seq, target_type, target_id, tier, kind, uri, result, summary, actor_id, github_repo_id, head_sha, definition_sha256, watch_tree_sha, review_surface, environment_tier, at
     FROM evidence WHERE ${where} ORDER BY seq DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  const personas = await loadProjectPersonas(runtime.db, principal.projectId);
  const personaById = new Map(personas.map((persona) => [persona.principal_id, persona]));
  const evidence = rows.map((row) => ({
    id: asString(row.id),
    seq: asNumber(row.seq),
    target_type: asString(row.target_type),
    target_id: asString(row.target_id),
    tier: asString(row.tier),
    kind: asString(row.kind),
    uri: asString(row.uri),
    result: asString(row.result),
    summary: asStringOrNull(row.summary),
    review_surface: asStringOrNull(row.review_surface),
    environment_tier: asStringOrNull(row.environment_tier),
    principal_id: asStringOrNull(row.actor_id),
    github_repo_id: asNumberOrNull(row.github_repo_id),
    head_sha: asStringOrNull(row.head_sha),
    definition_sha256: asStringOrNull(row.definition_sha256),
    watch_tree_sha: asStringOrNull(row.watch_tree_sha),
    created_at: asIsoOrNull(row.at),
    persona: personaById.get(asString(row.actor_id)) ?? null,
    automated: asString(row.tier) === 'agent_harness',
  }));
  return { evidence, total, limit, offset };
}

async function listNotes(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown ?? {});
  const { limit, offset } = parsePagination(body);
  const kind = optionalEnum(body, 'kind', ['blocker', 'adaptation', 'means']);
  const refId = optionalString(body, 'ref_id');
  const clauses: string[] = ['project_id = $1', `kind = 'note'`];
  const params: unknown[] = [principal.projectId];
  if (kind !== undefined) {
    params.push(kind);
    clauses.push(`payload->>'kind' = $${params.length}`);
  }
  if (refId !== undefined) {
    params.push(refId);
    clauses.push(`ref_id = $${params.length}`);
  }
  const where = clauses.join(' AND ');
  const totalRows = await runtime.db.query(
    `SELECT COUNT(*)::int AS total FROM events WHERE ${where}`,
    params,
  );
  const total = asNumber(totalRows[0]?.total ?? 0);
  const rows = await runtime.db.query(
    `SELECT id, ref_id, principal_id, payload, at FROM events WHERE ${where} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  const notes = rows.map((row) => {
    const payload = asJson<Record<string, unknown>>(row.payload ?? {});
    const payloadNoteId =
      typeof payload.note_id === 'string'
        ? payload.note_id
        : typeof payload.event_id === 'string'
          ? payload.event_id
          : null;
    const eventId = asNumber(row.id);
    return {
      note_id: payloadNoteId ?? `nt_${eventId}`,
      event_id: eventId,
      kind: typeof payload.kind === 'string' ? payload.kind : null,
      message: typeof payload.message === 'string' ? payload.message : null,
      ref_id: asStringOrNull(row.ref_id),
      principal_id: asStringOrNull(row.principal_id),
      created_at: asIsoOrNull(row.at),
      ...(payload.kind === 'means'
        ? {
            means_key: asStringOrNull(payload.means_key),
            source_ref: asStringOrNull(payload.source_ref),
            activities: Array.isArray(payload.activities) ? payload.activities : [],
            host: asStringOrNull(payload.host),
            expires_at: asStringOrNull(payload.expires_at),
            status: typeof payload.status === 'string' ? payload.status : 'active',
            standing: 'provisional',
          }
        : {}),
    };
  });
  return { notes, total, limit, offset };
}

async function addWatchPaths(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner']);
  const body = asObject(bodyUnknown);
  const targetType = requireString(body, 'target_type');
  if (targetType !== 'outcome' && targetType !== 'constraint') {
    throw new IntentMeansError('VALIDATION_ERROR', 'target_type must be outcome or constraint');
  }
  const targetId = requireString(body, 'target_id');
  const rawWatchPaths = body.watch_paths;
  if (!Array.isArray(rawWatchPaths) || rawWatchPaths.length === 0) {
    throw new IntentMeansError('VALIDATION_ERROR', 'watch_paths must be a non-empty array');
  }
  const validated = rawWatchPaths.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new IntentMeansError('VALIDATION_ERROR', `watch_paths[${index}] must be an object`);
    }
    const row = entry as Record<string, unknown>;
    if (
      typeof row.github_repo_id !== 'number' ||
      !Number.isSafeInteger(row.github_repo_id) ||
      row.github_repo_id <= 0
    ) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `watch_paths[${index}].github_repo_id must be a positive integer`,
      );
    }
    if (typeof row.prefix !== 'string') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `watch_paths[${index}].prefix must be a string`,
      );
    }
    return { github_repo_id: row.github_repo_id, prefix: normalizePrefix(row.prefix) };
  });
  return runtime.db.transaction(async (tx) => {
    const project = await loadProject(tx, principal.projectId);
    const profile = rowProfile(project);
    for (const entry of validated) {
      await loadRepoByGithubId(tx, principal.projectId, entry.github_repo_id);
    }
    const currentVersion = asNumber(project.intent_version);
    const intent = await loadCurrentIntent(tx, principal.projectId, currentVersion);
    let addedCount = 0;
    let definitionSha256 = '';
    let finalWatchPaths: Array<{ github_repo_id: number; prefix: string }> = [];
    let nextOutcomes = intent.outcomes;
    let nextConstraints = intent.constraints;
    if (targetType === 'outcome') {
      const target = intent.outcomes.find((item) => item.id === targetId);
      if (!target) {
        throw new IntentMeansError('NOT_FOUND', 'Unknown outcome');
      }
      const existing = target.watch_paths ?? [];
      const seen = new Set(existing.map((entry) => `${entry.github_repo_id}\0${entry.prefix}`));
      const additions = validated.filter((entry) => {
        const key = `${entry.github_repo_id}\0${entry.prefix}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
      addedCount = additions.length;
      const merged = [...existing, ...additions];
      nextOutcomes = parseOutcomes(
        intent.outcomes.map((item) =>
          item.id === targetId ? { ...item, watch_paths: merged } : item,
        ),
        profile,
      );
      nextConstraints = parseConstraints(intent.constraints, profile);
      const updated = nextOutcomes.find((item) => item.id === targetId)!;
      definitionSha256 = updated.definition_sha256;
      finalWatchPaths = updated.watch_paths ?? merged;
    } else {
      const target = intent.constraints.find((item) => item.id === targetId);
      if (!target) {
        throw new IntentMeansError('NOT_FOUND', 'Unknown constraint');
      }
      const existing = target.watch_paths ?? [];
      if (existing.length === 0 && target.blocks_merge) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `Constraint ${targetId} has no watch paths, so it applies to every PR. Adding a path would narrow it to that path. To narrow it on purpose, use upsert_intent.`,
        );
      }
      const seen = new Set(existing.map((entry) => `${entry.github_repo_id}\0${entry.prefix}`));
      const additions = validated.filter((entry) => {
        const key = `${entry.github_repo_id}\0${entry.prefix}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
      addedCount = additions.length;
      const merged = [...existing, ...additions];
      nextOutcomes = parseOutcomes(intent.outcomes, profile);
      nextConstraints = parseConstraints(
        intent.constraints.map((item) =>
          item.id === targetId ? { ...item, watch_paths: merged } : item,
        ),
        profile,
      );
      const updated = nextConstraints.find((item) => item.id === targetId)!;
      definitionSha256 = updated.definition_sha256;
      finalWatchPaths = updated.watch_paths ?? merged;
    }
    const nextVersion = currentVersion + 1;
    const cas = await tx.query(
      `UPDATE projects SET intent_version = $2 WHERE id = $1 AND intent_version = $3 RETURNING intent_version`,
      [principal.projectId, nextVersion, currentVersion],
    );
    if (cas.length === 0) {
      throw new IntentMeansError('VERSION_CONFLICT', 'intent_version CAS failed');
    }
    await tx.query(
      `INSERT INTO intent_versions (project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9)`,
      [
        principal.projectId,
        nextVersion,
        intent.purpose,
        intent.end_state,
        JSON.stringify(nextOutcomes),
        JSON.stringify(nextConstraints),
        JSON.stringify(intent.forbidden),
        JSON.stringify(intent.unlocked),
        principal.principalId,
      ],
    );
    await enqueueProjectPrs(tx, principal.projectId);
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'intent_updated',
      principalId: principal.principalId,
      payload: {
        intent_version: nextVersion,
        target_type: targetType,
        target_id: targetId,
        added_count: addedCount,
      },
    });
    return {
      intent_version: nextVersion,
      target_type: targetType,
      target_id: targetId,
      added_count: addedCount,
      watch_paths: finalWatchPaths,
      definition_sha256: definitionSha256,
    };
  });
}

export async function grantException(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const scopeType = requireString(body, 'scope_type');
  if (scopeType !== 'paths' && scopeType !== 'outcome') {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'grant_exception supports standing paths or outcome exceptions only',
    );
  }
  if (body.waive_proof === true || body.allow_protected_deletions === true) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'waive_proof and allow_protected_deletions are allowed only on pr_override',
    );
  }
  const project = await loadProject(runtime.db, principal.projectId);
  const profile = rowProfile(project);
  const ttlHours = requireNumber(body, 'ttl_hours');
  if (ttlHours <= 0 || ttlHours > profile.scope_gate.max_exception_ttl_hours) {
    throw new IntentMeansError('VALIDATION_ERROR', 'ttl_hours exceeds max_exception_ttl_hours');
  }
  let githubRepoId: number | null = null;
  if (body.github_repo_id !== undefined) {
    if (body.github_repo_id === null) {
      githubRepoId = null;
    } else if (
      typeof body.github_repo_id !== 'number' ||
      !Number.isSafeInteger(body.github_repo_id) ||
      body.github_repo_id <= 0
    ) {
      throw new IntentMeansError('VALIDATION_ERROR', 'github_repo_id must be a positive integer');
    } else {
      githubRepoId = body.github_repo_id;
    }
  }
  if (githubRepoId !== null) {
    await loadRepoByGithubId(runtime.db, principal.projectId, githubRepoId);
  }
  // Validate scope_value before writing anything: an exception the scope
  // gate can never honour must fail loudly instead of returning an id.
  const rawScopeValue = body.scope_value;
  if (!rawScopeValue || typeof rawScopeValue !== 'object' || Array.isArray(rawScopeValue)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'scope_value is required');
  }
  const scopeValue = rawScopeValue as Record<string, unknown>;
  let validatedScopeValue: Record<string, unknown>;
  if (scopeType === 'paths') {
    const rawPaths = scopeValue.paths;
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'scope_value.paths must be a non-empty string array',
      );
    }
    // parsePaths validates each entry with normalizePrefix ('' stays valid
    // and means repo-wide) and enforces the entry length cap.
    const paths = parsePaths(rawPaths);
    if (paths.length === 0) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'scope_value.paths must be a non-empty string array',
      );
    }
    validatedScopeValue = { paths };
  } else {
    const outcomeId = scopeValue.outcome_id;
    if (typeof outcomeId !== 'string' || outcomeId.length === 0) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'scope_value.outcome_id must be a non-empty string',
      );
    }
    const intent = await loadCurrentIntent(
      runtime.db,
      principal.projectId,
      asNumber(project.intent_version),
    );
    const outcome = intent.outcomes.find(
      (item) => item.id === outcomeId && item.status === 'active',
    );
    if (!outcome) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown active outcome');
    }
    validatedScopeValue = { outcome_id: outcomeId };
  }
  const reason = requireString(body, 'reason');
  const exceptionId = randomId('exc');
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();
  await runtime.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO exceptions (project_id, id, github_repo_id, owner_id, scope_type, scope_value, reason, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
      [
        principal.projectId,
        exceptionId,
        githubRepoId,
        principal.principalId,
        scopeType,
        JSON.stringify(validatedScopeValue),
        reason,
        expiresAt,
      ],
    );
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'exception_changed',
      refId: exceptionId,
      principalId: principal.principalId,
    });
    await enqueueProjectPrs(tx, principal.projectId);
  });
  return { exception_id: exceptionId, expires_at: expiresAt };
}

async function revokeException(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const exceptionId = requireString(body, 'exception_id');
  await runtime.db.transaction(async (tx) => {
    const updated = await tx.query(
      `UPDATE exceptions SET revoked_at = now()
       WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [principal.projectId, exceptionId],
    );
    if (!updated[0]) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown exception');
    }
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'exception_changed',
      refId: exceptionId,
      principalId: principal.principalId,
    });
    await enqueueProjectPrs(tx, principal.projectId);
  });
  return { exception_id: exceptionId, revoked: true };
}

async function reevaluatePr(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const githubRepoId = requireRepoId(body, 'github_repo_id');
  const prNumber = requireNumber(body, 'pr_number');
  const updated = await runtime.db.query(
    `UPDATE pr_evaluations
     SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
     WHERE project_id = $1 AND github_repo_id = $2 AND pr_number = $3
     RETURNING eval_generation`,
    [principal.projectId, githubRepoId, prNumber],
  );
  if (!updated[0]) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown pull request evaluation');
  }
  return { eval_generation: asNumber(updated[0].eval_generation) };
}

export async function unfreezePrincipal(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const principalId = requireString(body, 'principal_id');
  const reason = requireString(body, 'reason');
  const rows = await runtime.db.query(
    `SELECT * FROM principals WHERE project_id = $1 AND id = $2`,
    [principal.projectId, principalId],
  );
  if (!rows[0]) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown principal');
  }
  const unfrozenGithubUserId = asNumberOrNull(rows[0].github_user_id);
  await runtime.db.transaction(async (tx) => {
    await tx.query(
      `UPDATE principals
       SET frozen_at = NULL, freeze_reason = NULL, unfrozen_at = now()
       WHERE project_id = $1 AND id = $2`,
      [principal.projectId, principalId],
    );
    if (unfrozenGithubUserId !== null) {
      await enqueuePrincipalPrs(tx, principal.projectId, unfrozenGithubUserId);
    }
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'principal_unfrozen',
      refId: principalId,
      principalId: principal.principalId,
      payload: { reason },
    });
  });
  return { principal_id: principalId, unfrozen: true };
}

export async function promotePr(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown);
  const githubRepoId = requireRepoId(body, 'github_repo_id');
  const prNumber = requireNumber(body, 'pr_number');
  const sha = requireString(body, 'sha');
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'sha must be a full 40- or 64-character hex SHA',
    );
  }
  const reason = requireString(body, 'reason');
  const repo = await loadRepoByGithubId(runtime.db, principal.projectId, githubRepoId);
  const pr = await runtime.db.query(
    `SELECT * FROM pr_evaluations WHERE project_id = $1 AND github_repo_id = $2 AND pr_number = $3`,
    [principal.projectId, githubRepoId, prNumber],
  );
  if (!pr[0]) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown pull request evaluation');
  }
  const headSha = asString(pr[0].head_sha);
  if (headSha.toLowerCase() !== sha.toLowerCase()) {
    throw new IntentMeansError('SHA_MISMATCH', 'sha does not match current PR head_sha');
  }
  const files = await runtime.github.listPullRequestFiles(
    asNumber(repo.installation_id),
    asString(repo.repo_full_name),
    prNumber,
  );
  const fingerprint = filesFingerprintSha256(
    files.map((file) => ({
      path: file.filename,
      status: file.status,
      ...(file.previous_filename ? { previous_path: file.previous_filename } : {}),
      ...(file.sha ? { sha: file.sha } : {}),
    })),
  );
  const exceptionId = randomId('exc');
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await runtime.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO exceptions (
         project_id, id, github_repo_id, owner_id, scope_type, scope_value,
         allow_protected_deletions, waive_proof, reason, expires_at
       ) VALUES ($1,$2,$3,$4,'pr_override',$5::jsonb,$6,$7,$8,$9)`,
      [
        principal.projectId,
        exceptionId,
        githubRepoId,
        principal.principalId,
        JSON.stringify({
          pr_number: prNumber,
          files_fingerprint_sha256: fingerprint,
          head_sha: headSha,
        }),
        body.allow_protected_deletions === true,
        body.waive_proof === true,
        reason,
        expiresAt,
      ],
    );
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'exception_changed',
      refId: exceptionId,
      principalId: principal.principalId,
    });
    await enqueueProjectPrs(tx, principal.projectId);
  });
  return { exception_id: exceptionId, expires_at: expiresAt };
}

type TelemetryTags = {
  cardId: string | null;
  arm: 'sidecar' | 'control' | null;
  body: unknown;
};

function telemetryTagsFrom(name: string, body: unknown, headers: Headers): TelemetryTags {
  const record =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const rawCard =
    (typeof record?.card_id === 'string' ? record.card_id : undefined) ??
    (typeof record?.cardId === 'string' ? record.cardId : undefined) ??
    headers.get('x-intentmeans-card-id') ??
    undefined;
  const rawArm =
    (typeof record?.arm === 'string' ? record.arm : undefined) ??
    headers.get('x-intentmeans-arm') ??
    undefined;
  const cardId = rawCard && rawCard.trim().length > 0 ? rawCard.trim().slice(0, 128) : null;
  const arm = rawArm === 'sidecar' || rawArm === 'control' ? rawArm : null;
  if (!record || name === 'get_telemetry_summary') {
    return { cardId, arm, body };
  }
  const stripped = { ...record };
  delete stripped.card_id;
  delete stripped.cardId;
  delete stripped.arm;
  return { cardId, arm, body: stripped };
}

function approxTokensOf(value: unknown): number {
  try {
    return Math.ceil(JSON.stringify(value ?? null).length / 4);
  } catch {
    return 0;
  }
}

async function recordToolTelemetry(
  runtime: Runtime,
  entry: {
    projectId: string | null;
    toolName: string;
    cardId: string | null;
    arm: 'sidecar' | 'control' | null;
    latencyMs: number;
    approxTokens: number;
    outcome: string;
  },
): Promise<void> {
  try {
    await runtime.db.query(
      `INSERT INTO tool_telemetry (project_id, tool_name, card_id, arm, latency_ms, approx_tokens, outcome)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entry.projectId,
        entry.toolName,
        entry.cardId,
        entry.arm,
        Math.max(0, Math.round(entry.latencyMs)),
        Math.max(0, Math.round(entry.approxTokens)),
        entry.outcome,
      ],
    );
  } catch {
    // Telemetry is append-only measurement; it must never fail a tool call.
    return;
  }
}

type TelemetryRow = {
  tool_name: string;
  card_id: string | null;
  arm: string | null;
  latency_ms: number;
  approx_tokens: number;
  outcome: string;
};

// Summaries read matching rows in id batches of this size instead of one
// capped query, so projects with more calls than this are still summarised
// in full.
const TELEMETRY_READ_BATCH = 10000;

// Setup tools are typed against TOOL_NAMES (plus the `init` alias) so a
// renamed tool fails typecheck instead of silently changing classification.
// `get_telemetry_summary` itself is setup, even when called with a card id.
const SETUP_TOOL_NAMES = [
  'create_project',
  'init',
  'upsert_profile',
  'register_repo',
  'unregister_repo',
  'set_enforcement_status',
  'create_principal',
  'revoke_principal',
  'issue_token',
  'revoke_token',
  'unfreeze_principal',
  'upsert_intent',
  'add_watch_paths',
  'upsert_bounded_context',
  'archive_bounded_context',
  'upsert_glossary_term',
  'archive_glossary_term',
  'register_agent_persona',
  'get_telemetry_summary',
] as const satisfies readonly ((typeof TOOL_NAMES)[number] | 'init')[];

const SETUP_TOOLS: ReadonlySet<string> = new Set(SETUP_TOOL_NAMES);

type TelemetryClass = 'setup' | 'card_runs' | 'unattributed';

function classifyTelemetryRow(row: TelemetryRow): TelemetryClass {
  if (SETUP_TOOLS.has(row.tool_name)) {
    return 'setup';
  }
  if (row.card_id !== null && row.card_id.trim().length > 0) {
    return 'card_runs';
  }
  return 'unattributed';
}

function percentile95(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index] ?? 0;
}

function summariseTelemetryRows(rows: TelemetryRow[]) {
  const errorCount = rows.filter((row) => row.outcome !== 'ok').length;
  const tokens = rows.map((row) => row.approx_tokens);
  return {
    count: rows.length,
    error_count: errorCount,
    availability: rows.length === 0 ? 1 : (rows.length - errorCount) / rows.length,
    p95_latency_ms: percentile95(rows.map((row) => row.latency_ms)),
    avg_approx_tokens:
      tokens.length === 0 ? 0 : tokens.reduce((sum, value) => sum + value, 0) / tokens.length,
    // A reduce rather than Math.max(...tokens): summaries now cover every
    // matching row, and spreading very large arrays can overflow the call
    // argument limit.
    max_approx_tokens: tokens.reduce((max, value) => Math.max(max, value), 0),
  };
}

function summariseTelemetryBlock(rows: TelemetryRow[]) {
  const summary = summariseTelemetryRows(rows);
  const errorsByCode = new Map<string, number>();
  for (const row of rows) {
    if (row.outcome !== 'ok') {
      errorsByCode.set(row.outcome, (errorsByCode.get(row.outcome) ?? 0) + 1);
    }
  }
  const errors_by_code: Record<string, number> = {};
  for (const code of [...errorsByCode.keys()].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    errors_by_code[code] = errorsByCode.get(code) ?? 0;
  }
  return {
    ...summary,
    availability: rows.length === 0 ? null : summary.availability,
    errors_by_code,
  };
}

async function getTelemetrySummary(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown ?? {});
  const armFilter = optionalEnum(body, 'arm', ['sidecar', 'control']);
  const cardFilter = optionalString(body, 'card_id');
  const toolFilter = optionalString(body, 'tool_name');
  const clauses: string[] = ['project_id = $1'];
  const params: unknown[] = [principal.projectId];
  const filters: Array<[string, string | undefined]> = [
    ['arm', armFilter],
    ['card_id', cardFilter],
    ['tool_name', toolFilter],
  ];
  for (const [column, value] of filters) {
    if (value !== undefined) {
      params.push(value);
      clauses.push(`${column} = $${params.length}`);
    }
  }
  // Read every matching row in id batches: a single LIMIT would summarise
  // the oldest rows forever and hide new errors, latency and cards from
  // owners once a project exceeds the batch size. The read is bounded by
  // the max id present when the summary starts, so calls recorded while the
  // summary runs cannot extend it mid-read.
  const boundRows = await runtime.db.query(
    `SELECT MAX(id) AS max_id FROM tool_telemetry WHERE ${clauses.join(' AND ')}`,
    params,
  );
  const maxId = asNumberOrNull(boundRows[0]?.max_id);
  const rows: TelemetryRow[] = [];
  if (maxId !== null) {
    let lastId = 0;
    for (;;) {
      const batch = await runtime.db.query(
        `SELECT id, tool_name, card_id, arm, latency_ms, approx_tokens, outcome
         FROM tool_telemetry
         WHERE ${clauses.join(' AND ')}
           AND id > $${params.length + 1} AND id <= $${params.length + 2}
         ORDER BY id ASC LIMIT ${TELEMETRY_READ_BATCH}`,
        [...params, lastId, maxId],
      );
      for (const row of batch) {
        lastId = asNumber(row.id);
        rows.push({
          tool_name: asString(row.tool_name),
          card_id: asStringOrNull(row.card_id),
          arm: asStringOrNull(row.arm),
          latency_ms: asNumber(row.latency_ms),
          approx_tokens: asNumber(row.approx_tokens),
          outcome: asString(row.outcome),
        });
      }
      if (batch.length < TELEMETRY_READ_BATCH) {
        break;
      }
    }
  }
  const groupBy = (keyOf: (row: TelemetryRow) => string) => {
    const groups = new Map<string, TelemetryRow[]>();
    for (const row of rows) {
      const key = keyOf(row);
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
    return [...groups.entries()]
      .map(([key, groupRows]) => ({ key, ...summariseTelemetryRows(groupRows) }))
      .sort((a, b) => a.key.localeCompare(b.key));
  };
  const overall = summariseTelemetryRows(rows);
  const rowsByClass: Record<TelemetryClass, TelemetryRow[]> = {
    setup: [],
    card_runs: [],
    unattributed: [],
  };
  for (const row of rows) {
    rowsByClass[classifyTelemetryRow(row)].push(row);
  }
  return {
    total_calls: overall.count,
    error_count: overall.error_count,
    availability: overall.availability,
    p95_latency_ms: overall.p95_latency_ms,
    avg_approx_tokens: overall.avg_approx_tokens,
    max_approx_tokens: overall.max_approx_tokens,
    setup: summariseTelemetryBlock(rowsByClass.setup),
    card_runs: summariseTelemetryBlock(rowsByClass.card_runs),
    unattributed: summariseTelemetryBlock(rowsByClass.unattributed),
    tools: groupBy((row) => row.tool_name).map((entry) => ({
      tool_name: entry.key,
      count: entry.count,
      error_count: entry.error_count,
      availability: entry.availability,
      p95_latency_ms: entry.p95_latency_ms,
      avg_approx_tokens: entry.avg_approx_tokens,
      max_approx_tokens: entry.max_approx_tokens,
    })),
    by_arm: groupBy((row) => row.arm ?? 'unspecified').map((entry) => ({
      arm: entry.key,
      count: entry.count,
      error_count: entry.error_count,
      availability: entry.availability,
      p95_latency_ms: entry.p95_latency_ms,
      avg_approx_tokens: entry.avg_approx_tokens,
      max_approx_tokens: entry.max_approx_tokens,
    })),
    by_card: groupBy((row) => row.card_id ?? 'unspecified').map((entry) => ({
      card_id: entry.key,
      count: entry.count,
      error_count: entry.error_count,
      availability: entry.availability,
      p95_latency_ms: entry.p95_latency_ms,
      avg_approx_tokens: entry.avg_approx_tokens,
      max_approx_tokens: entry.max_approx_tokens,
    })),
  };
}

const M2_TOOLS = new Set(['check_alignment']);

export const TOOL_NAMES = [
  'create_project',
  'upsert_profile',
  'register_repo',
  'unregister_repo',
  'set_enforcement_status',
  'get_repo_status',
  'create_principal',
  'revoke_principal',
  'issue_token',
  'revoke_token',
  'upsert_intent',
  'get_intent_context',
  'claim_branch_scope',
  'release_branch_scope',
  'record_evidence',
  'grant_exception',
  'revoke_exception',
  'reevaluate_pr',
  'unfreeze_principal',
  'promote_pr',
  'decision',
  'get_decision',
  'select_winner',
  'get_tasting_flight',
  'record_note',
  'list_evidence',
  'list_notes',
  'add_watch_paths',
  'register_agent_persona',
  'list_agent_personas',
  'get_console_state',
  'confirm_human_verdict',
  'list_bounded_contexts',
  'upsert_bounded_context',
  'archive_bounded_context',
  'list_glossary_terms',
  'upsert_glossary_term',
  'archive_glossary_term',
  'get_telemetry_summary',
] as const;

export const WORKER_MCP_TOOLS = [
  'get_intent_context',
  'get_repo_status',
  'claim_branch_scope',
  'release_branch_scope',
  'record_evidence',
  'decision',
  'get_decision',
  'record_note',
  'list_evidence',
  'list_notes',
  'register_agent_persona',
  'list_agent_personas',
  'get_console_state',
  'list_bounded_contexts',
  'list_glossary_terms',
] as const;

export const CLOSER_MCP_TOOLS = [
  'get_intent_context',
  'get_repo_status',
  'record_evidence',
  'get_decision',
  'select_winner',
  'get_tasting_flight',
  'list_evidence',
  'list_notes',
  'list_agent_personas',
  'get_console_state',
  'confirm_human_verdict',
  'list_bounded_contexts',
  'list_glossary_terms',
] as const;

async function dispatchToolCore(
  runtime: Runtime,
  name: string,
  body: unknown,
  headers: Headers,
  onProject: (projectId: string) => void,
): Promise<unknown> {
  if (M2_TOOLS.has(name)) {
    throw new IntentMeansError('VALIDATION_ERROR', `${name} ships in M2`);
  }
  if (name === 'create_project' || name === 'init') {
    return createProject(runtime, body, headers);
  }
  const principal = await authenticateBearer(runtime.db, headers.get('authorization'));
  onProject(principal.projectId);
  const persona = personaFromUnknown(body);
  if (persona && (principal.role === 'worker' || principal.role === 'owner')) {
    await applyAgentPersona(runtime.db, principal, persona);
  }
  if (principal.role === 'worker' && WORKER_MUTATION_TOOLS.has(name)) {
    checkWorkerRateLimit(principal.tokenId);
  }
  switch (name) {
    case 'upsert_profile':
      return upsertProfile(runtime, principal, body);
    case 'register_repo':
      return registerRepo(runtime, principal, body);
    case 'unregister_repo':
      return unregisterRepo(runtime, principal, body);
    case 'set_enforcement_status':
      return setEnforcementStatus(runtime, principal, body);
    case 'get_repo_status':
      return getRepoStatus(runtime, principal, body);
    case 'create_principal':
      return createPrincipal(runtime, principal, body);
    case 'revoke_principal':
      return revokePrincipal(runtime, principal, body);
    case 'issue_token':
      return issueTokenTool(runtime, principal, body);
    case 'revoke_token':
      return revokeToken(runtime, principal, body);
    case 'upsert_intent':
      return upsertIntent(runtime, principal, body);
    case 'get_intent_context':
      return getIntentContext(runtime, principal, body);
    case 'claim_branch_scope':
      return claimBranchScope(runtime, principal, body);
    case 'release_branch_scope':
      return releaseBranchScope(runtime, principal, body);
    case 'record_evidence':
      return recordEvidence(runtime, principal, body);
    case 'grant_exception':
      return grantException(runtime, principal, body);
    case 'revoke_exception':
      return revokeException(runtime, principal, body);
    case 'reevaluate_pr':
      return reevaluatePr(runtime, principal, body);
    case 'unfreeze_principal':
      return unfreezePrincipal(runtime, principal, body);
    case 'promote_pr':
      return promotePr(runtime, principal, body);
    case 'decision':
      return mutateDecision(runtime, principal, body);
    case 'get_decision':
      return getDecision(runtime, principal, body);
    case 'select_winner':
      return selectWinner(runtime, principal, body);
    case 'get_tasting_flight':
      return getTastingFlight(runtime, principal, body);
    case 'record_note':
      return recordNote(runtime, principal, body);
    case 'list_evidence':
      return listEvidence(runtime, principal, body);
    case 'list_notes':
      return listNotes(runtime, principal, body);
    case 'add_watch_paths':
      return addWatchPaths(runtime, principal, body);
    case 'register_agent_persona':
      return registerAgentPersona(runtime.db, principal, body);
    case 'list_agent_personas':
      return listAgentPersonas(runtime.db, principal);
    case 'get_console_state':
      return getConsoleState(runtime, principal, body);
    case 'confirm_human_verdict':
      return confirmHumanVerdict(runtime, principal, body);
    case 'list_bounded_contexts':
      return listBoundedContexts(runtime, principal, body);
    case 'upsert_bounded_context':
      return upsertBoundedContext(runtime, principal, body);
    case 'archive_bounded_context':
      return archiveBoundedContext(runtime, principal, body);
    case 'list_glossary_terms':
      return listGlossaryTerms(runtime, principal, body);
    case 'upsert_glossary_term':
      return upsertGlossaryTerm(runtime, principal, body);
    case 'archive_glossary_term':
      return archiveGlossaryTerm(runtime, principal, body);
    case 'get_telemetry_summary':
      return getTelemetrySummary(runtime, principal, body);
    default:
      throw new IntentMeansError('NOT_FOUND', `Unknown tool ${name}`);
  }
}

export async function dispatchTool(
  runtime: Runtime,
  name: string,
  body: unknown,
  headers: Headers,
): Promise<unknown> {
  const startedAt = Date.now();
  const tags = telemetryTagsFrom(name, body, headers);
  let projectId: string | null = null;
  let outcome = 'ok';
  let resultForTokens: unknown = null;
  try {
    const result = await dispatchToolCore(runtime, name, tags.body, headers, (id) => {
      projectId = id;
    });
    resultForTokens = result;
    if (
      projectId === null &&
      result &&
      typeof result === 'object' &&
      'project_id' in result &&
      typeof (result as { project_id: unknown }).project_id === 'string'
    ) {
      projectId = (result as { project_id: string }).project_id;
    }
    return result;
  } catch (error) {
    outcome = error instanceof IntentMeansError ? error.code : 'INTERNAL';
    resultForTokens = {
      error: outcome,
      message: error instanceof Error ? error.message : 'error',
    };
    throw error;
  } finally {
    await recordToolTelemetry(runtime, {
      projectId,
      toolName: name,
      cardId: tags.cardId,
      arm: tags.arm,
      latencyMs: Date.now() - startedAt,
      approxTokens: approxTokensOf(resultForTokens),
      outcome,
    });
  }
}
