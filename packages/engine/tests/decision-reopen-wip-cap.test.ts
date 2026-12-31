import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 1230462619;
const REPO = 'simnova/OpenClinXR';
const REF = 'feat/api-friction-fixes-v2';
const SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('decision reopen respects open-decision WIP cap', () => {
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
    github.refs.set(`${REPO}:${REF}`, SHA);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function call(name: string, body: Record<string, unknown>, headers: Headers = owner) {
    return handleHttpTool(runtime, name, body, headers);
  }

  async function ok<T = Record<string, unknown>>(
    name: string,
    body: Record<string, unknown>,
    headers: Headers = owner,
  ): Promise<T> {
    const res = await call(name, body, headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as T;
  }

  async function projectId(): Promise<string> {
    const rows = await runtime.db.query(`SELECT id FROM projects LIMIT 1`);
    return rows[0]!.id as string;
  }

  async function cap(): Promise<number> {
    const rows = await runtime.db.query(`SELECT profile FROM projects LIMIT 1`);
    const profile = rows[0]!.profile as { attention_budget: { max_open_real_surface: number } };
    return profile.attention_budget.max_open_real_surface;
  }

  async function openCount(): Promise<number> {
    const rows = await runtime.db.query(
      `SELECT id FROM decisions WHERE project_id = $1 AND status IN ('open', 'awaiting_real_surface')`,
      [await projectId()],
    );
    return rows.length;
  }

  async function decisionChangedCount(): Promise<number> {
    const rows = await runtime.db.query(
      `SELECT id FROM events WHERE kind = 'decision_changed' AND project_id = $1`,
      [await projectId()],
    );
    return rows.length;
  }

  async function openRuling(question: string): Promise<{ id: string; version: number }> {
    const body = await ok<{ decision: { id: string; version: number } }>(
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question,
        contenders: [{ label: 'Build 1', github_repo_id: REPO_ID, ref: REF }],
      },
      worker,
    );
    return body.decision;
  }

  async function certify(decisionId: string, version: number): Promise<number> {
    const finished = await ok<{ decision: { version: number } }>('decision', {
      action: 'finish',
      decision_id: decisionId,
      expected_version: version,
    });
    const selected = await ok<{ decision: { version: number } }>(
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: finished.decision.version,
        result: 'pass',
        winner_id: `${decisionId}:opt-1`,
        head_sha: SHA,
        kind: 'trace',
        review_surface: 'headset_worn',
        rationale: 'winner',
        assumptions: [],
      },
      owner,
    );
    return selected.decision.version;
  }

  async function flagRevisit(decisionId: string, version: number): Promise<number> {
    const res = await ok<{ decision: { version: number; status: string } }>('decision', {
      action: 'flag_revisit',
      decision_id: decisionId,
      expected_version: version,
    });
    expect(res.decision.status).toBe('revisit_flagged');
    return res.decision.version;
  }

  it('rejects reopen at cap, leaves decision unchanged, and emits no event', async () => {
    const maxOpen = await cap();
    const d = await openRuling('reopen-me');
    const certifiedVersion = await certify(d.id, d.version);
    const flaggedVersion = await flagRevisit(d.id, certifiedVersion);

    // Fill the cap with open decisions (accounting for seeded open decisions).
    const free = maxOpen - (await openCount());
    for (let i = 0; i < free; i += 1) {
      await openRuling(`filler-${i}`);
    }

    const beforeEvents = await decisionChangedCount();
    const res = await call(
      'decision',
      { action: 'reopen', decision_id: d.id, expected_version: flaggedVersion },
      worker,
    );

    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error).toBe('WIP_CAP_EXCEEDED');

    const row = (
      await runtime.db.query(
        `SELECT status, version FROM decisions WHERE project_id = $1 AND id = $2`,
        [await projectId(), d.id],
      )
    )[0] as { status: string; version: number };
    expect(row.status).toBe('revisit_flagged');
    expect(row.version).toBe(flaggedVersion);
    expect(await decisionChangedCount()).toBe(beforeEvents);
  });

  it('reopens below cap and succeeds again after another decision is retired', async () => {
    const maxOpen = await cap();
    const d = await openRuling('reopen-me');
    const certifiedVersion = await certify(d.id, d.version);
    const flaggedVersion = await flagRevisit(d.id, certifiedVersion);

    // Below cap: reopen should succeed.
    const reopened = await call(
      'decision',
      { action: 'reopen', decision_id: d.id, expected_version: flaggedVersion },
      worker,
    );
    expect(reopened.status).toBe(200);
    const reopenedBody = reopened.body as { decision: { status: string; version: number } };
    expect(reopenedBody.decision.status).toBe('open');
    const reopenedVersion = reopenedBody.decision.version;

    // Flag again so we can test reopen-after-retire.
    const certifiedAgain = await certify(d.id, reopenedVersion);
    const flaggedAgain = await flagRevisit(d.id, certifiedAgain);

    // Fill cap and keep a handle to one filler to retire.
    const fillers: Array<{ id: string; version: number }> = [];
    const free = maxOpen - (await openCount());
    for (let i = 0; i < free; i += 1) {
      fillers.push(await openRuling(`filler-${i}`));
    }

    const capped = await call(
      'decision',
      { action: 'reopen', decision_id: d.id, expected_version: flaggedAgain },
      worker,
    );
    expect(capped.status).toBe(409);
    expect((capped.body as { error: string }).error).toBe('WIP_CAP_EXCEEDED');

    // Retire one filler (owner action) to free capacity.
    const toRetire = fillers[0]!;
    await ok('decision', {
      action: 'retire',
      decision_id: toRetire.id,
      expected_version: toRetire.version,
    });

    const afterRetire = await call(
      'decision',
      { action: 'reopen', decision_id: d.id, expected_version: flaggedAgain },
      worker,
    );
    expect(afterRetire.status).toBe(200);
    expect((afterRetire.body as { decision: { status: string } }).decision.status).toBe('open');
  });
});
