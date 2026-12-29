import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  OPENCLINXR_PROJECT_ID,
  OPENCLINXR_SEED_VERSION,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient, UnconfiguredGithubClient } from '@intentmeans/github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ID = 1230462619;
const HEAD_SHA = 'd6478bb0d65129802af1dc2a8374d44ead462a52';
const PINNED_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function auth(token: string, extra: Record<string, string> = {}): Headers {
  return new Headers({ authorization: `Bearer ${token}`, ...extra });
}

type CapsuleBody = {
  outcomes: Array<{ id: string; observable?: string; proof?: string }>;
  constraints: Array<{
    id: string;
    invariant?: string;
    watch_paths?: Array<{ github_repo_id: number; prefix: string }>;
  }>;
  decisions?: Array<{ id: string; question?: unknown }>;
  bounded_contexts?: Array<{ context_key?: unknown }>;
  ubiquitous_language?: Array<Record<string, unknown>>;
  glossary_aliases?: Record<string, string[]>;
  forbidden?: string[];
  unlocked?: string[];
  total_forbidden?: number;
  total_unlocked?: number;
  constraint_coverage?: { requested_paths: number; matched_paths: number };
  budget_trimmed?: string[];
  approx_tokens?: number;
};

async function capsuleFor(runtime: Runtime, token: string, paths: string[]) {
  const res = await handleHttpTool(
    runtime,
    'get_intent_context',
    { github_repo_id: REPO_ID, paths },
    auth(token),
  );
  expect(res.status).toBe(200);
  return res.body as CapsuleBody;
}

function constraintIds(body: CapsuleBody): string[] {
  return body.constraints.map((constraint) => constraint.id);
}

describe('A1/A2 pilot watch paths and capsule budget', () => {
  let runtime: Runtime;
  let workerToken: string;

  beforeAll(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    workerToken = tokens.agents.opencode!;
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  it('returns the required constraints on every pilot file (A1)', async () => {
    const cases: Array<[string, string[]]> = [
      [
        'packages/openclinxr/ui-route-admin/src/scenario-review-gate-panel.tsx',
        ['CON-CLIN-04', 'CON-CLIN-10'],
      ],
      ['packages/openclinxr/ui-route-admin/src/new-case-flow.tsx', ['CON-CLIN-04']],
      ['packages/openclinxr/ui-route-admin/src/new-case-model.ts', ['CON-CLIN-04']],
      ['packages/openclinxr/ui-route-admin/src/recipe-checklist.tsx', ['CON-CLIN-04']],
      [
        'packages/openclinxr/ui-route-admin/src/scenario-detail-workbench.tsx',
        ['CON-CLIN-04', 'CON-CLIN-10'],
      ],
      ['packages/openclinxr/rest/src/scenario-review-promotion.ts', ['CON-CLIN-04', 'CON-CLIN-10']],
      ['packages/openclinxr/rest/src/routes/scenario-proposal/approve.ts', ['CON-CLIN-04']],
      ['packages/openclinxr/rest/src/built-bundle-resolution.ts', ['CON-CLIN-10']],
      ['packages/openclinxr/rest/src/routes/built-bundle-routes.ts', ['CON-CLIN-10']],
      ['packages/openclinxr/xr-scene/src/built-bundle-play.ts', ['CON-CLIN-10']],
      ['packages/openclinxr/rest/src/routes/faculty-assessment/seal.ts', ['CON-CLIN-05']],
      ['packages/openclinxr/rest/src/routes/rater-calibration/compare.ts', ['CON-CLIN-05']],
      ['packages/openclinxr/rest/src/routes/feedback-release/index.ts', ['CON-CLIN-05']],
      ['packages/openclinxr/rest/src/routes/station-quality-review/index.ts', ['CON-CLIN-05']],
      [
        'packages/openclinxr/ui-route-admin/src/faculty-adjudication-workspace.tsx',
        ['CON-CLIN-05'],
      ],
      ['packages/openclinxr/ui-route-admin/src/faculty-review-console.tsx', ['CON-CLIN-05']],
      ['packages/openclinxr/ui-route-admin/src/review-replay-workbench.tsx', ['CON-CLIN-05']],
      ['packages/openclinxr/xr-station/src/station-api-client.ts', ['CON-PRIV-02']],
      ['apps/ui-xr/src/main.ts', ['CON-PRIV-02']],
    ];
    for (const [path, expected] of cases) {
      const body = await capsuleFor(runtime, workerToken, [path]);
      expect(constraintIds(body), path).toEqual(expect.arrayContaining(expected));
    }
    // Faculty scoring surfaces also carry the trace / hidden-truth constraints.
    const faculty = await capsuleFor(runtime, workerToken, [
      'packages/openclinxr/rest/src/routes/feedback-release/index.ts',
    ]);
    expect(constraintIds(faculty)).toEqual(
      expect.arrayContaining(['CON-CLIN-02', 'CON-CLIN-05', 'CON-CLIN-06']),
    );
    expect(faculty.outcomes.map((outcome) => outcome.id)).toContain('OUT-CLIN-04');
  });

  it('keeps 10 real pilot path sets within 1,500 approx tokens and p95 <= 1s (A2)', async () => {
    const sets: Array<{ name: string; paths: string[]; expected: string[] }> = [
      {
        name: 'review-gate-panel',
        paths: ['packages/openclinxr/ui-route-admin/src/scenario-review-gate-panel.tsx'],
        expected: ['CON-CLIN-04', 'CON-CLIN-10'],
      },
      {
        name: 'scenario-review-promotion',
        paths: ['packages/openclinxr/rest/src/scenario-review-promotion.ts'],
        expected: ['CON-CLIN-04', 'CON-CLIN-10'],
      },
      {
        name: 'built-bundle-resolution',
        paths: ['packages/openclinxr/rest/src/built-bundle-resolution.ts'],
        expected: ['CON-CLIN-10'],
      },
      {
        name: 'scenario-proposal',
        paths: ['packages/openclinxr/rest/src/routes/scenario-proposal/approve.ts'],
        expected: ['CON-CLIN-04'],
      },
      {
        name: 'built-bundle-routes',
        paths: ['packages/openclinxr/rest/src/routes/built-bundle-routes.ts'],
        expected: ['CON-CLIN-10'],
      },
      {
        name: 'built-bundle-play',
        paths: ['packages/openclinxr/xr-scene/src/built-bundle-play.ts'],
        expected: ['CON-CLIN-10'],
      },
      {
        name: 'faculty-assessment',
        paths: ['packages/openclinxr/rest/src/routes/faculty-assessment/seal.ts'],
        expected: ['CON-CLIN-05'],
      },
      {
        name: 'rater-calibration',
        paths: ['packages/openclinxr/rest/src/routes/rater-calibration/compare.ts'],
        expected: ['CON-CLIN-05'],
      },
      {
        name: 'feedback-release+station-quality',
        paths: [
          'packages/openclinxr/rest/src/routes/feedback-release/index.ts',
          'packages/openclinxr/rest/src/routes/station-quality-review/index.ts',
        ],
        expected: ['CON-CLIN-05'],
      },
      {
        name: 'station-api-client',
        paths: ['packages/openclinxr/xr-station/src/station-api-client.ts'],
        expected: ['CON-PRIV-02'],
      },
      {
        name: 'PC-18 pilot card',
        paths: [
          'packages/openclinxr/rest/src/routes/scenario-proposal/store.ts',
          'packages/openclinxr/rest/src/routes/scenario-proposal/routes.ts',
          'packages/openclinxr/rest/src/api-types.ts',
          'apps/api/src/api-bootstrap.ts',
          'packages/openclinxr/data-mongodb/src/',
        ],
        expected: ['CON-CLIN-04'],
      },
      {
        name: 'PC-17 pilot card',
        paths: [
          'packages/openclinxr/rest/src/built-bundle-resolution.ts',
          'packages/openclinxr/rest/src/api-route-support.ts',
          'packages/openclinxr/graphql/src/schema.graphql',
          'packages/openclinxr/ui-route-admin/src/scenario-detail-workbench.tsx',
        ],
        expected: ['CON-CLIN-04', 'CON-CLIN-10'],
      },
      {
        name: 'PC-14 pilot card',
        paths: [
          'packages/openclinxr/rest/src/routes/encounter-bundle-promotion/faculty-encounter-bundle-promotion.ts',
          'packages/openclinxr/rest/src/routes/encounter-bundle-promotion/encounter-bundle-promotion-routes.ts',
          'packages/openclinxr/rest/src/routes/encounter-bundle-promotion/encounter-bundle-promotion-routes.test.ts',
          'packages/openclinxr/ui-route-admin/src/encounter-bundle-promotion/',
          'packages/openclinxr/ui-route-admin/src/seed-blueprint-workbench.tsx',
        ],
        expected: [],
      },
    ];
    // Source glossary, to prove every returned term keeps its
    // canonical_term and forbidden_aliases (drift detection, M6).
    const glossaryRows = await runtime.db.query<{
      term_key: string;
      canonical_term: string;
      definition: string;
      bounded_context_key: string | null;
      forbidden_aliases: unknown;
    }>(
      `SELECT term_key, canonical_term, definition, bounded_context_key, forbidden_aliases
       FROM glossary_terms WHERE project_id = $1`,
      [OPENCLINXR_PROJECT_ID],
    );
    const sourceAliases = new Map(
      glossaryRows.map((row) => [
        row.term_key,
        (typeof row.forbidden_aliases === 'string'
          ? (JSON.parse(row.forbidden_aliases) as string[])
          : (row.forbidden_aliases as string[])) ?? [],
      ]),
    );
    const sourceDefinitionByTermKey = new Map(
      glossaryRows.map((row) => [row.term_key, row.definition]),
    );
    const sourceAliasesByCanonical = new Map(
      glossaryRows.map((row) => [row.canonical_term, sourceAliases.get(row.term_key) ?? []]),
    );
    // Stored intent (G1): every returned constraint invariant and every
    // returned outcome observable/proof must equal the full stored text —
    // path-filtered capsules must never truncate rule text.
    const parseStored = (value: unknown): unknown =>
      typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
    const intentRows = await runtime.db.query<{ outcomes: unknown; constraints: unknown }>(
      `SELECT outcomes, constraints FROM intent_versions
       WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
      [OPENCLINXR_PROJECT_ID],
    );
    const storedOutcomes = (parseStored(intentRows[0]?.outcomes) ?? []) as Array<{
      id: string;
      observable: string;
      proof: string;
    }>;
    const storedConstraints = (parseStored(intentRows[0]?.constraints) ?? []) as Array<{
      id: string;
      invariant: string;
    }>;
    const storedOutcomeById = new Map(storedOutcomes.map((outcome) => [outcome.id, outcome]));
    const storedConstraintById = new Map(
      storedConstraints.map((constraint) => [constraint.id, constraint]),
    );
    const decisionRows = await runtime.db.query<{ id: string; question: string }>(
      `SELECT id, question FROM decisions WHERE project_id = $1`,
      [OPENCLINXR_PROJECT_ID],
    );
    const storedQuestionById = new Map(decisionRows.map((row) => [row.id, row.question]));
    // Warm up (first-call JIT/DB effects should not count toward latency).
    await capsuleFor(runtime, workerToken, sets[0]!.paths);
    const latencies: number[] = [];
    for (const set of sets) {
      const started = performance.now();
      const body = await capsuleFor(runtime, workerToken, set.paths);
      const latencyMs = performance.now() - started;
      latencies.push(latencyMs);
      const approxTokens = Math.ceil(JSON.stringify(body).length / 4);
      const glossary = body.ubiquitous_language ?? [];
      console.log(
        `pilot capsule ${set.name}: ${Math.round(latencyMs)}ms ${approxTokens} tokens glossary=${glossary.length} trimmed=${JSON.stringify(body.budget_trimmed ?? [])}`,
      );
      expect(approxTokens, set.name).toBeLessThanOrEqual(1500);
      expect(body.approx_tokens, set.name).toBeLessThanOrEqual(1500);
      expect(body.total_forbidden, set.name).toBe(19);
      expect(body.total_unlocked, set.name).toBe(15);
      expect(constraintIds(body), set.name).toEqual(expect.arrayContaining(set.expected));
      expect(glossary.length, set.name).toBeGreaterThan(0);
      for (const term of glossary) {
        expect(term.canonical_term, set.name).toBeTruthy();
        expect(term, set.name).toHaveProperty('forbidden_aliases');
        const expected = sourceAliases.get(String(term.term_key));
        if (expected !== undefined) {
          expect(term.forbidden_aliases, `${set.name}:${String(term.term_key)}`).toEqual(expected);
        }
        // Definitions are whole or the term is alias-only; never partial.
        const storedDefinition = sourceDefinitionByTermKey.get(String(term.term_key));
        if (storedDefinition !== undefined) {
          expect(term.definition, `${set.name}:${String(term.term_key)}`).toBe(storedDefinition);
        }
      }
      // Alias-only terms keep every forbidden alias in glossary_aliases, and
      // every matched-context term appears in one of the two glossary fields.
      const aliasesByCanonical = body.glossary_aliases ?? {};
      for (const [canonical, aliases] of Object.entries(aliasesByCanonical)) {
        const expected = sourceAliasesByCanonical.get(canonical);
        if (expected !== undefined) {
          expect(aliases, `${set.name}:aliases:${canonical}`).toEqual(expected);
        }
      }
      const capsuleContextKeys = new Set(
        (body.bounded_contexts ?? []).map((context) => String(context.context_key)),
      );
      for (const source of glossaryRows) {
        if (
          source.bounded_context_key === null ||
          !capsuleContextKeys.has(source.bounded_context_key)
        ) {
          continue;
        }
        const inRich = glossary.some((term) => term.term_key === source.term_key);
        const aliasOnly = aliasesByCanonical[source.canonical_term];
        expect(inRich || aliasOnly !== undefined, `${set.name}:${source.term_key}`).toBe(true);
        if (!inRich && aliasOnly !== undefined) {
          expect(aliasOnly, `${set.name}:${source.term_key}`).toEqual(
            sourceAliases.get(source.term_key) ?? [],
          );
        }
      }
      expect(body.budget_trimmed ?? [], set.name).not.toContain('ubiquitous_language');
      expect(body.budget_trimmed ?? [], set.name).not.toContain(
        'ubiquitous_language.forbidden_aliases',
      );
      // G1: rule text is never truncated, and decision questions stay
      // intact on these pilot sets.
      expect(body.budget_trimmed ?? [], set.name).not.toContain('outcomes.text');
      expect(body.budget_trimmed ?? [], set.name).not.toContain('constraints.text');
      expect(body.budget_trimmed ?? [], set.name).not.toContain('decisions.question');
      for (const constraint of body.constraints) {
        const stored = storedConstraintById.get(constraint.id);
        expect(stored, `${set.name}:${constraint.id}`).toBeDefined();
        expect(constraint.invariant, `${set.name}:${constraint.id}`).toBe(stored?.invariant);
      }
      for (const outcome of body.outcomes) {
        const stored = storedOutcomeById.get(outcome.id);
        expect(stored, `${set.name}:${outcome.id}`).toBeDefined();
        expect(outcome.observable, `${set.name}:${outcome.id}`).toBe(stored?.observable);
        expect(outcome.proof, `${set.name}:${outcome.id}`).toBe(stored?.proof);
      }
      for (const decision of body.decisions ?? []) {
        const storedQuestion = storedQuestionById.get(decision.id);
        if (storedQuestion !== undefined) {
          expect(decision.question, `${set.name}:${decision.id}`).toBe(storedQuestion);
        }
      }
    }
    const sorted = [...latencies].sort((a, b) => a - b);
    const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
    console.log(`pilot capsule p95 latency: ${Math.round(p95)}ms`);
    expect(p95).toBeLessThanOrEqual(1000);
  });

  it('returns the three pilot card capsules with ranked rules and explicit coverage', async () => {
    const pc18Paths = [
      'packages/openclinxr/rest/src/routes/scenario-proposal/store.ts',
      'packages/openclinxr/rest/src/routes/scenario-proposal/routes.ts',
      'packages/openclinxr/rest/src/api-types.ts',
      'apps/api/src/api-bootstrap.ts',
      'packages/openclinxr/data-mongodb/src/',
    ];
    const pc17Paths = [
      'packages/openclinxr/rest/src/built-bundle-resolution.ts',
      'packages/openclinxr/rest/src/api-route-support.ts',
      'packages/openclinxr/graphql/src/schema.graphql',
      'packages/openclinxr/ui-route-admin/src/scenario-detail-workbench.tsx',
    ];
    const pc14Paths = [
      'packages/openclinxr/rest/src/routes/encounter-bundle-promotion/faculty-encounter-bundle-promotion.ts',
      'packages/openclinxr/rest/src/routes/encounter-bundle-promotion/encounter-bundle-promotion-routes.ts',
      'packages/openclinxr/rest/src/routes/encounter-bundle-promotion/encounter-bundle-promotion-routes.test.ts',
      'packages/openclinxr/ui-route-admin/src/encounter-bundle-promotion/',
      'packages/openclinxr/ui-route-admin/src/seed-blueprint-workbench.tsx',
    ];

    const pc18 = await capsuleFor(runtime, workerToken, pc18Paths);
    expect(constraintIds(pc18)).toContain('CON-CLIN-04');
    expect(
      pc18.constraints.find((entry) => entry.id === 'CON-CLIN-04')?.watch_paths,
    ).toContainEqual({
      github_repo_id: REPO_ID,
      prefix: 'packages/openclinxr/rest/src/routes/scenario-proposal/',
    });
    expect(pc18.forbidden?.[0]).toMatch(/^Administering scenarios that have not passed/);
    expect(pc18.constraint_coverage?.requested_paths).toBe(5);
    expect(pc18.total_forbidden).toBe(19);
    expect(pc18.total_unlocked).toBe(15);

    const pc17 = await capsuleFor(runtime, workerToken, pc17Paths);
    expect(pc17.forbidden?.[0]).toMatch(/^Playing an unapproved, stale or damaged case build/);
    const pc17Glossary = pc17.ubiquitous_language ?? [];
    const approvedBuild =
      pc17Glossary.find((term) => term.canonical_term === 'Approved Build')?.forbidden_aliases ??
      pc17.glossary_aliases?.['Approved Build'];
    expect(approvedBuild).toEqual(['latest build', 'current build']);

    const pc14 = await capsuleFor(runtime, workerToken, pc14Paths);
    expect(pc14.constraints).toEqual([]);
    expect(pc14.constraint_coverage).toEqual({ requested_paths: 5, matched_paths: 0 });
    const pc14Contexts = (pc14.bounded_contexts ?? []).map((context) => context.context_key);
    expect(pc14Contexts).toEqual(
      expect.arrayContaining(['clinical-review-evidence', 'encounter-authoring']),
    );
    expect(pc14Contexts).not.toContain('exam-encounter');
  });

  it('re-applies the seed exactly once from stored version 4 (A1)', async () => {
    await runtime.db.query(`UPDATE self_model_seeds SET version = 4 WHERE project_id = $1`, [
      OPENCLINXR_PROJECT_ID,
    ]);
    await seedDevConsole(runtime);
    const afterReseed = await runtime.db.query<{ version: number; intent_version: number }>(
      `SELECT s.version, p.intent_version
       FROM self_model_seeds s JOIN projects p ON p.id = s.project_id
       WHERE s.project_id = $1`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(Number(afterReseed[0]?.version)).toBe(OPENCLINXR_SEED_VERSION);
    const intentAfterReseed = Number(afterReseed[0]?.intent_version);

    const fresh = await seedDevConsole(runtime);
    const afterSecond = await runtime.db.query<{ intent_version: number }>(
      `SELECT intent_version FROM projects WHERE id = $1`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(Number(afterSecond[0]?.intent_version)).toBe(intentAfterReseed);

    const body = await capsuleFor(runtime, fresh.agents.opencode!, [
      'packages/openclinxr/ui-route-admin/src/scenario-review-gate-panel.tsx',
    ]);
    expect(constraintIds(body)).toEqual(expect.arrayContaining(['CON-CLIN-04', 'CON-CLIN-10']));
  });

  it('preserves pilot evidence, notes and decisions across a forced re-seed (F2)', async () => {
    const tokens = await seedDevConsole(runtime);
    workerToken = tokens.agents.opencode!;

    const evidence = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'unit_test',
        uri: 'https://example.test/f2-pilot-evidence',
        result: 'pass',
        summary: 'F2 pilot evidence must survive reseed',
      },
      auth(workerToken),
    );
    expect(evidence.status).toBe(200);
    const evidenceId = (evidence.body as { evidence_id: string }).evidence_id;

    // OUT-* ref: the old seed deleted notes matching OUT-% wholesale.
    const noted = await handleHttpTool(
      runtime,
      'record_note',
      {
        kind: 'adaptation',
        ref_id: 'OUT-XR-07',
        message: 'F2 pilot note must survive reseed',
      },
      auth(workerToken),
    );
    expect(noted.status).toBe(200);

    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question: 'F2 pilot decision must survive reseed?',
        contenders: [{ label: 'Approved build', github_repo_id: REPO_ID, ref: 'main' }],
      },
      auth(workerToken),
    );
    expect(opened.status).toBe(200);
    const userDecisionId = (opened.body as { decision: { id: string } }).decision.id;
    expect(userDecisionId).not.toMatch(/^D-[1-5]$/);

    // G2: settle a seeded decision (D-1) directly — a forced re-seed must
    // not reset its lifecycle columns (status/verdict/provisional/version).
    const seededVerdict = {
      winner_id: 'D-1:opt-1',
      result: 'pass',
      rationale: 'F2/G2 pilot verdict must survive reseed',
      assumptions: [],
      tier: 'real_surface_verdict',
      actor_id: 'own_patrick',
      at: '2026-12-25T00:00:00.000Z',
      review_surface: 'headset_worn',
    };
    await runtime.db.query(
      `UPDATE decisions
       SET status = 'certified', verdict = $3::jsonb,
           provisional_contender_id = 'D-1:opt-1', version = 3
       WHERE project_id = $1 AND id = $2`,
      [OPENCLINXR_PROJECT_ID, 'D-1', JSON.stringify(seededVerdict)],
    );

    await runtime.db.query(`UPDATE self_model_seeds SET version = 4 WHERE project_id = $1`, [
      OPENCLINXR_PROJECT_ID,
    ]);
    const fresh = await seedDevConsole(runtime);
    workerToken = fresh.agents.opencode!;

    const listed = await handleHttpTool(
      runtime,
      'list_evidence',
      { target_id: 'OUT-XR-07' },
      auth(workerToken),
    );
    expect(listed.status).toBe(200);
    const evidenceRows = (
      listed.body as { evidence: Array<{ id: string; summary: string | null }> }
    ).evidence;
    expect(evidenceRows.some((row) => row.id === evidenceId)).toBe(true);
    expect(
      evidenceRows.some((row) => row.summary === 'F2 pilot evidence must survive reseed'),
    ).toBe(true);

    const notes = await handleHttpTool(
      runtime,
      'list_notes',
      { kind: 'adaptation', ref_id: 'OUT-XR-07' },
      auth(workerToken),
    );
    expect(notes.status).toBe(200);
    const noteRows = (notes.body as { notes: Array<{ message: string | null }> }).notes;
    expect(noteRows.some((note) => note.message === 'F2 pilot note must survive reseed')).toBe(
      true,
    );

    const decision = await handleHttpTool(
      runtime,
      'get_decision',
      { decision_id: userDecisionId },
      auth(workerToken),
    );
    expect(decision.status).toBe(200);

    // G2: the settled seeded decision survived the forced re-seed intact.
    const settledRows = await runtime.db.query<{
      status: string;
      verdict: unknown;
      provisional_contender_id: string | null;
      version: number;
    }>(
      `SELECT status, verdict, provisional_contender_id, version
       FROM decisions WHERE project_id = $1 AND id = 'D-1'`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(settledRows[0]?.status).toBe('certified');
    expect(Number(settledRows[0]?.version)).toBe(3);
    expect(settledRows[0]?.provisional_contender_id).toBe('D-1:opt-1');
    const survivedVerdict = (
      typeof settledRows[0]?.verdict === 'string'
        ? JSON.parse(settledRows[0].verdict)
        : settledRows[0]?.verdict
    ) as { result?: string; winner_id?: string; rationale?: string } | null | undefined;
    expect(survivedVerdict?.result).toBe('pass');
    expect(survivedVerdict?.winner_id).toBe('D-1:opt-1');
    expect(survivedVerdict?.rationale).toBe('F2/G2 pilot verdict must survive reseed');

    // Seeded primitives are still present exactly once after the re-seed.
    const seeded = await runtime.db.query<{ decisions: number; seeded_evidence: number }>(
      `SELECT
         (SELECT count(*)::int FROM decisions WHERE project_id = $1) AS decisions,
         (SELECT count(*)::int FROM evidence WHERE project_id = $1 AND id LIKE 'ev_ocxr_v4_%') AS seeded_evidence`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(Number(seeded[0]?.seeded_evidence)).toBe(20);
    expect(Number(seeded[0]?.decisions)).toBeGreaterThanOrEqual(6);
  });
});

describe('A3 branch claims disabled and A4 telemetry', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;

  beforeAll(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    ownerToken = tokens.owner;
    workerToken = tokens.agents.claude!;
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  it('disables branch claims for OpenClinXR without writing scopes (A3)', async () => {
    const flags = await runtime.db.query<{ id: string; branch_claims_enabled: boolean }>(
      `SELECT id, branch_claims_enabled FROM projects WHERE id IN ($1, 'prj_intentmeans') ORDER BY id`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(flags.find((row) => row.id === OPENCLINXR_PROJECT_ID)?.branch_claims_enabled).toBe(
      false,
    );
    expect(flags.find((row) => row.id === 'prj_intentmeans')?.branch_claims_enabled).toBe(true);

    const claimed = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      {
        github_repo_id: REPO_ID,
        branch: 'feat/pilot-smoke',
        outcome_id: 'OUT-XR-07',
        paths: ['packages/openclinxr/rest/src/built-bundle-resolution.ts'],
      },
      auth(workerToken),
    );
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({
      branch_claims_enabled: false,
      claimed: false,
      message: expect.stringContaining('BothyBoard'),
    });

    const released = await handleHttpTool(
      runtime,
      'release_branch_scope',
      { github_repo_id: REPO_ID, branch: 'feat/pilot-smoke' },
      auth(workerToken),
    );
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({ branch_claims_enabled: false, claimed: false });

    const scopes = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM branch_scopes WHERE project_id = $1`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(Number(scopes[0]?.n)).toBe(0);
  });

  it('keeps branch claims enabled for other projects (A3)', async () => {
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Other Project', github_oauth_token: 'local-oauth' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    const otherToken = (created.body as { token: string }).token;
    const attempted = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      {
        github_repo_id: REPO_ID,
        branch: 'feat/other',
        outcome_id: 'O-NOPE',
        paths: ['src/'],
      },
      auth(otherToken),
    );
    // Enabled projects go through normal validation (unknown repo here),
    // never the disabled-projects message.
    expect(attempted.status).not.toBe(200);
    expect(JSON.stringify(attempted.body)).not.toContain('BothyBoard');
  });

  it('logs tool telemetry with card/arm tags and summarises it owner-only (A4)', async () => {
    const viaHeaders = await handleHttpTool(
      runtime,
      'get_intent_context',
      {
        github_repo_id: REPO_ID,
        paths: ['packages/openclinxr/rest/src/built-bundle-resolution.ts'],
      },
      auth(workerToken, {
        'x-intentmeans-card-id': 'CARD-A4',
        'x-intentmeans-arm': 'sidecar',
      }),
    );
    expect(viaHeaders.status).toBe(200);

    const viaBody = await handleHttpTool(
      runtime,
      'record_note',
      {
        kind: 'adaptation',
        message: 'telemetry body-tagged note',
        card_id: 'CARD-A4',
        arm: 'control',
      },
      auth(workerToken),
    );
    expect(viaBody.status).toBe(200);

    const summary = await handleHttpTool(runtime, 'get_telemetry_summary', {}, auth(ownerToken));
    expect(summary.status).toBe(200);
    const body = summary.body as {
      total_calls: number;
      availability: number;
      p95_latency_ms: number;
      tools: Array<{ tool_name: string; count: number; avg_approx_tokens: number }>;
      by_arm: Array<{ arm: string; count: number }>;
      by_card: Array<{ card_id: string; count: number }>;
    };
    expect(body.total_calls).toBeGreaterThan(0);
    expect(body.availability).toBeGreaterThanOrEqual(0);
    expect(body.availability).toBeLessThanOrEqual(1);
    expect(
      body.tools.find((tool) => tool.tool_name === 'get_intent_context')?.count,
    ).toBeGreaterThan(0);
    expect(body.by_arm.find((entry) => entry.arm === 'sidecar')?.count).toBeGreaterThan(0);
    expect(body.by_card.find((entry) => entry.card_id === 'CARD-A4')?.count).toBeGreaterThan(0);

    const denied = await handleHttpTool(runtime, 'get_telemetry_summary', {}, auth(workerToken));
    expect(denied.status).toBe(403);
  });

  it('classifies telemetry into setup, card_runs and unattributed blocks', async () => {
    type TelemetryBlock = {
      count: number;
      error_count: number;
      availability: number | null;
      errors_by_code: Record<string, number>;
    };
    type TelemetrySummary = {
      total_calls: number;
      error_count: number;
      availability: number;
      setup: TelemetryBlock;
      card_runs: TelemetryBlock;
      unattributed: TelemetryBlock;
    };

    await runtime.db.query(`DELETE FROM tool_telemetry WHERE project_id = $1`, [
      OPENCLINXR_PROJECT_ID,
    ]);
    // Pair 1 shape: 8 setup calls (4 errors) plus 6 card calls (0 errors).
    // One setup call carries a card id and must still classify as setup.
    const seedRows: Array<{
      tool: string;
      card: string | null;
      outcome: string;
    }> = [
      { tool: 'create_project', card: null, outcome: 'ok' },
      { tool: 'init', card: null, outcome: 'ok' },
      { tool: 'register_repo', card: 'PC-18', outcome: 'VALIDATION_ERROR' },
      { tool: 'upsert_intent', card: 'PC-18', outcome: 'VALIDATION_ERROR' },
      { tool: 'upsert_profile', card: null, outcome: 'NOT_FOUND' },
      { tool: 'create_principal', card: null, outcome: 'VALIDATION_ERROR' },
      { tool: 'issue_token', card: null, outcome: 'ok' },
      { tool: 'get_telemetry_summary', card: null, outcome: 'ok' },
      { tool: 'get_intent_context', card: 'PC-18', outcome: 'ok' },
      { tool: 'get_intent_context', card: 'PC-18', outcome: 'ok' },
      { tool: 'record_note', card: 'PC-18', outcome: 'ok' },
      { tool: 'get_intent_context', card: 'PC-17', outcome: 'ok' },
      { tool: 'record_evidence', card: 'PC-17', outcome: 'ok' },
      { tool: 'list_notes', card: 'PC-17', outcome: 'ok' },
    ];
    for (const row of seedRows) {
      await runtime.db.query(
        `INSERT INTO tool_telemetry (project_id, tool_name, card_id, arm, latency_ms, approx_tokens, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [OPENCLINXR_PROJECT_ID, row.tool, row.card, 'sidecar', 12, 100, row.outcome],
      );
    }

    const summaryFor = async (body: Record<string, unknown>): Promise<TelemetrySummary> => {
      const res = await handleHttpTool(runtime, 'get_telemetry_summary', body, auth(ownerToken));
      expect(res.status).toBe(200);
      return res.body as TelemetrySummary;
    };

    const summary = await summaryFor({});
    expect(summary.total_calls).toBe(14);
    expect(summary.error_count).toBe(4);
    expect(summary.availability).toBeCloseTo(10 / 14);
    expect(summary.setup).toMatchObject({
      count: 8,
      error_count: 4,
      errors_by_code: { NOT_FOUND: 1, VALIDATION_ERROR: 3 },
    });
    expect(summary.setup.availability).toBeCloseTo(0.5);
    expect(summary.card_runs).toMatchObject({
      count: 6,
      error_count: 0,
      availability: 1,
      errors_by_code: {},
    });
    expect(summary.unattributed).toMatchObject({
      count: 0,
      error_count: 0,
      availability: null,
      errors_by_code: {},
    });
    expect(summary.setup.count + summary.card_runs.count + summary.unattributed.count).toBe(
      summary.total_calls,
    );

    // The card filter applies before classification blocks are computed.
    const pc18 = await summaryFor({ card_id: 'PC-18' });
    expect(pc18.total_calls).toBe(5);
    expect(pc18.setup).toMatchObject({ count: 2, error_count: 2 });
    expect(pc18.card_runs).toMatchObject({ count: 3, error_count: 0, availability: 1 });
    expect(pc18.unattributed.availability).toBeNull();

    // A card call with an error lands in card_runs with its error code.
    await runtime.db.query(
      `INSERT INTO tool_telemetry (project_id, tool_name, card_id, arm, latency_ms, approx_tokens, outcome)
       VALUES ($1, 'get_intent_context', 'PC-17', 'sidecar', 9, 40, 'NOT_FOUND')`,
      [OPENCLINXR_PROJECT_ID],
    );
    // An untagged authenticated call is unattributed, not a card run.
    await runtime.db.query(
      `INSERT INTO tool_telemetry (project_id, tool_name, card_id, arm, latency_ms, approx_tokens, outcome)
       VALUES ($1, 'list_notes', NULL, NULL, 3, 10, 'ok')`,
      [OPENCLINXR_PROJECT_ID],
    );
    // The two summary calls above recorded themselves as setup rows after
    // answering; remove those test-generated rows (keeping the seeded
    // get_telemetry_summary row) so the extra-row counts below stay exact.
    await runtime.db.query(
      `DELETE FROM tool_telemetry
       WHERE project_id = $1 AND tool_name = 'get_telemetry_summary'
         AND id NOT IN (
           SELECT MIN(id) FROM tool_telemetry
           WHERE project_id = $1 AND tool_name = 'get_telemetry_summary'
         )`,
      [OPENCLINXR_PROJECT_ID],
    );
    const afterExtra = await summaryFor({});
    expect(afterExtra.total_calls).toBe(16);
    expect(afterExtra.card_runs).toMatchObject({
      count: 7,
      error_count: 1,
      errors_by_code: { NOT_FOUND: 1 },
    });
    expect(afterExtra.card_runs.availability).toBeCloseTo(6 / 7);
    expect(afterExtra.unattributed).toMatchObject({ count: 1, error_count: 0, availability: 1 });
    expect(
      afterExtra.setup.count + afterExtra.card_runs.count + afterExtra.unattributed.count,
    ).toBe(afterExtra.total_calls);
  });

  it('never fails a tool call when telemetry storage is unavailable (A4)', async () => {
    await runtime.db.query(`ALTER TABLE tool_telemetry RENAME TO tool_telemetry_bak`);
    try {
      const res = await handleHttpTool(runtime, 'list_notes', {}, auth(workerToken));
      expect(res.status).toBe(200);
    } finally {
      await runtime.db.query(`ALTER TABLE tool_telemetry_bak RENAME TO tool_telemetry`);
    }
  });
});

describe('A5 web_reviewed separation in the engine', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;

  beforeAll(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    ownerToken = tokens.owner;
    workerToken = tokens.agents.claude!;
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  it('defaults agent_harness evidence to automated and stores a web_reviewed human verdict distinctly', async () => {
    const agent = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'unit_test',
        uri: 'https://example.test/a5-agent',
        result: 'pass',
        summary: 'agent run',
      },
      auth(workerToken),
    );
    expect(agent.status).toBe(200);
    expect(agent.body).toMatchObject({ review_surface: 'automated' });

    const web = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/a5-web',
        tier: 'real_surface_verdict',
        review_surface: 'web_reviewed',
        result: 'pass',
        summary: 'accepted in the browser at this commit',
      },
      auth(ownerToken),
    );
    expect(web.status).toBe(200);
    expect(web.body).toMatchObject({ review_surface: 'web_reviewed' });

    const listed = await handleHttpTool(
      runtime,
      'list_evidence',
      { target_id: 'CON-CLIN-03', tier: 'real_surface_verdict' },
      auth(ownerToken),
    );
    expect(listed.status).toBe(200);
    const rows = (
      listed.body as { evidence: Array<{ review_surface: string | null; summary: string | null }> }
    ).evidence;
    expect(rows.some((row) => row.review_surface === 'web_reviewed')).toBe(true);

    // A human verdict with no explicit surface is stored unspecified
    // (NULL) — never silently headset_worn (F3).
    const unspecified = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/a5-unspecified',
        tier: 'real_surface_verdict',
        result: 'pass',
        summary: 'verdict with omitted surface',
      },
      auth(ownerToken),
    );
    expect(unspecified.status).toBe(200);
    expect(unspecified.body).toMatchObject({ review_surface: null });

    const consoleState = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(consoleState.status).toBe(200);
    const receipts = (
      consoleState.body as {
        receipts: Array<{ review_surface: string | null; summary: string | null }>;
      }
    ).receipts;
    expect(
      receipts.some(
        (row) =>
          row.summary === 'accepted in the browser at this commit' &&
          row.review_surface === 'web_reviewed',
      ),
    ).toBe(true);
  });

  it('rejects select_winner pass with web_reviewed for a worn-required decision, accepts headset_worn', async () => {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question: 'Does the approved build play on Quest?',
        contenders: [{ label: 'Approved build', github_repo_id: REPO_ID, ref: 'main' }],
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    const decision = (opened.body as { decision: { id: string; version: number } }).decision;

    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: decision.version },
      auth(ownerToken),
    );
    expect(finished.status).toBe(200);
    const awaiting = (finished.body as { decision: { id: string; version: number } }).decision;

    const webAttempt = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: awaiting.id,
        expected_version: awaiting.version,
        result: 'pass',
        head_sha: PINNED_SHA,
        kind: 'trace',
        rationale: 'Reviewed in the browser only.',
        review_surface: 'web_reviewed',
      },
      auth(ownerToken),
    );
    expect(webAttempt.status).toBe(422);
    expect(JSON.stringify(webAttempt.body)).toContain('headset_worn');

    const wornAttempt = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: awaiting.id,
        expected_version: awaiting.version,
        result: 'pass',
        head_sha: PINNED_SHA,
        kind: 'trace',
        rationale: 'Worn streamed session of the same case.',
        review_surface: 'headset_worn',
      },
      auth(ownerToken),
    );
    expect(wornAttempt.status).toBe(200);
    const certified = (
      wornAttempt.body as { decision: { status: string; verdict: { review_surface?: string } } }
    ).decision;
    expect(certified.status).toBe('certified');
    expect(certified.verdict.review_surface).toBe('headset_worn');
  });

  it('omitted surface stays unspecified and cannot satisfy a worn requirement; legacy pre-011 rows can (F3)', async () => {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question: 'Does the approved build play on Quest (F3)?',
        constraint_ids: ['CON-CLIN-03'],
        contenders: [
          { label: 'Approved build', github_repo_id: REPO_ID, ref: 'feat/api-friction-fixes-v2' },
        ],
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    const decision = (opened.body as { decision: { id: string; version: number } }).decision;

    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: decision.version },
      auth(ownerToken),
    );
    expect(finished.status).toBe(200);

    // select_winner with an omitted surface must not pass a worn-required
    // decision (it is unspecified, not headset_worn).
    const awaiting = (finished.body as { decision: { id: string; version: number } }).decision;
    const omittedAttempt = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: awaiting.id,
        expected_version: awaiting.version,
        result: 'pass',
        head_sha: PINNED_SHA,
        kind: 'trace',
        rationale: 'No surface stated.',
      },
      auth(ownerToken),
    );
    expect(omittedAttempt.status).toBe(422);
    expect(JSON.stringify(omittedAttempt.body)).toContain('unspecified');

    // An omitted-surface verdict recorded post-011 does not attach proof.
    const recorded = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/f3-unspecified',
        tier: 'real_surface_verdict',
        result: 'pass',
        summary: 'F3 unspecified-surface verdict',
      },
      auth(ownerToken),
    );
    expect(recorded.status).toBe(200);
    expect(recorded.body).toMatchObject({ review_surface: null });
    const evidenceId = (recorded.body as { evidence_id: string }).evidence_id;

    const consoleFor = async () => {
      const res = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
      expect(res.status).toBe(200);
      const decisions = (
        res.body as {
          decisions: Array<{ id: string; settle_unlocked: boolean }>;
        }
      ).decisions;
      return decisions.find((item) => item.id === decision.id);
    };
    expect((await consoleFor())?.settle_unlocked).toBe(false);

    // Backdating the same row to before migration 011 applied makes it a
    // legacy row, which keeps its prior meaning and attaches proof.
    await runtime.db.query(
      `UPDATE evidence
       SET at = (SELECT applied_at FROM schema_migrations WHERE id = '011_evidence_review_surface.sql') - interval '1 day'
       WHERE project_id = $1 AND id = $2`,
      [OPENCLINXR_PROJECT_ID, evidenceId],
    );
    expect((await consoleFor())?.settle_unlocked).toBe(true);
  });
});

describe('A6 smoke write paths without GitHub App credentials', () => {
  let runtime: Runtime;
  let workerToken: string;
  let savedAppId: string | undefined;
  let savedPrivateKey: string | undefined;

  beforeAll(async () => {
    savedAppId = process.env.GITHUB_APP_ID;
    savedPrivateKey = process.env.GITHUB_APP_PRIVATE_KEY;
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_PRIVATE_KEY;
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new UnconfiguredGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    workerToken = tokens.agents.claude!;
    expect(process.env.GITHUB_APP_ID).toBeUndefined();
    expect(process.env.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
  });

  afterAll(async () => {
    if (savedAppId !== undefined) process.env.GITHUB_APP_ID = savedAppId;
    if (savedPrivateKey !== undefined) process.env.GITHUB_APP_PRIVATE_KEY = savedPrivateKey;
    await runtime.db.close();
  });

  it('worker can read context, note, open a decision, and record/read evidence with no GitHub App', async () => {
    const capsule = await capsuleFor(runtime, workerToken, [
      'packages/openclinxr/ui-route-admin/src/scenario-review-gate-panel.tsx',
    ]);
    expect(constraintIds(capsule)).toEqual(expect.arrayContaining(['CON-CLIN-04', 'CON-CLIN-10']));

    const noted = await handleHttpTool(
      runtime,
      'record_note',
      { kind: 'adaptation', ref_id: 'OUT-XR-07', message: 'A6 smoke adaptation note' },
      auth(workerToken),
    );
    expect(noted.status).toBe(200);
    const notes = await handleHttpTool(
      runtime,
      'list_notes',
      { kind: 'adaptation' },
      auth(workerToken),
    );
    expect(notes.status).toBe(200);
    const noteRows = (notes.body as { notes: Array<{ message: string | null }> }).notes;
    expect(noteRows.some((note) => note.message === 'A6 smoke adaptation note')).toBe(true);

    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question: 'A6 smoke decision without GitHub?',
        contenders: [{ label: 'Approved build', github_repo_id: REPO_ID, ref: 'main' }],
      },
      auth(workerToken),
    );
    expect(opened.status).toBe(200);
    const openedDecision = (
      opened.body as {
        decision: { id: string; status: string; contenders: Array<{ ref_verified: boolean }> };
      }
    ).decision;
    expect(openedDecision.status).toBe('open');
    expect(openedDecision.contenders[0]?.ref_verified).toBe(false);

    const readBack = await handleHttpTool(
      runtime,
      'get_decision',
      { decision_id: openedDecision.id },
      auth(workerToken),
    );
    expect(readBack.status).toBe(200);

    const constraintEvidence = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'CON-CLIN-04',
        github_repo_id: REPO_ID,
        head_sha: HEAD_SHA,
        kind: 'unit_test',
        uri: 'https://example.test/a6-constraint',
        result: 'pass',
        summary: 'A6 smoke constraint evidence',
      },
      auth(workerToken),
    );
    expect(constraintEvidence.status).toBe(200);
    expect(constraintEvidence.body).toMatchObject({ review_surface: 'automated' });

    const outcomeEvidence = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        github_repo_id: REPO_ID,
        head_sha: HEAD_SHA,
        kind: 'unit_test',
        uri: 'https://example.test/a6-outcome',
        result: 'pass',
        summary: 'A6 smoke outcome evidence',
      },
      auth(workerToken),
    );
    expect(outcomeEvidence.status).toBe(200);

    const listedConstraint = await handleHttpTool(
      runtime,
      'list_evidence',
      { target_type: 'constraint', target_id: 'CON-CLIN-04' },
      auth(workerToken),
    );
    expect(listedConstraint.status).toBe(200);
    const constraintRows = (
      listedConstraint.body as {
        evidence: Array<{ summary: string | null; review_surface: string | null }>;
      }
    ).evidence;
    expect(
      constraintRows.some(
        (row) =>
          row.summary === 'A6 smoke constraint evidence' && row.review_surface === 'automated',
      ),
    ).toBe(true);

    const listedOutcome = await handleHttpTool(
      runtime,
      'list_evidence',
      { target_type: 'outcome', target_id: 'OUT-XR-07' },
      auth(workerToken),
    );
    expect(listedOutcome.status).toBe(200);
    const outcomeRows = (
      listedOutcome.body as {
        evidence: Array<{ summary: string | null; review_surface: string | null }>;
      }
    ).evidence;
    expect(
      outcomeRows.some(
        (row) => row.summary === 'A6 smoke outcome evidence' && row.review_surface === 'automated',
      ),
    ).toBe(true);
  });

  it('rejects worker real_surface_verdict attempts', async () => {
    const attempt = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'trace',
        uri: 'https://example.test/a6-forged-verdict',
        tier: 'real_surface_verdict',
        result: 'pass',
        summary: 'worker trying to stamp a human verdict',
      },
      auth(workerToken),
    );
    expect(attempt.status).toBe(403);
    expect(attempt.body).toMatchObject({ error: 'FORBIDDEN_ROLE' });

    const webAttempt = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'trace',
        uri: 'https://example.test/a6-forged-web-verdict',
        tier: 'real_surface_verdict',
        review_surface: 'web_reviewed',
        result: 'pass',
      },
      auth(workerToken),
    );
    expect(webAttempt.status).toBe(403);
  });
});
