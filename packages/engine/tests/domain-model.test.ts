import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleMcp,
  type Runtime,
  SELF_MODEL_PROJECT_ID,
  SELF_MODEL_SEED_VERSION,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('bounded contexts, glossary, capsule, and self-model seed', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('lets owners upsert and archive contexts while workers stay read-only', async () => {
    const tokens = await seedDevConsole(runtime);
    const denied = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'scratch',
        name: 'Scratch',
        purpose: 'Should fail',
        watch_paths: ['tmp/**'],
      },
      auth(tokens.engineer),
    );
    expect(denied.status).toBe(403);

    const created = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'scratch',
        name: 'Scratch',
        purpose: 'Temporary context',
        watch_paths: ['tmp/**'],
        owned_concepts: ['Scratch'],
      },
      auth(tokens.owner),
    );
    expect(created.status).toBe(200);

    const listed = await handleHttpTool(
      runtime,
      'list_bounded_contexts',
      {},
      auth(tokens.engineer),
    );
    expect(listed.status).toBe(200);
    const contexts = (listed.body as { bounded_contexts: Array<{ context_key: string }> })
      .bounded_contexts;
    expect(contexts.some((entry) => entry.context_key === 'scratch')).toBe(true);

    const archived = await handleHttpTool(
      runtime,
      'archive_bounded_context',
      { context_key: 'scratch' },
      auth(tokens.owner),
    );
    expect(archived.status).toBe(200);
    const active = await handleHttpTool(runtime, 'list_bounded_contexts', {}, auth(tokens.owner));
    expect(
      (active.body as { bounded_contexts: Array<{ context_key: string }> }).bounded_contexts.some(
        (entry) => entry.context_key === 'scratch',
      ),
    ).toBe(false);
  });

  it('includes path-matched bounded contexts and glossary terms in get_intent_context', async () => {
    const tokens = await seedDevConsole(runtime);
    const capsule = await handleHttpTool(
      runtime,
      'get_intent_context',
      { paths: ['apps/ui-xr/src/main.ts'] },
      auth(tokens.owner),
    );
    expect(capsule.status).toBe(200);
    const body = capsule.body as {
      bounded_contexts: Array<{ context_key: string }>;
      ubiquitous_language: Array<{ term_key: string; forbidden_aliases: string[] }>;
    };
    expect(body.bounded_contexts[0]?.context_key).toBe('learner-xr-runtime');
    // Path-filtered capsules keep matched-context terms first (with their
    // forbidden_aliases); shared null-context terms (e.g.
    // sealed-human-verdict) are included only while they fit the budget.
    expect(body.ubiquitous_language.some((term) => term.term_key === 'learner-path')).toBe(true);
    expect(
      body.ubiquitous_language.find((term) => term.term_key === 'learner-path')?.forbidden_aliases,
    ).toEqual(['parity harness', 'test scene']);

    const mcp = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'intentmeans_get_intent_context',
          arguments: { paths: ['packages/engine/src/console.ts'] },
        },
      },
      auth(tokens.self_model.owner),
    );
    expect(mcp.status).toBe(200);
    const structured = (
      mcp.body as {
        result: {
          structuredContent: {
            bounded_contexts: Array<{ context_key: string }>;
            ubiquitous_language: Array<{ canonical_term: string; forbidden_aliases: string[] }>;
          };
        };
      }
    ).result.structuredContent;
    expect(structured.bounded_contexts[0]?.context_key).toBe('evidence-attestation');
    expect(
      structured.ubiquitous_language.some((term) =>
        term.forbidden_aliases.includes('sealed verdict'),
      ),
    ).toBe(true);
  });

  it('seeds the IntentMeans self-model idempotently and records blast radius contexts', async () => {
    const first = await seedDevConsole(runtime);
    const second = await seedDevConsole(runtime);
    expect(second.self_model.owner).not.toBe(first.self_model.owner);
    expect(second.self_model.owner).toMatch(/^im_[0-9a-f]{64}$/);

    const seed = await runtime.db.query<{ version: number; n: number }>(
      `SELECT version, (SELECT count(*)::int FROM bounded_contexts WHERE project_id = $1) AS n
       FROM self_model_seeds WHERE project_id = $1`,
      [SELF_MODEL_PROJECT_ID],
    );
    expect(Number(seed[0]?.version)).toBe(SELF_MODEL_SEED_VERSION);
    expect(Number(seed[0]?.n)).toBe(6);

    const glossary = await handleHttpTool(
      runtime,
      'list_glossary_terms',
      {},
      auth(second.self_model.owner),
    );
    const terms = (
      glossary.body as {
        glossary_terms: Array<{ canonical_term: string; forbidden_aliases: string[] }>;
      }
    ).glossary_terms;
    expect(terms.map((term) => term.canonical_term)).toEqual(
      expect.arrayContaining([
        'Intent',
        'Means',
        'Contender',
        'Cage Match',
        'Unsealed Automated Evidence',
        'Sealed Human Verdict',
        'Delegated Closer',
        'Project Owner',
        'Stale-Head Guard',
        'Scope Gate',
        'Bounded Context',
        'Agent Persona',
      ]),
    );

    const consoleState = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(second.self_model.engineer),
    );
    const state = consoleState.body as {
      project: { id: string };
      bounded_contexts: Array<{ context_key: string }>;
      ubiquitous_language: unknown[];
      intent: { constraints: Array<{ id: string }> };
    };
    expect(state.project.id).toBe(SELF_MODEL_PROJECT_ID);
    expect(state.bounded_contexts).toHaveLength(6);
    expect(state.intent.constraints.map((constraint) => constraint.id)).toEqual(
      expect.arrayContaining([
        'C-UX-ANTI-SLOP',
        'C-UX-EVIDENCE-SCARCITY',
        'C-UX-NO-BORROWED-LEGITIMACY',
        'C-UX-ENFORCEMENT-FLOOR',
      ]),
    );

    const demoConsole = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(second.engineer),
    );
    const demo = demoConsole.body as {
      pull_requests: Array<{
        blast_radius: { crossed_bounded_contexts: Array<{ context_key: string }> };
      }>;
    };
    expect(
      demo.pull_requests[0]?.blast_radius.crossed_bounded_contexts.map(
        (entry) => entry.context_key,
      ),
    ).toEqual(expect.arrayContaining(['learner-xr-runtime', 'clinical-review-evidence']));
  });
});
