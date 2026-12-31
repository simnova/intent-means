import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 1230462619;
const REPO = 'simnova/OpenClinXR';
const REF = 'feat/api-friction-fixes-v2';
const SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA2 = '3b6d103bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('decision reopen clears old verdict', () => {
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
    github.refs.set(`${REPO}:feat/other`, SHA2);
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

  async function err(
    name: string,
    body: Record<string, unknown>,
    headers: Headers = owner,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await call(name, body, headers);
    expect(res.status).toBeGreaterThanOrEqual(400);
    return { status: res.status, body: res.body as Record<string, unknown> };
  }

  async function projectId(): Promise<string> {
    const rows = await runtime.db.query(`SELECT id FROM projects LIMIT 1`);
    return rows[0]!.id as string;
  }

  async function openRuling(question: string, ref = REF): Promise<{ id: string; version: number }> {
    const body = await ok<{ decision: { id: string; version: number } }>(
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question,
        contenders: [{ label: 'Build 1', github_repo_id: REPO_ID, ref }],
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

  it('clears verdict on reopen and keeps certification evidence', async () => {
    const opened = await openRuling('Reopen clears verdict?');
    const certifiedVersion = await certify(opened.id, opened.version);

    const certified = await ok<{
      decision: { status: string; verdict: { result: string; head_sha: string } | null };
    }>('get_decision', { decision_id: opened.id }, worker);
    expect(certified.decision.status).toBe('certified');
    expect(certified.decision.verdict?.result).toBe('pass');
    expect(certified.decision.verdict?.head_sha).toBe(SHA);

    const flaggedVersion = await flagRevisit(opened.id, certifiedVersion);

    // Acceptance 3: while revisit_flagged (before reopen) the verdict is still returned.
    const flagged = await ok<{ decision: { status: string; verdict: { result: string } | null } }>(
      'get_decision',
      { decision_id: opened.id },
      worker,
    );
    expect(flagged.decision.status).toBe('revisit_flagged');
    expect(flagged.decision.verdict?.result).toBe('pass');

    const reopened = await ok<{
      decision: { status: string; verdict: unknown; version: number };
    }>(
      'decision',
      {
        action: 'reopen',
        decision_id: opened.id,
        expected_version: flaggedVersion,
      },
      worker,
    );

    // Acceptance 1: response shows verdict null and status open.
    expect(reopened.decision.status).toBe('open');
    expect(reopened.decision.verdict).toBeNull();

    // Acceptance 1: get_decision shows verdict null and status open.
    const fetched = await ok<{ decision: { status: string; verdict: unknown } }>(
      'get_decision',
      { decision_id: opened.id },
      worker,
    );
    expect(fetched.decision.status).toBe('open');
    expect(fetched.decision.verdict).toBeNull();

    // Acceptance 1: get_console_state shows verdict null and status open.
    const consoleState = await ok<{
      decisions: Array<{ id: string; status: string; verdict: unknown }>;
    }>('get_console_state', {}, owner);
    const inConsole = consoleState.decisions.find((d) => d.id === opened.id);
    expect(inConsole).toBeDefined();
    expect(inConsole?.status).toBe('open');
    expect(inConsole?.verdict).toBeNull();

    // Acceptance 1 (also mentioned): get_tasting_flight returns status open / awaiting_real_surface
    // with verdict null. After reopen it is open (not awaiting_real_surface), so it should not
    // appear as awaiting-real-surface tasting item; but the decision itself if surfaced should not
    // carry a stale pass verdict. We verify via get_tasting_flight payload contains no stale pass
    // verdict for this decision.
    const flight = await ok<Record<string, unknown>>('get_tasting_flight', {}, owner);
    const flightText = JSON.stringify(flight);
    // The reopened decision is status open, so it should not be in awaiting_real_surface queue.
    // Ensure no stale pass verdict for this decision id leaks.
    if (flightText.includes(opened.id)) {
      // If present for any reason, it must not show a pass verdict.
      expect(flightText).not.toContain('"result":"pass"');
    }

    // Acceptance 2: the real_surface_verdict evidence row from the certification still exists unchanged.
    const evidenceRows = await runtime.db.query(
      `SELECT kind, tier, result, summary, head_sha, target_id, target_type
       FROM evidence
       WHERE project_id = $1 AND target_type = 'decision' AND target_id = $2 AND tier = 'real_surface_verdict'
       ORDER BY seq ASC`,
      [await projectId(), opened.id],
    );
    expect(evidenceRows).toHaveLength(1);
    expect(evidenceRows[0]!.kind).toBe('trace');
    expect(evidenceRows[0]!.result).toBe('pass');
    expect(evidenceRows[0]!.summary).toBe('winner');
    expect(evidenceRows[0]!.head_sha).toBe(SHA);
  });

  it('reopen then retire leaves verdict null', async () => {
    const opened = await openRuling('Reopen then retire');
    const certifiedVersion = await certify(opened.id, opened.version);
    const flaggedVersion = await flagRevisit(opened.id, certifiedVersion);

    const reopened = await ok<{ decision: { version: number; status: string; verdict: unknown } }>(
      'decision',
      { action: 'reopen', decision_id: opened.id, expected_version: flaggedVersion },
      worker,
    );
    expect(reopened.decision.status).toBe('open');
    expect(reopened.decision.verdict).toBeNull();

    // Acceptance 4: reopen, then retire: the retired Decision has verdict null.
    const retired = await ok<{ decision: { status: string; verdict: unknown } }>('decision', {
      action: 'retire',
      decision_id: opened.id,
      expected_version: reopened.decision.version,
    });
    expect(retired.decision.status).toBe('retired');
    expect(retired.decision.verdict).toBeNull();

    const fetched = await ok<{ decision: { status: string; verdict: unknown } }>(
      'get_decision',
      { decision_id: opened.id },
      owner,
    );
    expect(fetched.decision.status).toBe('retired');
    expect(fetched.decision.verdict).toBeNull();
  });

  it('reopen then finish/select_winner pass stores a new verdict', async () => {
    const opened = await openRuling('Reopen then re-certify');
    const certifiedVersion = await certify(opened.id, opened.version);
    const flaggedVersion = await flagRevisit(opened.id, certifiedVersion);
    const reopened = await ok<{ decision: { version: number } }>(
      'decision',
      { action: 'reopen', decision_id: opened.id, expected_version: flaggedVersion },
      worker,
    );

    // Finish again
    const finished = await ok<{ decision: { version: number; status: string; verdict: unknown } }>(
      'decision',
      { action: 'finish', decision_id: opened.id, expected_version: reopened.decision.version },
      worker,
    );
    expect(finished.decision.status).toBe('awaiting_real_surface');
    expect(finished.decision.verdict).toBeNull();

    // Select winner pass with a (possibly same) head sha stores the new verdict.
    const passed = await ok<{
      decision: {
        status: string;
        verdict: { result: string; head_sha: string; rationale: string } | null;
        version: number;
      };
    }>(
      'select_winner',
      {
        decision_id: opened.id,
        expected_version: finished.decision.version,
        result: 'pass',
        winner_id: `${opened.id}:opt-1`,
        head_sha: SHA,
        kind: 'trace',
        review_surface: 'headset_worn',
        rationale: 'winner after reopen',
        assumptions: [],
      },
      owner,
    );
    expect(passed.decision.status).toBe('certified');
    expect(passed.decision.verdict?.result).toBe('pass');
    expect(passed.decision.verdict?.head_sha).toBe(SHA);
    expect(passed.decision.verdict?.rationale).toBe('winner after reopen');

    const fetched = await ok<{
      decision: { status: string; verdict: { result: string; rationale: string } | null };
    }>('get_decision', { decision_id: opened.id }, worker);
    expect(fetched.decision.status).toBe('certified');
    expect(fetched.decision.verdict?.result).toBe('pass');
    expect(fetched.decision.verdict?.rationale).toBe('winner after reopen');
  });

  it('rejected reopen leaves old verdict in place (VERSION_CONFLICT and WIP_CAP_EXCEEDED)', async () => {
    const opened = await openRuling('Rejected reopen keeps verdict');
    const certifiedVersion = await certify(opened.id, opened.version);
    const flaggedVersion = await flagRevisit(opened.id, certifiedVersion);

    // VERSION_CONFLICT
    const conflict = await err('decision', {
      action: 'reopen',
      decision_id: opened.id,
      expected_version: flaggedVersion - 1,
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { error: string }).error).toBe('VERSION_CONFLICT');

    const afterConflict = await ok<{
      decision: { status: string; verdict: { result: string } | null };
    }>('get_decision', { decision_id: opened.id }, owner);
    expect(afterConflict.decision.status).toBe('revisit_flagged');
    expect(afterConflict.decision.verdict?.result).toBe('pass');

    // WIP_CAP_EXCEEDED: fill cap with open decisions
    // Determine cap by reading profile
    const rows = await runtime.db.query(`SELECT profile FROM projects WHERE id = $1`, [
      await projectId(),
    ]);
    const profile = rows[0]!.profile as { attention_budget: { max_open_real_surface: number } };
    const cap = profile.attention_budget.max_open_real_surface;

    // Count current open/awaiting_real_surface
    const openRows = await runtime.db.query(
      `SELECT id FROM decisions WHERE project_id = $1 AND status IN ('open', 'awaiting_real_surface')`,
      [await projectId()],
    );
    const toCreate = cap - openRows.length;
    for (let i = 0; i < toCreate; i++) {
      await openRuling(`Filler ${i}`);
    }

    const wip = await err(
      'decision',
      { action: 'reopen', decision_id: opened.id, expected_version: flaggedVersion },
      worker,
    );
    expect(wip.status).toBe(409);
    expect((wip.body as { error: string }).error).toBe('WIP_CAP_EXCEEDED');

    const afterWip = await ok<{
      decision: { status: string; verdict: { result: string; head_sha: string } | null };
    }>('get_decision', { decision_id: opened.id }, owner);
    expect(afterWip.decision.status).toBe('revisit_flagged');
    expect(afterWip.decision.verdict?.result).toBe('pass');
    expect(afterWip.decision.verdict?.head_sha).toBe(SHA);
  });
});
