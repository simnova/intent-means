import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 1230462619;
const REPO = 'simnova/OpenClinXR';
const REF_ONE = 'feat/api-friction-fixes-v2';
const REF_TWO = 'feat/contender-two';
const SHA_TWO = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('decision open validation', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let owner: Headers;
  let worker: Headers;

  beforeEach(async () => {
    github = new FakeGithubClient();
    runtime = createRuntime(await openTestDb(), github, {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    owner = new Headers({ authorization: `Bearer ${tokens.owner}` });
    worker = new Headers({ authorization: `Bearer ${tokens.agents.claude}` });
    github.refs.set(`${REPO}:${REF_TWO}`, SHA_TWO);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function call(name: string, body: Record<string, unknown>, headers: Headers = owner) {
    return handleHttpTool(runtime, name, body, headers);
  }

  async function ok(name: string, body: Record<string, unknown>, headers: Headers = owner) {
    const res = await call(name, body, headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as Record<string, unknown>;
  }

  function openBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      action: 'open',
      outcome_id: 'OUT-XR-07',
      surface: 'quest3-webxr-runtime',
      question: 'Which build ships?',
      budget: { max_rounds: 2 },
      contenders: [
        { label: 'Build 1', github_repo_id: REPO_ID, ref: REF_ONE },
        { label: 'Build 2', github_repo_id: REPO_ID, ref: REF_TWO },
      ],
      ...overrides,
    };
  }

  async function decisionCount(): Promise<number> {
    const rows = await runtime.db.query(`SELECT id FROM decisions WHERE project_id = $1`, [
      (await runtime.db.query(`SELECT id FROM projects LIMIT 1`))[0]!.id,
    ]);
    return rows.length;
  }

  async function decisionChangedCount(): Promise<number> {
    const rows = await runtime.db.query(
      `SELECT id FROM events WHERE kind = 'decision_changed' AND project_id = $1`,
      [(await runtime.db.query(`SELECT id FROM projects LIMIT 1`))[0]!.id],
    );
    return rows.length;
  }

  it('rejects unknown constraint id and leaves no decision/event', async () => {
    const beforeD = await decisionCount();
    const beforeE = await decisionChangedCount();
    const res = await call('decision', openBody({ constraint_ids: ['C-TYPO'] }));
    expect(res.status).toBe(422);
    expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
    expect((res.body as { error: string; message?: string }).message).toContain('C-TYPO');
    expect(await decisionCount()).toBe(beforeD);
    expect(await decisionChangedCount()).toBe(beforeE);
  });

  it('rejects retired constraint', async () => {
    // Get current intent and retire CON-CLIN-03
    const project = (
      await runtime.db.query(`SELECT id, intent_version FROM projects LIMIT 1`)
    )[0] as { id: string; intent_version: number };
    const row = (
      await runtime.db.query(
        `SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2`,
        [project.id, project.intent_version],
      )
    )[0] as {
      version: number;
      purpose: string;
      end_state: string;
      outcomes: unknown;
      constraints: unknown[];
      forbidden: unknown;
      unlocked: unknown;
    };
    const constraints = (row.constraints as Array<Record<string, unknown>>).map((c) =>
      c.id === 'CON-CLIN-03' ? { ...c, status: 'retired' } : c,
    );
    await ok('upsert_intent', {
      expected_intent_version: row.version,
      purpose: row.purpose,
      end_state: row.end_state,
      outcomes: row.outcomes,
      constraints,
      forbidden: row.forbidden,
      unlocked: row.unlocked,
    });

    const beforeD = await decisionCount();
    const beforeE = await decisionChangedCount();
    const res = await call('decision', openBody({ constraint_ids: ['CON-CLIN-03'] }));
    expect(res.status).toBe(422);
    expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
    expect((res.body as { error: string; message?: string }).message).toContain('CON-CLIN-03');
    expect(await decisionCount()).toBe(beforeD);
    expect(await decisionChangedCount()).toBe(beforeE);
  });

  it('rejects non-string entry', async () => {
    const beforeD = await decisionCount();
    const beforeE = await decisionChangedCount();
    const res = await call('decision', openBody({ constraint_ids: ['CON-CLIN-03', 7] }));
    expect(res.status).toBe(422);
    expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
    expect((res.body as { error: string; message?: string }).message).toMatch(/string/i);
    expect(await decisionCount()).toBe(beforeD);
    expect(await decisionChangedCount()).toBe(beforeE);
  });

  it('rejects non-array value', async () => {
    const beforeD = await decisionCount();
    const beforeE = await decisionChangedCount();
    const res = await call('decision', openBody({ constraint_ids: 'CON-CLIN-03' }));
    expect(res.status).toBe(422);
    expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
    expect((res.body as { error: string; message?: string }).message).toMatch(/array/i);
    expect(await decisionCount()).toBe(beforeD);
    expect(await decisionChangedCount()).toBe(beforeE);
  });

  it('dedupes duplicate ids', async () => {
    const res = await call(
      'decision',
      openBody({ constraint_ids: ['CON-CLIN-03', 'CON-CLIN-03'] }),
    );
    expect(res.status).toBe(200);
    const decision = (
      res.body as {
        decision: { id: string; constraint_ids: string[]; supersedes_id?: string | null };
      }
    ).decision;
    expect(decision.constraint_ids).toEqual(['CON-CLIN-03']);
  });

  it('rejects unknown supersedes_id with NOT_FOUND and leaves no decision/event', async () => {
    const beforeD = await decisionCount();
    const beforeE = await decisionChangedCount();
    const res = await call('decision', openBody({ supersedes_id: 'D-999' }));
    expect(res.status).toBe(404);
    expect((res.body as { error: string }).error).toBe('NOT_FOUND');
    expect((res.body as { error: string; message?: string }).message).toContain('D-999');
    expect(await decisionCount()).toBe(beforeD);
    expect(await decisionChangedCount()).toBe(beforeE);
  });

  it('accepts valid supersedes_id', async () => {
    const first = (await ok('decision', openBody({ question: 'First?' }))) as {
      decision: { id: string };
    };
    const secondRes = await call(
      'decision',
      openBody({ question: 'Second?', supersedes_id: first.decision.id }),
    );
    expect(secondRes.status).toBe(200);
    expect(
      (secondRes.body as { decision: { supersedes_id?: string | null } }).decision.supersedes_id,
    ).toBe(first.decision.id);
  });

  it('accepts omitted constraint_ids (derived) for owner', async () => {
    const res = await call('decision', openBody()); // no constraint_ids
    expect(res.status).toBe(200);
    const decision = (
      res.body as {
        decision: { id: string; constraint_ids: string[]; supersedes_id?: string | null };
      }
    ).decision;
    // derived from surface: should include active constraints for quest3-webxr-runtime
    expect(Array.isArray(decision.constraint_ids)).toBe(true);
    expect(decision.constraint_ids.length).toBeGreaterThan(0);
    expect(decision.constraint_ids).toContain('CON-CLIN-03');
  });

  it('accepts explicit empty array for owner', async () => {
    const res = await call('decision', openBody({ constraint_ids: [] }));
    expect(res.status).toBe(200);
    const decision = (
      res.body as {
        decision: { id: string; constraint_ids: string[]; supersedes_id?: string | null };
      }
    ).decision;
    expect(decision.constraint_ids).toEqual([]);
  });

  it('ignores worker-supplied constraint_ids and derives them', async () => {
    const res = await call('decision', openBody({ constraint_ids: ['C-TYPO', 7] }), worker);
    expect(res.status).toBe(200);
    const decision = (
      res.body as {
        decision: { id: string; constraint_ids: string[]; supersedes_id?: string | null };
      }
    ).decision;
    // worker ids ignored; derived from surface
    expect(decision.constraint_ids).not.toContain('C-TYPO');
    expect(decision.constraint_ids).toContain('CON-CLIN-03');
  });
});
