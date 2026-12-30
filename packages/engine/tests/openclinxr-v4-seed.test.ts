import {
  createRuntime,
  handleHttpTool,
  listAdminProjects,
  OPENCLINXR_PROJECT_ID,
  OPENCLINXR_SEED_KEY,
  OPENCLINXR_SEED_VERSION,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('OpenClinXR v4 seed', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await openTestDb();
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('seeds OpenClinXR v4 idempotently with verified primitive counts', async () => {
    const first = await seedDevConsole(runtime);
    const second = await seedDevConsole(runtime);
    expect(second.owner).not.toBe(first.owner);
    expect(second.owner).toMatch(/^im_[0-9a-f]{64}$/);
    expect(second.closer).not.toBe(first.closer);

    const seed = await runtime.db.query<{ seed_key: string; version: number }>(
      `SELECT seed_key, version FROM self_model_seeds WHERE project_id = $1`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(seed[0]?.seed_key).toBe(OPENCLINXR_SEED_KEY);
    expect(Number(seed[0]?.version)).toBe(OPENCLINXR_SEED_VERSION);

    const counts = await runtime.db.query<{
      contexts: number;
      glossary: number;
      personas: number;
      closers: number;
      decisions: number;
      evidence: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM bounded_contexts WHERE project_id = $1 AND status = 'active') AS contexts,
         (SELECT count(*)::int FROM glossary_terms WHERE project_id = $1 AND status = 'active') AS glossary,
         (SELECT count(*)::int FROM principals WHERE project_id = $1 AND agent_id IS NOT NULL) AS personas,
         (SELECT count(*)::int FROM principals WHERE project_id = $1 AND role = 'delegated_closer') AS closers,
         (SELECT count(*)::int FROM decisions WHERE project_id = $1) AS decisions,
         (SELECT count(*)::int FROM evidence WHERE project_id = $1) AS evidence`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(Number(counts[0]?.contexts)).toBe(10);
    expect(Number(counts[0]?.glossary)).toBe(37);
    expect(Number(counts[0]?.personas)).toBe(5);
    expect(Number(counts[0]?.closers)).toBe(5);
    expect(Number(counts[0]?.decisions)).toBe(5);
    expect(Number(counts[0]?.evidence)).toBe(20);

    const intent = await runtime.db.query<{ outcomes: unknown; constraints: unknown }>(
      `SELECT outcomes, constraints FROM intent_versions
       WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
      [OPENCLINXR_PROJECT_ID],
    );
    const outcomes = intent[0]?.outcomes as Array<{ id: string }>;
    const constraints = intent[0]?.constraints as Array<{ id: string; blocks_merge: boolean }>;
    expect(outcomes).toHaveLength(19);
    expect(constraints).toHaveLength(27);
    expect(constraints.find((constraint) => constraint.id === 'CON-CLIN-10')?.blocks_merge).toBe(
      false,
    );
    expect(constraints.find((constraint) => constraint.id === 'CON-PRIV-02')?.blocks_merge).toBe(
      false,
    );

    const repos = await runtime.db.query<{ github_repo_id: number }>(
      `SELECT github_repo_id FROM project_repos WHERE project_id = $1 ORDER BY github_repo_id`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(repos.map((repo) => Number(repo.github_repo_id))).toEqual([1230462619, 1485145991]);
  });

  it('stores automated harness evidence as unsealed agent_harness, never real_surface_verdict', async () => {
    const tokens = await seedDevConsole(runtime);
    const listed = await handleHttpTool(runtime, 'list_evidence', {}, auth(tokens.owner));
    expect(listed.status).toBe(200);
    const evidence = (
      listed.body as {
        evidence: Array<{ tier: string; automated: boolean; sealed?: boolean }>;
      }
    ).evidence;
    expect(evidence.length).toBeGreaterThanOrEqual(20);
    expect(evidence.every((row) => row.tier === 'agent_harness')).toBe(true);
    expect(evidence.every((row) => row.automated)).toBe(true);
    expect(evidence.some((row) => row.tier === 'real_surface_verdict')).toBe(false);

    const sealed = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM evidence
       WHERE project_id = $1 AND tier = 'real_surface_verdict'`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(Number(sealed[0]?.n)).toBe(0);
  });

  it('exposes v4 contexts, glossary, personas, and unsettled decisions on the console', async () => {
    const tokens = await seedDevConsole(runtime);
    const consoleState = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(tokens.engineer),
    );
    expect(consoleState.status).toBe(200);
    const state = consoleState.body as {
      intent: { purpose: string; outcomes: unknown[]; constraints: Array<{ id: string }> };
      bounded_contexts: Array<{ context_key: string; watch_paths: string[] }>;
      ubiquitous_language: Array<{ canonical_term: string; forbidden_aliases: string[] }>;
      personas: Array<{ agent_id: string; role: string; automated: boolean }>;
      decisions: Array<{ id: string; settle_unlocked: boolean; contenders: unknown[] }>;
      settled_decisions: Array<{ id: string }>;
    };
    expect(state.intent.purpose).toMatch(/OpenClinXR gives medical students/);
    expect(state.intent.outcomes).toHaveLength(19);
    expect(state.intent.constraints.map((constraint) => constraint.id)).toEqual(
      expect.arrayContaining(['CON-CLIN-03', 'CON-CLIN-10', 'CON-PRIV-02', 'CON-POLICY-01']),
    );
    expect(state.bounded_contexts.map((context) => context.context_key).sort()).toEqual([
      'actor-asset-pipeline',
      'actor-dialogue',
      'bedside-demo',
      'capability-arena',
      'clinical-review-evidence',
      'encounter-authoring',
      'exam-encounter',
      'governance-enforcement',
      'learner-xr-runtime',
      'server-render-streaming',
    ]);
    expect(
      state.bounded_contexts.reduce((sum, context) => sum + context.watch_paths.length, 0),
    ).toBe(106);
    expect(state.ubiquitous_language).toHaveLength(37);
    expect(
      state.ubiquitous_language.some(
        (term) =>
          term.canonical_term === 'Web-Reviewed Verdict' &&
          term.forbidden_aliases.includes('headset-worn verdict'),
      ),
    ).toBe(true);
    expect(
      state.ubiquitous_language.some(
        (term) =>
          term.canonical_term === 'Exam Station' &&
          term.forbidden_aliases.includes('factory station'),
      ),
    ).toBe(true);
    const agents = state.personas.filter((persona) =>
      ['antigravity', 'claude', 'codex', 'grok', 'opencode'].includes(persona.agent_id),
    );
    expect(agents.map((persona) => persona.agent_id).sort()).toEqual([
      'antigravity',
      'claude',
      'codex',
      'grok',
      'opencode',
    ]);
    expect(agents.every((persona) => persona.role === 'worker' && persona.automated)).toBe(true);
    expect(state.decisions).toHaveLength(5);
    expect(state.decisions.reduce((sum, decision) => sum + decision.contenders.length, 0)).toBe(14);
    expect(state.decisions.every((decision) => decision.settle_unlocked === false)).toBe(true);
    expect(state.settled_decisions.map((decision) => decision.id).sort()).toEqual([
      'SD-BODY-SOURCE',
      'SD-HAIR',
      'SD-PERSISTENCE',
      'SD-RENDER-LOCATION',
    ]);
  });

  it('does not surface ordinary worker notes with SD- ref_ids as settled decisions', async () => {
    const tokens = await seedDevConsole(runtime);

    const hairNote = await handleHttpTool(
      runtime,
      'record_note',
      { kind: 'blocker', ref_id: 'SD-HAIR', message: 'Use X for hair (worker note)' },
      auth(tokens.engineer),
    );
    expect(hairNote.status).toBe(200);

    const newNote = await handleHttpTool(
      runtime,
      'record_note',
      { kind: 'blocker', ref_id: 'SD-NEW', message: 'Invent a settled decision (worker note)' },
      auth(tokens.engineer),
    );
    expect(newNote.status).toBe(200);

    // The notes themselves remain valid and readable via list_notes.
    const listed = await handleHttpTool(runtime, 'list_notes', {}, auth(tokens.engineer));
    expect(listed.status).toBe(200);
    const listedMessages = (listed.body as { notes: Array<{ message: string }> }).notes.map(
      (note) => note.message,
    );
    expect(listedMessages).toContain('Use X for hair (worker note)');
    expect(listedMessages).toContain('Invent a settled decision (worker note)');

    const consoleState = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(tokens.engineer),
    );
    expect(consoleState.status).toBe(200);
    const settled = (
      consoleState.body as {
        settled_decisions: Array<{ id: string; settled_choice: string; settled_by: string }>;
      }
    ).settled_decisions;

    // Neither worker message appears as (or inside) a settled decision.
    expect(JSON.stringify(settled)).not.toContain('Use X for hair (worker note)');
    expect(JSON.stringify(settled)).not.toContain('Invent a settled decision (worker note)');

    // The four seeded entries are still returned once each, unchanged.
    expect(settled).toHaveLength(4);
    expect(settled.map((decision) => decision.id).sort()).toEqual([
      'SD-BODY-SOURCE',
      'SD-HAIR',
      'SD-PERSISTENCE',
      'SD-RENDER-LOCATION',
    ]);
    const byId = new Map(settled.map((decision) => [decision.id, decision]));
    expect(byId.get('SD-HAIR')).toMatchObject({
      settled_choice:
        'Strands on hardware GPU with cards fallback; hair frozen at 2026-12-19 level.',
      settled_by: 'Shipped code (load-strand-hair.ts) + operator freeze 2026-12-19',
    });
    expect(byId.get('SD-BODY-SOURCE')).toMatchObject({
      settled_choice: 'MPFB/hm08 runtime body, Anny proportional reference.',
      settled_by: 'MADRs 0044, 0051, 0052 and directive D11',
    });
    expect(byId.get('SD-PERSISTENCE')).toMatchObject({
      settled_choice: 'MongoDB durable records + Colyseus live state.',
      settled_by: 'AGENTS.md product goal; MADR 0013',
    });
    expect(byId.get('SD-RENDER-LOCATION')).toMatchObject({
      settled_choice:
        'Server-side rendering streamed via open-cloudxr. Do not optimize for on-headset performance; render on the server and stream via OpenCloudXR (Patrick confirmed 2026-12-25).',
      settled_by: 'Patrick operator order 2026-12-16 (server-rendering order)',
    });
  });

  it('seeds the demo PR touched constraints from the files it actually changes', async () => {
    const tokens = await seedDevConsole(runtime);
    const res = await handleHttpTool(runtime, 'get_console_state', {}, auth(tokens.closer));
    expect(res.status).toBe(200);
    const state = res.body as {
      viewer: { closer_scope: { constraint_ids: string[] } | null };
      pull_requests: Array<{
        triggered_constraints: Array<{ id: string; touched: boolean }>;
      }>;
    };
    const pr = state.pull_requests[0];
    expect(pr).toBeTruthy();
    const touched = pr!.triggered_constraints
      .filter((constraint) => constraint.touched)
      .map((constraint) => constraint.id)
      .sort();
    // Every active constraint whose watch_paths match the demo PR files is touched.
    expect(touched).toEqual(['CON-CLIN-03', 'CON-CLIN-10', 'CON-PRIV-02', 'CON-STREAM-04'].sort());
    // The seeded closer (Maya, CON-CLIN-03 scope) can seal at least one touched constraint.
    const closerScope = new Set(state.viewer.closer_scope?.constraint_ids ?? []);
    expect(touched.some((id) => closerScope.has(id))).toBe(true);
  });

  it('uses negative placeholder GitHub IDs so real GitHub accounts cannot authenticate as seeded principals', async () => {
    await seedDevConsole(runtime);

    const seeded = await runtime.db.query<{ id: string; github_user_id: number | null }>(
      `SELECT id, github_user_id FROM principals WHERE project_id = $1 ORDER BY id ASC`,
      [OPENCLINXR_PROJECT_ID],
    );
    expect(seeded.length).toBeGreaterThan(0);
    for (const row of seeded) {
      expect(row.github_user_id).not.toBeNull();
      expect(Number(row.github_user_id)).toBeLessThan(0);
    }
    // Legacy positive placeholder IDs must not grant project membership.
    for (const githubUserId of [1, 2, 3, 20, 21, 22, 23, 24, 25]) {
      const result = await listAdminProjects(runtime.db, {
        githubUserId,
        login: `user-${githubUserId}`,
        oauthToken: 'oauth',
      });
      expect(result.projects.map((p) => p.project_id)).not.toContain(OPENCLINXR_PROJECT_ID);
    }
  });
});
