import { createDb } from '@intentmeans/db';
import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ID = 1230462619;
const HEAD_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

type Console = {
  viewer: { closer_scope: { constraint_ids: string[]; surfaces: string[] } | null };
  pull_requests: Array<{
    evaluation_pending: boolean;
    triggered_constraints: Array<{
      id: string;
      touched: boolean;
      surface: string | null;
      requires_review_surface: string | null;
      accepted_kinds: string[];
      definition_sha256: string;
    }>;
  }>;
  receipts: Array<Record<string, unknown>>;
};

describe('console fields the Closer review binds to', () => {
  let runtime: Runtime;
  let closer: Headers;

  beforeEach(async () => {
    runtime = createRuntime(await createDb({ usePglite: true }), new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    closer = new Headers({ authorization: `Bearer ${tokens.closer}` });
    await runtime.db.query(
      `UPDATE pr_evaluations SET touched_constraints = $1::jsonb WHERE github_repo_id = $2`,
      [JSON.stringify(['CON-CLIN-03']), REPO_ID],
    );
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function call(name: string, body: Record<string, unknown> = {}): Promise<unknown> {
    const res = await handleHttpTool(runtime, name, body, closer);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  async function view() {
    const state = (await call('get_console_state')) as Console;
    const pr = state.pull_requests[0];
    if (!pr) throw new Error('missing seeded PR');
    return { state, pr, find: (id: string) => pr.triggered_constraints.find((c) => c.id === id) };
  }

  it('returns the required review surface and accepted kinds per constraint', async () => {
    const { state, find } = await view();
    expect(find('CON-CLIN-03')).toMatchObject({
      touched: true,
      surface: 'quest3-webxr-runtime',
      requires_review_surface: 'headset_worn',
      accepted_kinds: ['screenshot', 'trace', 'benchmark', 'unit_test'],
    });
    expect(find('CON-CLIN-02')).toMatchObject({ touched: false, requires_review_surface: null });
    expect(find('CON-CLIN-01')).toMatchObject({ surface: null, accepted_kinds: [] });
    expect(state.viewer.closer_scope?.constraint_ids).toContain('CON-CLIN-03');
  });

  it('accepts every returned kind and identifies the receipt by constraint, repo and definition', async () => {
    const constraint = (await view()).find('CON-CLIN-03');
    for (const kind of constraint?.accepted_kinds ?? []) {
      await call('record_evidence', {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: REPO_ID,
        head_sha: HEAD_SHA,
        kind,
        uri: 'intentmeans://closer/test',
        tier: 'real_surface_verdict',
        review_surface: 'web_reviewed',
        result: 'pass',
      });
    }
    const { state } = await view();
    expect(state.receipts[0]).toMatchObject({
      target_type: 'constraint',
      target_id: 'CON-CLIN-03',
      github_repo_id: REPO_ID,
      head_sha: HEAD_SHA,
      definition_sha256: constraint?.definition_sha256,
      review_surface: 'web_reviewed',
    });
  });

  it('flags a PR whose touched constraints are still being evaluated', async () => {
    expect((await view()).pr.evaluation_pending).toBe(false);
    await runtime.db.query(`UPDATE pr_evaluations SET needs_eval = true`);
    expect((await view()).pr.evaluation_pending).toBe(true);
  });
});
