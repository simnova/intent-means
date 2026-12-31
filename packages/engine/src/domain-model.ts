import type { SqlClient } from '@intentmeans/db';
import {
  type BoundedContext,
  type CoChangePair,
  type CoChangeWarning,
  crossedBoundedContexts,
  evaluateCoChangePairs,
  type GlossaryTerm,
  IntentMeansError,
  parseBoundedContextInput,
  parseGlossaryTermInput,
  parseSlug,
  publicBoundedContext,
  publicGlossaryTerm,
} from '@intentmeans/kernel';
import { type AuthPrincipal, requireOwner, requireRole } from './auth.js';
import { recordEvent } from './events.js';
import { asIso, asJson, asString, asStringOrNull } from './json.js';
import { OPENCLOUDXR_CO_CHANGE_PAIRS, OPENCLOUDXR_PROJECT_ID } from './opencloudxr-model.js';
import type { Runtime } from './runtime.js';

type Json = Record<string, unknown>;

function asObject(input: unknown): Json {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Request body must be an object');
  }
  return input as Json;
}

function asStringArray(value: unknown): string[] {
  if (!value) {
    return [];
  }
  const parsed = typeof value === 'string' ? asJson<unknown>(value) : value;
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

function rowBoundedContext(row: Record<string, unknown>): BoundedContext {
  return {
    context_key: asString(row.context_key),
    name: asString(row.name),
    purpose: asString(row.purpose),
    watch_paths: asStringArray(row.watch_paths),
    owned_concepts: asStringArray(row.owned_concepts),
    upstream_contexts: asStringArray(row.upstream_contexts),
    downstream_contexts: asStringArray(row.downstream_contexts),
    status: asString(row.status) === 'archived' ? 'archived' : 'active',
    created_at: asIso(row.created_at),
    updated_at: asIso(row.updated_at),
  };
}

function rowGlossaryTerm(row: Record<string, unknown>): GlossaryTerm {
  return {
    term_key: asString(row.term_key),
    canonical_term: asString(row.canonical_term),
    definition: asString(row.definition),
    bounded_context_key: asStringOrNull(row.bounded_context_key),
    forbidden_aliases: asStringArray(row.forbidden_aliases),
    examples: asStringArray(row.examples),
    status: asString(row.status) === 'archived' ? 'archived' : 'active',
    created_at: asIso(row.created_at),
    updated_at: asIso(row.updated_at),
  };
}

export async function loadBoundedContexts(
  db: SqlClient,
  projectId: string,
  includeArchived = false,
): Promise<BoundedContext[]> {
  const rows = await db.query(
    includeArchived
      ? `SELECT * FROM bounded_contexts WHERE project_id = $1 ORDER BY context_key ASC`
      : `SELECT * FROM bounded_contexts WHERE project_id = $1 AND status = 'active' ORDER BY context_key ASC`,
    [projectId],
  );
  return rows.map((row) => rowBoundedContext(row));
}

export async function loadGlossaryTerms(
  db: SqlClient,
  projectId: string,
  includeArchived = false,
): Promise<GlossaryTerm[]> {
  const rows = await db.query(
    includeArchived
      ? `SELECT * FROM glossary_terms WHERE project_id = $1 ORDER BY term_key ASC`
      : `SELECT gt.*
         FROM glossary_terms gt
         LEFT JOIN bounded_contexts bc
           ON bc.project_id = gt.project_id
          AND bc.context_key = gt.bounded_context_key
         WHERE gt.project_id = $1
           AND gt.status = 'active'
           AND (gt.bounded_context_key IS NULL OR bc.status = 'active')
         ORDER BY gt.term_key ASC`,
    [projectId],
  );
  return rows.map((row) => rowGlossaryTerm(row));
}

function includeArchivedFlag(body: Json): boolean {
  return body.include_archived === true;
}

export async function listBoundedContexts(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown ?? {});
  const contexts = await loadBoundedContexts(
    runtime.db,
    principal.projectId,
    includeArchivedFlag(body),
  );
  return {
    bounded_contexts: contexts.map((context) => ({
      ...publicBoundedContext(context),
      created_at: context.created_at,
      updated_at: context.updated_at,
    })),
  };
}

export async function listGlossaryTerms(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  const body = asObject(bodyUnknown ?? {});
  const terms = await loadGlossaryTerms(runtime.db, principal.projectId, includeArchivedFlag(body));
  const contextKey =
    typeof body.bounded_context_key === 'string' ? body.bounded_context_key : undefined;
  const filtered =
    contextKey === undefined
      ? terms
      : terms.filter((term) => term.bounded_context_key === contextKey);
  return {
    glossary_terms: filtered.map((term) => ({
      ...publicGlossaryTerm(term),
      created_at: term.created_at,
      updated_at: term.updated_at,
    })),
  };
}

async function requireActiveContext(
  db: SqlClient,
  projectId: string,
  contextKey: string,
  termStatus: GlossaryTerm['status'],
): Promise<void> {
  const rows = await db.query<{ status: string }>(
    `SELECT status FROM bounded_contexts WHERE project_id = $1 AND context_key = $2`,
    [projectId, contextKey],
  );
  if (!rows[0]) {
    throw new IntentMeansError('NOT_FOUND', `Unknown bounded context ${contextKey}`);
  }
  if (termStatus === 'active' && rows[0].status !== 'active') {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      `Bounded context ${contextKey} is archived; active glossary terms require an active bounded context`,
    );
  }
}

async function queueOpenPrsForContextRefresh(db: SqlClient, projectId: string): Promise<void> {
  return db
    .query(
      `UPDATE pr_evaluations
       SET needs_eval = true,
           eval_generation = eval_generation + 1,
           next_run_at = now()
       WHERE project_id = $1 AND pr_state = 'open'`,
      [projectId],
    )
    .then(() => undefined);
}

export async function upsertBoundedContext(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const parsed = parseBoundedContextInput(asObject(bodyUnknown ?? {}));
  await runtime.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO bounded_contexts (
         project_id, context_key, name, purpose, watch_paths, owned_concepts,
         upstream_contexts, downstream_contexts, status, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9, now(), now())
       ON CONFLICT (project_id, context_key) DO UPDATE SET
         name = EXCLUDED.name,
         purpose = EXCLUDED.purpose,
         watch_paths = EXCLUDED.watch_paths,
         owned_concepts = EXCLUDED.owned_concepts,
         upstream_contexts = EXCLUDED.upstream_contexts,
         downstream_contexts = EXCLUDED.downstream_contexts,
         status = EXCLUDED.status,
         updated_at = now()`,
      [
        principal.projectId,
        parsed.context_key,
        parsed.name,
        parsed.purpose,
        JSON.stringify(parsed.watch_paths),
        JSON.stringify(parsed.owned_concepts),
        JSON.stringify(parsed.upstream_contexts),
        JSON.stringify(parsed.downstream_contexts),
        parsed.status,
      ],
    );
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'bounded_context_upserted',
      refId: parsed.context_key,
      principalId: principal.principalId,
    });
    await queueOpenPrsForContextRefresh(tx, principal.projectId);
  });
  const rows = await runtime.db.query(
    `SELECT * FROM bounded_contexts WHERE project_id = $1 AND context_key = $2`,
    [principal.projectId, parsed.context_key],
  );
  const stored = rowBoundedContext(rows[0]!);
  return {
    bounded_context: {
      ...publicBoundedContext(stored),
      created_at: stored.created_at,
      updated_at: stored.updated_at,
    },
  };
}

export async function archiveBoundedContext(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown ?? {});
  const contextKey = parseSlug(body.context_key, 'context_key');
  const rows = await runtime.db.transaction(async (tx) => {
    const updated = await tx.query(
      `UPDATE bounded_contexts
       SET status = 'archived', updated_at = now()
       WHERE project_id = $1 AND context_key = $2
       RETURNING *`,
      [principal.projectId, contextKey],
    );
    if (!updated[0]) {
      throw new IntentMeansError('NOT_FOUND', `Unknown bounded context ${contextKey}`);
    }
    await recordEvent(tx, {
      projectId: principal.projectId,
      kind: 'bounded_context_archived',
      refId: contextKey,
      principalId: principal.principalId,
    });
    await queueOpenPrsForContextRefresh(tx, principal.projectId);
    return updated;
  });
  const stored = rowBoundedContext(rows[0]!);
  return {
    bounded_context: {
      ...publicBoundedContext(stored),
      created_at: stored.created_at,
      updated_at: stored.updated_at,
    },
  };
}

export async function upsertGlossaryTerm(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const parsed = parseGlossaryTermInput(asObject(bodyUnknown ?? {}));
  if (parsed.bounded_context_key) {
    await requireActiveContext(
      runtime.db,
      principal.projectId,
      parsed.bounded_context_key,
      parsed.status,
    );
  }
  await runtime.db.query(
    `INSERT INTO glossary_terms (
       project_id, term_key, canonical_term, definition, bounded_context_key,
       forbidden_aliases, examples, status, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8, now(), now())
     ON CONFLICT (project_id, term_key) DO UPDATE SET
       canonical_term = EXCLUDED.canonical_term,
       definition = EXCLUDED.definition,
       bounded_context_key = EXCLUDED.bounded_context_key,
       forbidden_aliases = EXCLUDED.forbidden_aliases,
       examples = EXCLUDED.examples,
       status = EXCLUDED.status,
       updated_at = now()`,
    [
      principal.projectId,
      parsed.term_key,
      parsed.canonical_term,
      parsed.definition,
      parsed.bounded_context_key,
      JSON.stringify(parsed.forbidden_aliases),
      JSON.stringify(parsed.examples),
      parsed.status,
    ],
  );
  await recordEvent(runtime.db, {
    projectId: principal.projectId,
    kind: 'glossary_term_upserted',
    refId: parsed.term_key,
    principalId: principal.principalId,
  });
  const rows = await runtime.db.query(
    `SELECT * FROM glossary_terms WHERE project_id = $1 AND term_key = $2`,
    [principal.projectId, parsed.term_key],
  );
  const stored = rowGlossaryTerm(rows[0]!);
  return {
    glossary_term: {
      ...publicGlossaryTerm(stored),
      created_at: stored.created_at,
      updated_at: stored.updated_at,
    },
  };
}

export async function archiveGlossaryTerm(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireOwner(principal);
  const body = asObject(bodyUnknown ?? {});
  const termKey = parseSlug(body.term_key, 'term_key');
  const updated = await runtime.db.query(
    `UPDATE glossary_terms
     SET status = 'archived', updated_at = now()
     WHERE project_id = $1 AND term_key = $2
     RETURNING *`,
    [principal.projectId, termKey],
  );
  if (!updated[0]) {
    throw new IntentMeansError('NOT_FOUND', `Unknown glossary term ${termKey}`);
  }
  await recordEvent(runtime.db, {
    projectId: principal.projectId,
    kind: 'glossary_term_archived',
    refId: termKey,
    principalId: principal.principalId,
  });
  const stored = rowGlossaryTerm(updated[0]);
  return {
    glossary_term: {
      ...publicGlossaryTerm(stored),
      created_at: stored.created_at,
      updated_at: stored.updated_at,
    },
  };
}

export async function blastRadiusForPaths(
  db: SqlClient,
  projectId: string,
  paths: readonly string[],
  coChangePairs?: readonly CoChangePair[],
): Promise<{
  changed_file_count: number;
  crossed_context_count: number;
  crossed_bounded_contexts: ReturnType<typeof crossedBoundedContexts>;
  co_change_warnings: CoChangeWarning[];
  co_change_paired_complete: string[];
}> {
  const contexts = await loadBoundedContexts(db, projectId);
  const crossed = crossedBoundedContexts([...paths], contexts);
  const effectivePairs =
    coChangePairs ?? (projectId === OPENCLOUDXR_PROJECT_ID ? OPENCLOUDXR_CO_CHANGE_PAIRS : []);
  const evaluation = evaluateCoChangePairs(paths, effectivePairs);
  return {
    changed_file_count: paths.length,
    crossed_context_count: crossed.length,
    crossed_bounded_contexts: crossed,
    co_change_warnings: evaluation.warnings,
    co_change_paired_complete: evaluation.paired_complete,
  };
}
