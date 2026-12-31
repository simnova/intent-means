import type { SqlClient } from '@intentmeans/db';
import {
  constraintSatisfied,
  type DecisionRecord,
  decisionCertifiedPrefixes,
  defaultWinnerId,
  ENVIRONMENT_TIERS,
  type EnvironmentTier,
  findContender,
  IntentMeansError,
  mintContenderIds,
  pathTreeSha,
  publicDecision,
  type ReviewSurface,
  randomId,
  reviewSurfaceSatisfies,
} from '@intentmeans/kernel';
import {
  type AuthPrincipal,
  closerAllowsConstraint,
  closerAllowsSurface,
  requireOwner,
  requireRole,
} from './auth.js';
import { enqueueProjectPrs, recordEvent } from './events.js';
import { loadRepoByGithubId, resolveHumanVerdictHeadSha } from './human-verdict-sha.js';
import {
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  rowDecision,
  rowIntent,
  rowProfile,
} from './json.js';
import { isLegacyNullReviewSurface, reviewSurfaceLegacyCutoffMs } from './review-surface.js';
import { pathLookupFor, type Runtime, toleratesMissingWatchPaths } from './runtime.js';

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

async function loadDecision(db: SqlClient, projectId: string, decisionId: string) {
  const rows = await db.query(`SELECT * FROM decisions WHERE project_id = $1 AND id = $2`, [
    projectId,
    decisionId,
  ]);
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown decision');
  }
  return rowDecision(row);
}

async function nextDecisionId(db: SqlClient, projectId: string): Promise<string> {
  const rows = await db.query(`SELECT id FROM decisions WHERE project_id = $1`, [projectId]);
  let max = 0;
  for (const row of rows) {
    const match = asString(row.id).match(/^D-(\d+)$/);
    if (match?.[1]) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return `D-${max + 1}`;
}

async function verifyContenderRefs(
  runtime: Runtime,
  db: SqlClient,
  projectId: string,
  contenders: Array<{ github_repo_id: number; ref: string }>,
  allowUnconfigured = false,
): Promise<boolean[]> {
  const verified: boolean[] = [];
  for (const contender of contenders) {
    const repos = await db.query(
      `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
      [projectId, contender.github_repo_id],
    );
    const repo = repos[0];
    if (!repo) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown repo for contender');
    }
    let sha: string | null;
    try {
      sha = await runtime.github.resolveRef(
        asNumber(repo.installation_id),
        asString(repo.repo_full_name),
        contender.ref,
      );
    } catch (error) {
      // Opening a Decision is a note-grade write: without a GitHub App it may
      // proceed unverified (ref_verified=false). Finishing and certifying a
      // Decision re-verify strictly, so no correctness gate is bypassed.
      if (
        allowUnconfigured &&
        error instanceof IntentMeansError &&
        error.code === 'SERVICE_UNAVAILABLE'
      ) {
        verified.push(false);
        continue;
      }
      throw error;
    }
    if (!sha) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `contender ref ${contender.ref} is not verified`,
      );
    }
    verified.push(true);
  }
  return verified;
}

async function casDecision(
  db: SqlClient,
  projectId: string,
  decisionId: string,
  expectedVersion: number,
  patch: {
    status?: string;
    provisional_contender_id?: string | null;
    verdict?: unknown;
    budget?: unknown;
    contenders?: unknown;
  },
): Promise<DecisionRecord> {
  const current = await loadDecision(db, projectId, decisionId);
  if (current.version !== expectedVersion) {
    throw new IntentMeansError('VERSION_CONFLICT', 'expected_version does not match');
  }
  const nextVersion = current.version + 1;
  const updated = await db.query(
    `UPDATE decisions
     SET status = $4,
         provisional_contender_id = $5,
         verdict = $6::jsonb,
         budget = $7::jsonb,
         contenders = $8::jsonb,
         version = $9
     WHERE project_id = $1 AND id = $2 AND version = $3
     RETURNING *`,
    [
      projectId,
      decisionId,
      expectedVersion,
      patch.status ?? current.status,
      patch.provisional_contender_id === undefined
        ? current.provisional_contender_id
        : patch.provisional_contender_id,
      JSON.stringify(patch.verdict === undefined ? current.verdict : patch.verdict),
      JSON.stringify(patch.budget === undefined ? current.budget : patch.budget),
      JSON.stringify(patch.contenders === undefined ? current.contenders : patch.contenders),
      nextVersion,
    ],
  );
  if (!updated[0]) {
    throw new IntentMeansError('VERSION_CONFLICT', 'decision version CAS failed');
  }
  return rowDecision(updated[0]);
}

export async function getDecision(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown);
  const decision = await loadDecision(
    runtime.db,
    principal.projectId,
    requireString(body, 'decision_id'),
  );
  return { decision: publicDecision(decision) };
}

export async function mutateDecision(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  const body = asObject(bodyUnknown);
  const action = requireString(body, 'action');
  if (action === 'open') {
    return openDecision(runtime, principal, body);
  }
  requireRole(principal, ['owner', 'worker']);
  const decisionId = requireString(body, 'decision_id');
  const expectedVersion = requireNumber(body, 'expected_version');
  const decision = await loadDecision(runtime.db, principal.projectId, decisionId);

  if (action === 'finish') {
    if (decision.status !== 'open') {
      throw new IntentMeansError('VALIDATION_ERROR', 'finish requires status open');
    }
    await verifyContenderRefs(runtime, runtime.db, principal.projectId, decision.contenders);
    const updated = await runtime.db.transaction(async (tx) => {
      const next = await casDecision(tx, principal.projectId, decisionId, expectedVersion, {
        status: 'awaiting_real_surface',
        contenders: decision.contenders.map((contender) => ({ ...contender, ref_verified: true })),
      });
      await afterDecisionChange(tx, principal, next);
      return next;
    });
    return { decision: publicDecision(updated) };
  }

  if (action === 'mark_provisional') {
    if (decision.status !== 'awaiting_real_surface') {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'mark_provisional requires status awaiting_real_surface',
      );
    }
    const contenderId = requireString(body, 'provisional_contender_id');
    if (!findContender(decision, contenderId)) {
      throw new IntentMeansError('VALIDATION_ERROR', 'unknown provisional_contender_id');
    }
    const updated = await runtime.db.transaction(async (tx) => {
      const next = await casDecision(tx, principal.projectId, decisionId, expectedVersion, {
        provisional_contender_id: contenderId,
      });
      await afterDecisionChange(tx, principal, next);
      return next;
    });
    return { decision: publicDecision(updated) };
  }

  if (action === 'reopen') {
    if (decision.status !== 'revisit_flagged') {
      throw new IntentMeansError('VALIDATION_ERROR', 'reopen requires status revisit_flagged');
    }
    const updated = await runtime.db.transaction(async (tx) => {
      const locked = await tx.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        principal.projectId,
      ]);
      const project = locked[0];
      if (!project) {
        throw new IntentMeansError('NOT_FOUND', 'Unknown project');
      }
      const profile = rowProfile(project);
      await assertOpenDecisionCapacity(tx, principal.projectId, profile);
      const next = await casDecision(tx, principal.projectId, decisionId, expectedVersion, {
        status: 'open',
        verdict: null,
      });
      await afterDecisionChange(tx, principal, next);
      return next;
    });
    return { decision: publicDecision(updated) };
  }

  if (action === 'flag_revisit') {
    requireOwner(principal);
    if (decision.status !== 'certified') {
      throw new IntentMeansError('VALIDATION_ERROR', 'flag_revisit requires status certified');
    }
    const updated = await runtime.db.transaction(async (tx) => {
      const next = await casDecision(tx, principal.projectId, decisionId, expectedVersion, {
        status: 'revisit_flagged',
      });
      await afterDecisionChange(tx, principal, next);
      return next;
    });
    return { decision: publicDecision(updated) };
  }

  if (action === 'retire') {
    requireOwner(principal);
    const updated = await runtime.db.transaction(async (tx) => {
      const next = await casDecision(tx, principal.projectId, decisionId, expectedVersion, {
        status: 'retired',
        provisional_contender_id: null,
      });
      await afterDecisionChange(tx, principal, next);
      return next;
    });
    return { decision: publicDecision(updated) };
  }

  throw new IntentMeansError('VALIDATION_ERROR', `unknown decision action ${action}`);
}

async function assertOpenDecisionCapacity(
  tx: SqlClient,
  projectId: string,
  profile: { attention_budget: { max_open_real_surface: number } },
): Promise<void> {
  const open = await tx.query(
    `SELECT id FROM decisions
     WHERE project_id = $1 AND status IN ('open', 'awaiting_real_surface')`,
    [projectId],
  );
  if (open.length >= profile.attention_budget.max_open_real_surface) {
    throw new IntentMeansError('WIP_CAP_EXCEEDED', 'max_open_real_surface exceeded');
  }
}

async function openDecision(
  runtime: Runtime,
  principal: AuthPrincipal,
  body: Json,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker']);
  const outcomeId = requireString(body, 'outcome_id');
  const surfaceId = requireString(body, 'surface');
  const question = requireString(body, 'question');
  const rawContenders = Array.isArray(body.contenders) ? body.contenders : [];
  if (rawContenders.length === 0) {
    throw new IntentMeansError('VALIDATION_ERROR', 'contenders must contain at least one entry');
  }
  return runtime.db.transaction(async (tx) => {
    const locked = await tx.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      principal.projectId,
    ]);
    const project = locked[0];
    if (!project) {
      throw new IntentMeansError('NOT_FOUND', 'Unknown project');
    }
    const profile = rowProfile(project);
    if (!profile.surfaces.some((surface) => surface.id === surfaceId)) {
      throw new IntentMeansError('VALIDATION_ERROR', 'surface must exist in profile.surfaces');
    }
    await assertOpenDecisionCapacity(tx, principal.projectId, profile);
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
    let constraintIds: string[];
    if (
      principal.role === 'owner' &&
      body.constraint_ids !== undefined &&
      body.constraint_ids !== null
    ) {
      if (!Array.isArray(body.constraint_ids)) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'constraint_ids must be an array of strings',
        );
      }
      const badEntries = body.constraint_ids.filter((entry) => typeof entry !== 'string');
      if (badEntries.length > 0) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `constraint_ids entries must be strings: ${badEntries.map((entry) => JSON.stringify(entry)).join(', ')}`,
        );
      }
      const requested = body.constraint_ids as string[];
      const activeIds = new Set(
        intent.constraints
          .filter((constraint) => constraint.status === 'active')
          .map((constraint) => constraint.id),
      );
      const unknown = requested.filter((id) => !activeIds.has(id));
      if (unknown.length > 0) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `constraint_ids reference unknown or inactive constraints: ${[...new Set(unknown)].join(', ')}`,
        );
      }
      constraintIds = [...new Set(requested)];
    } else {
      constraintIds = intent.constraints
        .filter((constraint) => constraint.status === 'active' && constraint.surface === surfaceId)
        .map((constraint) => constraint.id);
    }
    let budget: { max_rounds: number } | null = null;
    if (body.budget && typeof body.budget === 'object') {
      const maxRounds = (body.budget as { max_rounds?: unknown }).max_rounds;
      if (typeof maxRounds !== 'number' || !Number.isInteger(maxRounds) || maxRounds < 1) {
        throw new IntentMeansError('VALIDATION_ERROR', 'budget.max_rounds must be an integer >= 1');
      }
      budget = { max_rounds: maxRounds };
    }
    if (rawContenders.length >= 2 && !budget) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        'budget.max_rounds is required for cage-match Decisions',
      );
    }
    const decisionId = await nextDecisionId(tx, principal.projectId);
    const minted = mintContenderIds(decisionId, rawContenders.length);
    const contenders = rawContenders.map((entry, index) => {
      if (!entry || typeof entry !== 'object') {
        throw new IntentMeansError('VALIDATION_ERROR', 'contender must be an object');
      }
      const row = entry as Record<string, unknown>;
      if (
        typeof row.label !== 'string' ||
        typeof row.github_repo_id !== 'number' ||
        typeof row.ref !== 'string'
      ) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          'contender requires label, github_repo_id, and ref',
        );
      }
      return {
        id: minted[index]!,
        label: row.label,
        github_repo_id: row.github_repo_id,
        ref: row.ref,
        ref_verified: false,
        ...(typeof row.launch_handle === 'string' ? { launch_handle: row.launch_handle } : {}),
      };
    });
    const verifiedFlags = await verifyContenderRefs(
      runtime,
      tx,
      principal.projectId,
      contenders,
      true,
    );
    const verified = contenders.map((contender, contenderIndex) => ({
      ...contender,
      ref_verified: verifiedFlags[contenderIndex] ?? false,
    }));
    const supersedesId = optionalString(body, 'supersedes_id') ?? null;
    if (supersedesId) {
      const superseded = await tx.query(
        `SELECT id FROM decisions WHERE project_id = $1 AND id = $2`,
        [principal.projectId, supersedesId],
      );
      if (superseded.length === 0) {
        throw new IntentMeansError('NOT_FOUND', `Unknown supersedes_id: ${supersedesId}`);
      }
    }
    await tx.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,'open',$6,$7::jsonb,$8::jsonb,NULL,NULL,$9::jsonb,$10,$11,1)`,
      [
        principal.projectId,
        decisionId,
        outcomeId,
        surfaceId,
        JSON.stringify(constraintIds),
        question,
        budget ? JSON.stringify(budget) : null,
        JSON.stringify(verified),
        JSON.stringify(Array.isArray(body.triggers) ? body.triggers : []),
        supersedesId,
        optionalString(body, 'external_ref') ?? null,
      ],
    );
    const created = await loadDecision(tx, principal.projectId, decisionId);
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'decision_changed',
      refId: decisionId,
      principalId: principal.principalId,
      payload: { action: 'open', version: 1 },
    });
    await enqueueProjectPrs(tx, principal.projectId);
    return { decision: publicDecision(created) };
  });
}

async function afterDecisionChange(
  db: SqlClient,
  principal: AuthPrincipal,
  decision: DecisionRecord,
): Promise<void> {
  await recordEvent(db, {
    projectId: principal.projectId,
    kind: 'decision_changed',
    refId: decision.id,
    principalId: principal.principalId,
    payload: { status: decision.status, version: decision.version },
  });
  await enqueueProjectPrs(db, principal.projectId);
}

export async function selectWinner(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'delegated_closer']);
  const body = asObject(bodyUnknown);
  const decisionId = requireString(body, 'decision_id');
  const expectedVersion = requireNumber(body, 'expected_version');
  const result = requireString(body, 'result');
  if (result !== 'pass' && result !== 'fail' && result !== 'tweak') {
    throw new IntentMeansError('VALIDATION_ERROR', 'result must be pass, fail, or tweak');
  }
  const rationale = requireString(body, 'rationale');
  const assumptions = Array.isArray(body.assumptions)
    ? body.assumptions.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const requestedReviewSurface = optionalString(body, 'review_surface');
  if (
    requestedReviewSurface !== undefined &&
    requestedReviewSurface !== 'web_reviewed' &&
    requestedReviewSurface !== 'headset_worn' &&
    requestedReviewSurface !== 'automated'
  ) {
    throw new IntentMeansError('VALIDATION_ERROR', 'review_surface is invalid');
  }
  if (requestedReviewSurface === 'automated') {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'review_surface automated cannot select a winner',
    );
  }
  // An omitted surface is stored unspecified (NULL), never silently
  // headset_worn: it cannot satisfy a headset_worn requirement (the
  // reviewSurfaceSatisfies call below defaults legacyNull to false for
  // this new verdict). Only an explicit headset_worn verdict satisfies a
  // worn requirement; a web-reviewed verdict must also be stated
  // explicitly.
  const reviewSurface: string | null = requestedReviewSurface ?? null;
  // Descriptive only: validated and stored on the evidence row (and in
  // the verdict when given), but never consulted by any gate below.
  const requestedEnvironmentTier = optionalString(body, 'environment_tier');
  if (
    requestedEnvironmentTier !== undefined &&
    !(ENVIRONMENT_TIERS as readonly string[]).includes(requestedEnvironmentTier)
  ) {
    throw new IntentMeansError('VALIDATION_ERROR', 'environment_tier is invalid');
  }
  const environmentTier: string | null = requestedEnvironmentTier ?? null;
  const decision = await loadDecision(runtime.db, principal.projectId, decisionId);
  if (decision.version !== expectedVersion) {
    throw new IntentMeansError('VERSION_CONFLICT', 'expected_version does not match');
  }
  if (decision.status !== 'awaiting_real_surface') {
    throw new IntentMeansError('VALIDATION_ERROR', 'select_winner requires awaiting_real_surface');
  }
  if (principal.role === 'delegated_closer') {
    if (!closerAllowsSurface(principal, decision.surface)) {
      throw new IntentMeansError('FORBIDDEN_SCOPE', 'decision.surface is outside closer_scope');
    }
    if (decision.constraint_ids.length === 0) {
      throw new IntentMeansError(
        'FORBIDDEN_SCOPE',
        'delegated_closer select_winner requires non-empty constraint_ids',
      );
    }
    if (!decision.constraint_ids.every((id) => closerAllowsConstraint(principal, id))) {
      throw new IntentMeansError(
        'FORBIDDEN_SCOPE',
        'decision.constraint_ids must be a subset of closer_scope',
      );
    }
  }

  const project = await loadProject(runtime.db, principal.projectId);
  const profile = rowProfile(project);
  const intent = await loadCurrentIntent(
    runtime.db,
    principal.projectId,
    asNumber(project.intent_version),
  );
  const surface = profile.surfaces.find((item) => item.id === decision.surface);
  if (!surface) {
    throw new IntentMeansError('VALIDATION_ERROR', 'decision surface missing from profile');
  }
  const kind =
    optionalString(body, 'kind') ??
    (surface.accepted_kinds.length === 1 ? surface.accepted_kinds[0] : undefined);
  if (!kind || !surface.accepted_kinds.includes(kind)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'kind must be in surface.accepted_kinds');
  }

  const suppliedWinnerId = optionalString(body, 'winner_id');
  if (suppliedWinnerId === undefined && decision.contenders.length >= 2) {
    const valid = decision.contenders.map((contender) => contender.id).join(', ');
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      `winner_id is required when a Decision has multiple contenders (valid: ${valid})`,
    );
  }
  const winnerId = suppliedWinnerId ?? defaultWinnerId(decision);
  const winner = findContender(decision, winnerId);
  if (!winner) {
    throw new IntentMeansError('VALIDATION_ERROR', 'unknown winner_id');
  }

  if (result === 'pass') {
    const decisionOutcome = intent.outcomes.find((item) => item.id === decision.outcome_id);
    const requiredSurfaces = [
      decisionOutcome?.requires_review_surface,
      ...decision.constraint_ids.map(
        (id) => intent.constraints.find((item) => item.id === id)?.requires_review_surface,
      ),
    ].filter((value): value is ReviewSurface => typeof value === 'string');
    for (const required of requiredSurfaces) {
      if (!reviewSurfaceSatisfies(required, reviewSurface)) {
        throw new IntentMeansError(
          'VALIDATION_ERROR',
          `review_surface ${reviewSurface ?? 'unspecified'} cannot satisfy a ${required} requirement`,
        );
      }
    }
  }

  let patch: {
    status?: string;
    provisional_contender_id?: string | null;
    verdict?: unknown;
    budget?: unknown;
  };
  let evidenceArgs: DecisionEvidenceArgs;

  if (result === 'pass') {
    const headSha = requireString(body, 'head_sha');
    const resolved = await resolveHumanVerdictHeadSha(
      runtime,
      principal.projectId,
      winner.github_repo_id,
      headSha,
    );
    const repo = await loadRepoByGithubId(runtime.db, principal.projectId, winner.github_repo_id);
    if (principal.role === 'delegated_closer') {
      const evidence = await runtime.db.query(`SELECT * FROM evidence WHERE project_id = $1`, [
        principal.projectId,
      ]);
      const legacyCutoff = await reviewSurfaceLegacyCutoffMs(runtime.db);
      const lookup = pathLookupFor(
        runtime.github,
        asNumber(repo.installation_id),
        asString(repo.repo_full_name),
      );
      for (const constraintId of decision.constraint_ids) {
        const constraint = intent.constraints.find((item) => item.id === constraintId);
        if (!constraint) {
          throw new IntentMeansError('NOT_FOUND', `Unknown constraint ${constraintId}`);
        }
        const watchTreeShaByConstraint: Record<string, string> = {};
        if (constraint.watch_paths.length > 0) {
          const tree = await pathTreeSha(
            winner.github_repo_id,
            resolved,
            constraint.watch_paths,
            lookup,
          );
          watchTreeShaByConstraint[constraint.id] = tree.sha;
        }
        const satisfied = constraintSatisfied(constraint, {
          profile,
          evidence: evidence.map((item) => ({
            target_type: asString(item.target_type),
            target_id: asString(item.target_id),
            definition_sha256:
              typeof item.definition_sha256 === 'string' ? item.definition_sha256 : null,
            github_repo_id: asNumberOrNull(item.github_repo_id),
            head_sha: typeof item.head_sha === 'string' ? item.head_sha : null,
            watch_tree_sha: typeof item.watch_tree_sha === 'string' ? item.watch_tree_sha : null,
            tier: asString(item.tier),
            kind: asString(item.kind),
            result: asString(item.result),
            seq: asNumber(item.seq),
            review_surface: typeof item.review_surface === 'string' ? item.review_surface : null,
            review_surface_legacy: isLegacyNullReviewSurface(item.at, legacyCutoff),
          })),
          githubRepoId: winner.github_repo_id,
          watchTreeShaByConstraint,
        });
        if (!satisfied) {
          throw new IntentMeansError(
            'VALIDATION_ERROR',
            `constraint ${constraintId} is not satisfied at head_sha`,
          );
        }
      }
    }

    const scopes = await runtime.db.query(
      `SELECT paths FROM branch_scopes
       WHERE project_id = $1 AND decision_id = $2 AND contender_id = $3
         AND github_repo_id = $4 AND closed_at IS NULL
       ORDER BY CASE WHEN branch = $5 THEN 0 ELSE 1 END, id`,
      [principal.projectId, decision.id, winnerId, winner.github_repo_id, winner.ref],
    );
    const winningPaths = scopes[0] ? asJson<string[]>(scopes[0].paths) : null;
    const prefixes = decisionCertifiedPrefixes(
      decision,
      intent.constraints,
      winner.github_repo_id,
      winningPaths,
    );
    const lookup = pathLookupFor(
      runtime.github,
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
    );
    const tree = await pathTreeSha(winner.github_repo_id, resolved, prefixes, lookup);
    // A tree of only missing paths hashes the same at every commit that lacks
    // them, so certifying it would let later unreviewed commits keep this verdict.
    if (tree.allMissing && !toleratesMissingWatchPaths()) {
      throw new IntentMeansError(
        'ALL_WATCH_PATHS_MISSING',
        `None of the certified paths exist at head_sha: ${prefixes.map((entry) => entry.prefix).join(', ')}`,
      );
    }
    const verdict = {
      winner_id: winnerId,
      github_repo_id: winner.github_repo_id,
      head_sha: resolved,
      certified_tree_sha: tree.sha,
      certified_prefixes: prefixes.map((entry) => entry.prefix),
      certified_prefixes_from:
        decisionCertifiedPrefixes(decision, intent.constraints, winner.github_repo_id, null)
          .length > 0
          ? ('constraints' as const)
          : ('scope' as const),
      result: 'pass' as const,
      rationale,
      assumptions,
      tier: 'real_surface_verdict' as const,
      actor_id: principal.principalId,
      at: new Date().toISOString(),
      ...(reviewSurface
        ? { review_surface: reviewSurface as 'web_reviewed' | 'headset_worn' }
        : {}),
      ...(environmentTier ? { environment_tier: environmentTier as EnvironmentTier } : {}),
    };
    patch = { status: 'certified', provisional_contender_id: null, verdict };
    evidenceArgs = {
      decision,
      targetType: 'decision',
      targetId: decision.id,
      githubRepoId: winner.github_repo_id,
      headSha: resolved,
      watchTreeSha: tree.sha,
      kind,
      uri: optionalString(body, 'uri') ?? `decision://${decision.id}/v${decision.version}`,
      result: 'pass',
      summary: rationale,
      reviewSurface,
      environmentTier,
    };
  } else if (result === 'tweak') {
    const suppliedHeadSha = optionalString(body, 'head_sha') ?? null;
    const headSha =
      suppliedHeadSha === null
        ? null
        : await resolveHumanVerdictHeadSha(
            runtime,
            principal.projectId,
            winner.github_repo_id,
            suppliedHeadSha,
          );
    const budget = decision.budget
      ? { max_rounds: decision.budget.max_rounds + 2 }
      : decision.budget;
    patch = { status: 'open', provisional_contender_id: null, verdict: null, budget };
    evidenceArgs = {
      decision,
      targetType: 'decision',
      targetId: decision.id,
      githubRepoId: winner.github_repo_id,
      headSha,
      watchTreeSha: null,
      kind,
      uri: optionalString(body, 'uri') ?? `decision://${decision.id}/v${decision.version}`,
      result: 'partial',
      summary: rationale,
      reviewSurface,
      environmentTier,
    };
  } else {
    const suppliedHeadSha = optionalString(body, 'head_sha') ?? null;
    const headSha =
      suppliedHeadSha === null
        ? null
        : await resolveHumanVerdictHeadSha(
            runtime,
            principal.projectId,
            winner.github_repo_id,
            suppliedHeadSha,
          );
    patch = {
      status: 'retired',
      provisional_contender_id: null,
      verdict: {
        winner_id: winnerId,
        result: 'fail',
        rationale,
        assumptions,
        tier: 'real_surface_verdict',
        actor_id: principal.principalId,
        at: new Date().toISOString(),
        ...(reviewSurface
          ? { review_surface: reviewSurface as 'web_reviewed' | 'headset_worn' }
          : {}),
        ...(environmentTier ? { environment_tier: environmentTier as EnvironmentTier } : {}),
      },
    };
    evidenceArgs = {
      decision,
      targetType: 'decision',
      targetId: decision.id,
      githubRepoId: winner.github_repo_id,
      headSha,
      watchTreeSha: null,
      kind,
      uri: optionalString(body, 'uri') ?? `decision://${decision.id}/v${decision.version}`,
      result: 'fail',
      summary: rationale,
      reviewSurface,
      environmentTier,
    };
  }

  return runtime.db.transaction(async (tx) => {
    const updated = await casDecision(tx, principal.projectId, decisionId, expectedVersion, patch);
    const evidenceId = await insertDecisionEvidence(tx, principal, evidenceArgs);
    await afterDecisionChange(tx, principal, updated);
    return { decision: publicDecision(updated), evidence_id: evidenceId };
  });
}

type DecisionEvidenceArgs = {
  decision: DecisionRecord;
  targetType: 'decision' | 'contender';
  targetId: string;
  githubRepoId: number | null;
  headSha: string | null;
  watchTreeSha: string | null;
  kind: string;
  uri: string;
  result: string;
  summary: string;
  reviewSurface?: string | null;
  environmentTier?: string | null;
};

async function insertDecisionEvidence(
  db: SqlClient,
  principal: AuthPrincipal,
  args: DecisionEvidenceArgs,
): Promise<string> {
  const evidenceId = randomId('ev');
  await db.query(
    `INSERT INTO evidence (project_id, id, definition_sha256, github_repo_id, head_sha, watch_tree_sha, target_type, target_id, tier, kind, uri, metrics, result, actor_id, summary, review_surface, environment_tier)
     VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,'real_surface_verdict',$8,$9,'{}'::jsonb,$10,$11,$12,$13,$14)`,
    [
      principal.projectId,
      evidenceId,
      args.githubRepoId,
      args.headSha,
      args.watchTreeSha,
      args.targetType,
      args.targetId,
      args.kind,
      args.uri,
      args.result,
      principal.principalId,
      args.summary,
      args.reviewSurface ?? null,
      args.environmentTier ?? null,
    ],
  );
  return evidenceId;
}
