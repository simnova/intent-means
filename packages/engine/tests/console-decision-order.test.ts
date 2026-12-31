import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

type ConsoleState = {
  decisions: Array<{ id: string; question: string; status: string }>;
};

describe('get_console_state decision order', () => {
  let runtime: Runtime;
  let owner: Headers;
  let projectId: string;

  beforeEach(async () => {
    runtime = createRuntime(await openTestDb(), new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    owner = new Headers({ authorization: `Bearer ${tokens.owner}` });
    const state = await handleHttpTool(runtime, 'get_console_state', {}, owner);
    expect(state.status).toBe(200);
    projectId = String((state.body as { project: { id: string } }).project.id);
    await runtime.db.query(`DELETE FROM decisions WHERE project_id = $1`, [projectId]);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function seedDecision(id: string, question: string): Promise<void> {
    await runtime.db.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,NULL,$8::jsonb,NULL,NULL,'[]'::jsonb,NULL,NULL,1)`,
      [
        projectId,
        id,
        'O-1',
        'owner_review',
        JSON.stringify([]),
        'open',
        question,
        JSON.stringify([]),
      ],
    );
  }

  it('returns Decisions in numeric id order with non-matching ids last', async () => {
    // Seed in an order that would expose lexicographic sorting (D-10 before D-2).
    await seedDecision('D-10', 'tenth');
    await seedDecision('legacy-note', 'non-matching');
    await seedDecision('D-2', 'second');
    await seedDecision('D-1', 'first');

    const res = await handleHttpTool(runtime, 'get_console_state', {}, owner);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as ConsoleState;

    expect(body.decisions.map((d) => d.id)).toEqual(['D-1', 'D-2', 'D-10', 'legacy-note']);
    // Fields are unchanged.
    expect(body.decisions.find((d) => d.id === 'D-10')).toMatchObject({
      question: 'tenth',
      status: 'open',
    });
  });
});
