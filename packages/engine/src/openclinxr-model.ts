import {
  mintContenderIds,
  parseAdvisoryList,
  parseBoundedContextInput,
  parseConstraints,
  parseGlossaryTermInput,
  parseOutcomes,
  validateProfile,
} from '@intentmeans/kernel';
import openclinxrModelV4Json from './openclinxr-model-v4.json' with { type: 'json' };
import type { Runtime } from './runtime.js';
import { upsertContext, upsertTerm } from './self-model.js';

export const OPENCLINXR_PROJECT_ID = 'prj_openclinxr';
export const OPENCLINXR_SEED_KEY = 'openclinxr-model-v4';
export const OPENCLINXR_SEED_VERSION = 5;
export const OPENCLINXR_REPO_ID = 1230462619;
export const OPENCLOUDXR_REPO_ID = 1485145991;
export const OPENCLINXR_HEAD_SHA = 'd6478bb0d65129802af1dc2a8374d44ead462a52';
export const OPENCLOUDXR_HEAD_SHA =
  '815752ba34874ea2d4dd3fc523c066bd3a56f73469b857c0f238a8922806ed6f';

const OWNER_ID = 'own_patrick';

type WatchPathRepo = {
  path: string;
  github_repo_id: number;
  repo_full_name: string;
};

type ModelContext = {
  context_key: string;
  name: string;
  purpose: string;
  watch_paths: string[];
  watch_path_repos?: WatchPathRepo[];
  owned_concepts: string[];
  upstream_contexts: string[];
  downstream_contexts: string[];
  status?: string;
};

type ModelGlossaryTerm = {
  term_key: string;
  canonical_term: string;
  definition: string;
  bounded_context_key: string | null;
  forbidden_aliases: string[];
  examples: string[];
  status?: string;
};

type ModelPersona = {
  agent_id: string;
  display_name: string;
  harness: string;
  model: string | null;
  personality: string;
  capabilities: string[];
  suggested_role: string;
};

type ModelCloserScope = {
  scope_id: string;
  label: string;
  closer_scope: { constraint_ids: string[]; surfaces: string[] };
};

type ModelContender = {
  label: string;
  github_repo_id: number;
  ref: string;
  launch_handle?: string;
};

type ModelDecision = {
  outcome_id: string;
  surface: string;
  question: string;
  constraint_ids: string[];
  budget: { max_rounds: number };
  contenders: ModelContender[];
  triggers?: Array<{ kind: string }>;
  external_ref?: string;
};

type ModelEvidence = {
  target_type: string;
  target_id: string;
  kind: string;
  uri: string;
  result: string;
  summary: string;
  tier?: string;
  github_repo_id?: number;
  head_sha?: string;
  metrics?: Record<string, unknown>;
  recorded_by?: string;
};

type ModelSettledDecision = {
  id: string;
  original_question: string;
  settled_choice: string;
  settled_by: string;
  source: string;
  where_captured_in_intent: string[];
  corrections: string;
};

type ModelNote = {
  kind: string;
  ref_id: string;
  message: string;
};

type OpenClinxrModelV4 = {
  model_version: string;
  project: { name: string };
  repos: Array<{
    github_repo_id: number;
    full_name: string;
    default_branch: string;
    installation_id: number;
  }>;
  profile: unknown;
  intent: {
    purpose: string;
    end_state: string;
    outcomes: unknown[];
    constraints: unknown[];
    forbidden: unknown;
    unlocked: unknown;
  };
  bounded_contexts: ModelContext[];
  glossary_terms: ModelGlossaryTerm[];
  agent_personas: ModelPersona[];
  delegated_closer_scopes: ModelCloserScope[];
  decisions: ModelDecision[];
  initial_evidence: ModelEvidence[];
  settled_decisions: ModelSettledDecision[];
  recorded_notes: ModelNote[];
};

type ParsedOpenClinxrModelV4 = {
  raw: OpenClinxrModelV4;
  profile: ReturnType<typeof validateProfile>;
  outcomes: ReturnType<typeof parseOutcomes>;
  constraints: ReturnType<typeof parseConstraints>;
  forbidden: string[];
  unlocked: string[];
  contexts: ReturnType<typeof parseBoundedContextInput>[];
  glossary: ReturnType<typeof parseGlossaryTermInput>[];
};

function asModel(input: unknown): OpenClinxrModelV4 {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('OpenClinXR v4 model must be an object');
  }
  return input as OpenClinxrModelV4;
}

function loadOpenClinxrModelV4(): ParsedOpenClinxrModelV4 {
  const raw = asModel(openclinxrModelV4Json);
  if (raw.model_version !== 'v4') {
    throw new Error(`Expected OpenClinXR model v4, got ${raw.model_version}`);
  }
  const profile = validateProfile(raw.profile);
  const outcomes = parseOutcomes(raw.intent.outcomes, profile);
  const constraints = parseConstraints(raw.intent.constraints, profile);
  const forbidden = parseAdvisoryList(raw.intent.forbidden, 'forbidden', 25);
  const unlocked = parseAdvisoryList(raw.intent.unlocked, 'unlocked', 25);
  const contexts = raw.bounded_contexts.map((context) => {
    if (
      Array.isArray(context.watch_path_repos) &&
      context.watch_path_repos.length !== context.watch_paths.length
    ) {
      throw new Error(`watch_path_repos must parallel watch_paths for ${context.context_key}`);
    }
    return parseBoundedContextInput(context);
  });
  const glossary = raw.glossary_terms.map((term) => parseGlossaryTermInput(term));
  const clin10 = constraints.find((constraint) => constraint.id === 'CON-CLIN-10');
  const priv02 = constraints.find((constraint) => constraint.id === 'CON-PRIV-02');
  if (clin10?.blocks_merge !== false) {
    throw new Error('CON-CLIN-10 must remain blocks_merge: false');
  }
  if (priv02?.blocks_merge !== false) {
    throw new Error('CON-PRIV-02 must remain blocks_merge: false');
  }
  for (const evidence of raw.initial_evidence) {
    if (evidence.tier !== 'agent_harness') {
      throw new Error(
        `OpenClinXR v4 evidence ${evidence.target_id} must be agent_harness, got ${String(evidence.tier)}`,
      );
    }
  }
  for (const persona of raw.agent_personas) {
    if (persona.suggested_role !== 'worker') {
      throw new Error(`Agent persona ${persona.agent_id} must remain a worker`);
    }
  }
  return {
    raw,
    profile,
    outcomes,
    constraints,
    forbidden,
    unlocked,
    contexts,
    glossary,
  };
}

async function upsertRepo(
  runtime: Runtime,
  projectId: string,
  repo: OpenClinxrModelV4['repos'][number],
): Promise<void> {
  const id = repo.github_repo_id === OPENCLINXR_REPO_ID ? 'repo_openclinxr' : 'repo_opencloudxr';
  await runtime.db.query(
    `INSERT INTO project_repos (
       id, project_id, github_repo_id, installation_id, repo_full_name, default_branch, enforcement_status
     ) VALUES ($1, $2, $3, $4, $5, $6, 'notify_only')
     ON CONFLICT (id) DO UPDATE SET
       github_repo_id = EXCLUDED.github_repo_id,
       installation_id = EXCLUDED.installation_id,
       repo_full_name = EXCLUDED.repo_full_name,
       default_branch = EXCLUDED.default_branch,
       archived_at = NULL`,
    [id, projectId, repo.github_repo_id, repo.installation_id, repo.full_name, repo.default_branch],
  );
}

async function upsertPersonas(runtime: Runtime, projectId: string, personas: ModelPersona[]) {
  for (const persona of personas) {
    const principalId = `wrk_${persona.agent_id}`;
    await runtime.db.query(
      `INSERT INTO principals (
         project_id, id, role, github_user_id, agent_id, display_name, harness, model, personality, capabilities
       ) VALUES ($1, $2, 'worker', -3, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (project_id, id) DO UPDATE SET
         role = 'worker',
         github_user_id = CASE
           WHEN principals.github_user_id IS NULL OR principals.github_user_id > 0 AND principals.github_user_id <> 3
             THEN principals.github_user_id
           ELSE EXCLUDED.github_user_id
         END,
         agent_id = EXCLUDED.agent_id,
         display_name = EXCLUDED.display_name,
         harness = EXCLUDED.harness,
         model = EXCLUDED.model,
         personality = EXCLUDED.personality,
         capabilities = EXCLUDED.capabilities,
         revoked_at = NULL`,
      [
        projectId,
        principalId,
        persona.agent_id,
        persona.display_name,
        persona.harness,
        persona.model,
        persona.personality,
        JSON.stringify(persona.capabilities),
      ],
    );
  }
}

async function upsertClosers(runtime: Runtime, projectId: string, scopes: ModelCloserScope[]) {
  for (const [index, scope] of scopes.entries()) {
    const isQuestCloser = scope.scope_id === 'quest-wear-test-closer';
    const principalId = isQuestCloser ? 'cls_maya' : `cls_${scope.scope_id.replace(/-/g, '_')}`;
    const legacyGithubUserId = isQuestCloser ? 2 : 20 + index;
    const githubUserId = -legacyGithubUserId;
    const displayName = isQuestCloser ? 'Dr. Maya Chen' : scope.label;
    await runtime.db.query(
      `INSERT INTO principals (
         project_id, id, role, github_user_id, display_name, harness, personality, closer_scope
       ) VALUES ($1, $2, 'delegated_closer', $3, $4, 'human', $5, $6::jsonb)
       ON CONFLICT (project_id, id) DO UPDATE SET
         role = 'delegated_closer',
         github_user_id = CASE
           WHEN principals.github_user_id IS NULL OR principals.github_user_id > 0 AND principals.github_user_id <> $7
             THEN principals.github_user_id
           ELSE EXCLUDED.github_user_id
         END,
         display_name = EXCLUDED.display_name,
         personality = EXCLUDED.personality,
         closer_scope = EXCLUDED.closer_scope,
         revoked_at = NULL`,
      [
        projectId,
        principalId,
        githubUserId,
        displayName,
        scope.label,
        JSON.stringify(scope.closer_scope),
        legacyGithubUserId,
      ],
    );
  }
}

async function replaceIntent(
  runtime: Runtime,
  projectId: string,
  parsed: ParsedOpenClinxrModelV4,
): Promise<void> {
  const current = await runtime.db.query<{ intent_version: number }>(
    `SELECT intent_version FROM projects WHERE id = $1`,
    [projectId],
  );
  const nextVersion = Number(current[0]?.intent_version ?? 0) + 1;
  await runtime.db.query(
    `INSERT INTO intent_versions (
       project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9)`,
    [
      projectId,
      nextVersion,
      parsed.raw.intent.purpose,
      parsed.raw.intent.end_state,
      JSON.stringify(parsed.outcomes),
      JSON.stringify(parsed.constraints),
      JSON.stringify(parsed.forbidden),
      JSON.stringify(parsed.unlocked),
      OWNER_ID,
    ],
  );
  await runtime.db.query(
    `UPDATE projects SET name = $2, intent_version = $3, profile = $4::jsonb WHERE id = $1`,
    [projectId, parsed.raw.project.name, nextVersion, JSON.stringify(parsed.profile)],
  );
}

async function replaceDecisions(
  runtime: Runtime,
  projectId: string,
  decisions: ModelDecision[],
): Promise<void> {
  // Re-seed preservation (F2): only seed-created evidence rows
  // (ev_ocxr_v4_%) on decision/contender targets are removed; evidence
  // recorded by agents/humans (any other id) is pilot data and survives.
  // Seeded decisions (D-1..D-n) are upserted in place instead of deleted,
  // so branch_scopes FK references stay intact and user-created decisions
  // (ids outside the seeded D-1..D-n set, e.g. the next D-<max+1> minted
  // by the decision tool) are never touched. On conflict only model-owned
  // descriptive fields refresh (G2): status, verdict,
  // provisional_contender_id, version and supersedes_id of an existing
  // seeded decision are lifecycle state owned by the pilot and are never
  // reset by a re-seed.
  await runtime.db.query(
    `DELETE FROM evidence WHERE project_id = $1 AND id LIKE 'ev_ocxr_v4_%' AND target_type IN ('decision', 'contender')`,
    [projectId],
  );
  for (const [index, decision] of decisions.entries()) {
    const decisionId = `D-${index + 1}`;
    const minted = mintContenderIds(decisionId, decision.contenders.length);
    const contenders = decision.contenders.map((contender, contenderIndex) => ({
      id: minted[contenderIndex]!,
      label: contender.label,
      github_repo_id: contender.github_repo_id,
      ref: contender.ref,
      ref_verified: true,
      ...(contender.launch_handle ? { launch_handle: contender.launch_handle } : {}),
    }));
    await runtime.db.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,'awaiting_real_surface',$6,$7::jsonb,$8::jsonb,NULL,NULL,$9::jsonb,NULL,$10,1)
       ON CONFLICT (project_id, id) DO UPDATE SET
         outcome_id = EXCLUDED.outcome_id,
         surface = EXCLUDED.surface,
         constraint_ids = EXCLUDED.constraint_ids,
         question = EXCLUDED.question,
         budget = EXCLUDED.budget,
         contenders = EXCLUDED.contenders,
         triggers = EXCLUDED.triggers,
         external_ref = EXCLUDED.external_ref`,
      [
        projectId,
        decisionId,
        decision.outcome_id,
        decision.surface,
        JSON.stringify(decision.constraint_ids),
        decision.question,
        JSON.stringify(decision.budget),
        JSON.stringify(contenders),
        JSON.stringify(decision.triggers ?? []),
        decision.external_ref ?? null,
      ],
    );
  }
}

async function replaceEvidence(
  runtime: Runtime,
  projectId: string,
  evidence: ModelEvidence[],
): Promise<void> {
  await runtime.db.query(`DELETE FROM evidence WHERE project_id = $1 AND id LIKE 'ev_ocxr_v4_%'`, [
    projectId,
  ]);
  for (const [index, row] of evidence.entries()) {
    const actorId = 'wrk_claude';
    await runtime.db.query(
      `INSERT INTO evidence (
         project_id, id, target_type, target_id, tier, kind, uri, result, actor_id, summary,
         github_repo_id, head_sha, metrics, review_surface
       ) VALUES ($1,$2,$3,$4,'agent_harness',$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'automated')
       ON CONFLICT (project_id, id) DO UPDATE SET
         target_type = EXCLUDED.target_type,
         target_id = EXCLUDED.target_id,
         tier = 'agent_harness',
         kind = EXCLUDED.kind,
         uri = EXCLUDED.uri,
         result = EXCLUDED.result,
         actor_id = EXCLUDED.actor_id,
         summary = EXCLUDED.summary,
         github_repo_id = EXCLUDED.github_repo_id,
         head_sha = EXCLUDED.head_sha,
         metrics = EXCLUDED.metrics,
         review_surface = 'automated'`,
      [
        projectId,
        `ev_ocxr_v4_${String(index + 1).padStart(2, '0')}`,
        row.target_type,
        row.target_id,
        row.kind,
        row.uri,
        row.result,
        actorId,
        row.summary,
        row.github_repo_id ?? null,
        row.head_sha ?? null,
        JSON.stringify(row.metrics ?? {}),
      ],
    );
  }
}

async function replaceNotes(
  runtime: Runtime,
  projectId: string,
  parsed: ParsedOpenClinxrModelV4,
): Promise<void> {
  // Re-seed preservation (F2): delete only exact copies of the seeded
  // notes (same ref_id AND same payload). User notes — including OUT-*
  // refs, which the previous ref-pattern delete destroyed — carry a
  // note_id/event_id payload (record_note) or different text and survive.
  for (const settled of parsed.raw.settled_decisions) {
    const payload = JSON.stringify({
      kind: 'adaptation',
      message: `${settled.settled_choice} Settled by ${settled.settled_by}.`,
      settled_decision: settled,
    });
    await runtime.db.query(
      `DELETE FROM events WHERE project_id = $1 AND kind = 'note' AND ref_id = $2 AND payload = $3::jsonb`,
      [projectId, settled.id, payload],
    );
    await runtime.db.query(
      `INSERT INTO events (project_id, kind, ref_id, principal_id, payload)
       VALUES ($1, 'note', $2, $3, $4::jsonb)`,
      [projectId, settled.id, OWNER_ID, payload],
    );
  }
  for (const note of parsed.raw.recorded_notes) {
    const payload = JSON.stringify({ kind: note.kind, message: note.message });
    await runtime.db.query(
      `DELETE FROM events WHERE project_id = $1 AND kind = 'note' AND ref_id = $2 AND payload = $3::jsonb`,
      [projectId, note.ref_id, payload],
    );
    await runtime.db.query(
      `INSERT INTO events (project_id, kind, ref_id, principal_id, payload)
       VALUES ($1, 'note', $2, $3, $4::jsonb)`,
      [projectId, note.ref_id, OWNER_ID, payload],
    );
  }
}

async function archiveLegacyDemoContexts(runtime: Runtime, projectId: string): Promise<void> {
  await runtime.db.query(
    `UPDATE bounded_contexts
     SET status = 'archived', updated_at = now()
     WHERE project_id = $1 AND context_key IN ('clinical-xr', 'scope-policy')`,
    [projectId],
  );
}

export async function seedOpenClinxrModelV4(runtime: Runtime): Promise<void> {
  const parsed = loadOpenClinxrModelV4();
  const projectId = OPENCLINXR_PROJECT_ID;
  const applied = await runtime.db.query<{ version: number }>(
    `SELECT version FROM self_model_seeds WHERE project_id = $1 AND seed_key = $2`,
    [projectId, OPENCLINXR_SEED_KEY],
  );
  if (applied[0] && Number(applied[0].version) >= OPENCLINXR_SEED_VERSION) {
    return;
  }

  const existing = await runtime.db.query(`SELECT id FROM projects WHERE id = $1`, [projectId]);
  if (!existing[0]) {
    await runtime.db.query(
      `INSERT INTO projects (id, name, intent_version, profile) VALUES ($1, $2, 0, $3::jsonb)`,
      [projectId, parsed.raw.project.name, JSON.stringify(parsed.profile)],
    );
    // Placeholder github_user_id values are negative so they can never match a real
    // GitHub account. A real owner must be bound by GitHub-username invite or by an
    // operator update to a verified positive GitHub user id.
    await runtime.db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id, display_name, harness, personality)
       VALUES
         ($1, $2, 'owner', -1, 'Patrick Gidich', 'human', 'Project Owner'),
         ($1, 'wrk_engineer', 'worker', -3, 'Org Engineer', 'human', 'Read-only scope gate engineer')`,
      [projectId, OWNER_ID],
    );
  } else {
    await runtime.db.query(
      `INSERT INTO principals (project_id, id, role, github_user_id, display_name, harness, personality)
       VALUES
         ($1, $2, 'owner', -1, 'Patrick Gidich', 'human', 'Project Owner'),
         ($1, 'wrk_engineer', 'worker', -3, 'Org Engineer', 'human', 'Read-only scope gate engineer')
       ON CONFLICT (project_id, id) DO UPDATE SET
         github_user_id = CASE
           WHEN principals.github_user_id IS NULL OR principals.github_user_id > 0 AND principals.github_user_id NOT IN (1, 3)
             THEN principals.github_user_id
           ELSE EXCLUDED.github_user_id
         END`,
      [projectId, OWNER_ID],
    );
  }

  // Day-1 pilot: OpenClinXR uses BothyBoard's lease system, not IntentMeans
  // branch claims. Idempotent; other projects keep the column default (true).
  await runtime.db.query(`UPDATE projects SET branch_claims_enabled = false WHERE id = $1`, [
    projectId,
  ]);

  // NOTE (F2): deliberately no blanket evidence delete here. A re-seed
  // must preserve pilot evidence recorded by agents/humans; only
  // seed-created rows (ev_ocxr_v4_%) are replaced, in replaceEvidence /
  // replaceDecisions below.
  await runtime.db.query(
    `DELETE FROM pr_evaluations WHERE project_id = $1 AND github_repo_id = 4242`,
    [projectId],
  );
  await runtime.db.query(
    `UPDATE project_repos SET github_repo_id = $2 WHERE project_id = $1 AND id = 'repo_openclinxr'`,
    [projectId, OPENCLINXR_REPO_ID],
  );
  for (const repo of parsed.raw.repos) {
    await upsertRepo(runtime, projectId, repo);
  }
  await upsertPersonas(runtime, projectId, parsed.raw.agent_personas);
  await upsertClosers(runtime, projectId, parsed.raw.delegated_closer_scopes);
  await replaceIntent(runtime, projectId, parsed);
  await archiveLegacyDemoContexts(runtime, projectId);
  for (const context of parsed.contexts) {
    await upsertContext(runtime, projectId, context);
  }
  for (const term of parsed.glossary) {
    await upsertTerm(runtime, projectId, term);
  }
  await replaceDecisions(runtime, projectId, parsed.raw.decisions);
  await replaceEvidence(runtime, projectId, parsed.raw.initial_evidence);
  await replaceNotes(runtime, projectId, parsed);
  await runtime.db.query(
    `INSERT INTO self_model_seeds (project_id, seed_key, version, applied_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (project_id) DO UPDATE SET
       seed_key = EXCLUDED.seed_key,
       version = EXCLUDED.version,
       applied_at = now()`,
    [projectId, OPENCLINXR_SEED_KEY, OPENCLINXR_SEED_VERSION],
  );
}
