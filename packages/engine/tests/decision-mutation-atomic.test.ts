import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
  },
  attention_budget: {
    max_open_real_surface: 5,
    max_pending_prs_per_surface: 10,
  },
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

async function snapshot(runtime: Runtime, projectId: string, decisionId: string) {
  const rows = await runtime.db.query(
    `SELECT status, version, provisional_contender_id, contenders, verdict, budget
     FROM decisions WHERE project_id = $1 AND id = $2`,
    [projectId, decisionId],
  );
  const d = rows[0] as Record<string, unknown>;
  const events = await runtime.db.query(
    `SELECT kind, ref_id, payload FROM events WHERE project_id = $1 ORDER BY id`,
    [projectId],
  );
  const pr = await runtime.db.query(
    `SELECT coalesce(sum(eval_generation), 0) AS total, coalesce(sum(CASE WHEN needs_eval THEN 1 ELSE 0 END), 0) AS needs
     FROM pr_evaluations WHERE project_id = $1`,
    [projectId],
  );
  return {
    status: d.status,
    version: Number(d.version),
    provisionalContenderId: d.provisional_contender_id ?? null,
    contenders: d.contenders,
    verdict: d.verdict,
    budget: d.budget,
    events: events.map((r) => ({
      kind: String(r.kind),
      ref: r.ref_id ? String(r.ref_id) : null,
      payload: r.payload,
    })),
    prEvalGenerationTotal: Number(pr[0]?.total ?? 0),
    prNeedsEvalCount: Number(pr[0]?.needs ?? 0),
  };
}

async function installEventFailTrigger(runtime: Runtime) {
  await runtime.db.exec(`
    CREATE OR REPLACE FUNCTION fail_event_insert() RETURNS trigger AS $fn$
    BEGIN
      RAISE EXCEPTION 'forced event insert failure';
    END;
    $fn$ LANGUAGE plpgsql
  `);
  await runtime.db.exec(`
    CREATE TRIGGER event_insert_fail
    BEFORE INSERT ON events
    FOR EACH ROW EXECUTE FUNCTION fail_event_insert()
  `);
}

async function dropEventFailTrigger(runtime: Runtime) {
  await runtime.db.exec(`DROP TRIGGER IF EXISTS event_insert_fail ON events`);
  await runtime.db.exec(`DROP FUNCTION IF EXISTS fail_event_insert()`);
}

describe('decision status mutations are atomic with event + PR re-queue', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let projectId: string;
  let decisionId: string;
  let contenderId: string;

  beforeEach(async () => {
    const db = await openTestDb();
    const github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.refs.set('simnova/demo:opt-1', SHA);
    github.refs.set(`simnova/demo:${SHA}`, SHA);
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    ownerToken = (created.body as { token: string }).token;

    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'Ship',
        end_state: 'Done',
        outcomes: [
          {
            id: 'O-1',
            observable: 'Observable',
            proof: 'Proof',
            status: 'active',
          },
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);

    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = String(projects[0]?.id);

    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Which option?',
        contenders: [{ label: 'Option 1', github_repo_id: 11, ref: 'opt-1' }],
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    const body = opened.body as { decision: { id: string; contenders: Array<{ id: string }> } };
    decisionId = body.decision.id;
    contenderId = body.decision.contenders[0]!.id;

    // Seed an open PR evaluation so needs_eval/eval_generation are observable.
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         project_id, github_repo_id, pr_number, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation
       ) VALUES ($1, $2, $3, $2, $4, 'feature', 'main', 42, 42, 'open', false, 5)`,
      [projectId, 11, 7, SHA],
    );
  });

  afterEach(async () => {
    await runtime.db.close();
  });
  async function finishToAwaiting(expectedVersion: number): Promise<number> {
    const res = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decisionId, expected_version: expectedVersion },
      auth(ownerToken),
    );
    expect(res.status).toBe(200);
    return (res.body as { decision: { version: number } }).decision.version;
  }

  async function markProvisional(expectedVersion: number): Promise<number> {
    const res = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'mark_provisional',
        decision_id: decisionId,
        expected_version: expectedVersion,
        provisional_contender_id: contenderId,
      },
      auth(ownerToken),
    );
    expect(res.status).toBe(200);
    return (res.body as { decision: { version: number } }).decision.version;
  }

  async function certify(expectedVersion: number): Promise<number> {
    const res = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: expectedVersion,
        result: 'pass',
        winner_id: contenderId,
        head_sha: SHA,
        rationale: 'winner',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(res.status).toBe(200);
    return (res.body as { decision: { version: number } }).decision.version;
  }

  it('finish: event insert failure rolls back status/ref_verified and retry succeeds then stale version conflicts', async () => {
    const before = await snapshot(runtime, projectId, decisionId);
    expect(before.status).toBe('open');
    expect(before.version).toBe(1);

    const stale = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decisionId, expected_version: before.version + 999 },
      auth(ownerToken),
    );
    expect(stale.status).toBe(409);
    expect((stale.body as { error: string }).error).toBe('VERSION_CONFLICT');
    await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'decision',
        { action: 'finish', decision_id: decisionId, expected_version: before.version },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decisionId, expected_version: before.version },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, decisionId);
    expect(after.status).toBe('awaiting_real_surface');
    expect(after.version).toBe(before.version + 1);
    expect(after.events.length).toBe(before.events.length + 1);
    expect(after.events.at(-1)).toMatchObject({ kind: 'decision_changed', ref: decisionId });
    expect(after.prNeedsEvalCount).toBeGreaterThan(0);
    expect(after.prEvalGenerationTotal).toBeGreaterThan(before.prEvalGenerationTotal);
  });

  it('mark_provisional: event insert failure rolls back provisional selection and retry succeeds then stale version conflicts', async () => {
    const v2 = await finishToAwaiting(1);
    const before = await snapshot(runtime, projectId, decisionId);
    expect(before.status).toBe('awaiting_real_surface');
    expect(before.version).toBe(v2);
    expect(before.provisionalContenderId).toBeNull();

    const stale = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'mark_provisional',
        decision_id: decisionId,
        expected_version: before.version + 999,
        provisional_contender_id: contenderId,
      },
      auth(ownerToken),
    );
    expect(stale.status).toBe(409);
    expect((stale.body as { error: string }).error).toBe('VERSION_CONFLICT');
    await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'decision',
        {
          action: 'mark_provisional',
          decision_id: decisionId,
          expected_version: before.version,
          provisional_contender_id: contenderId,
        },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'mark_provisional',
        decision_id: decisionId,
        expected_version: before.version,
        provisional_contender_id: contenderId,
      },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, decisionId);
    expect(after.status).toBe('awaiting_real_surface');
    expect(after.provisionalContenderId).toBe(contenderId);
    expect(after.version).toBe(before.version + 1);
    expect(after.events.length).toBe(before.events.length + 1);
    expect(after.events.at(-1)).toMatchObject({ kind: 'decision_changed', ref: decisionId });
    expect(after.prNeedsEvalCount).toBeGreaterThan(0);
    expect(after.prEvalGenerationTotal).toBeGreaterThan(before.prEvalGenerationTotal);
  });

  it('flag_revisit: event insert failure rolls back status and retry succeeds then stale version conflicts', async () => {
    const v2 = await finishToAwaiting(1);
    const v3 = await certify(v2);
    const before = await snapshot(runtime, projectId, decisionId);
    expect(before.status).toBe('certified');
    expect(before.version).toBe(v3);

    const stale = await handleHttpTool(
      runtime,
      'decision',
      { action: 'flag_revisit', decision_id: decisionId, expected_version: before.version + 999 },
      auth(ownerToken),
    );
    expect(stale.status).toBe(409);
    expect((stale.body as { error: string }).error).toBe('VERSION_CONFLICT');
    await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'decision',
        { action: 'flag_revisit', decision_id: decisionId, expected_version: before.version },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'decision',
      { action: 'flag_revisit', decision_id: decisionId, expected_version: before.version },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, decisionId);
    expect(after.status).toBe('revisit_flagged');
    expect(after.version).toBe(before.version + 1);
    expect(after.events.length).toBe(before.events.length + 1);
    expect(after.events.at(-1)).toMatchObject({ kind: 'decision_changed', ref: decisionId });
    expect(after.prNeedsEvalCount).toBeGreaterThan(0);
    expect(after.prEvalGenerationTotal).toBeGreaterThan(before.prEvalGenerationTotal);
  });

  it('retire: event insert failure rolls back status/provisional clear and retry succeeds then stale version conflicts', async () => {
    const v2 = await finishToAwaiting(1);
    const v3 = await markProvisional(v2);
    const before = await snapshot(runtime, projectId, decisionId);
    expect(before.status).toBe('awaiting_real_surface');
    expect(before.version).toBe(v3);
    expect(before.provisionalContenderId).toBe(contenderId);

    const stale = await handleHttpTool(
      runtime,
      'decision',
      { action: 'retire', decision_id: decisionId, expected_version: before.version + 999 },
      auth(ownerToken),
    );
    expect(stale.status).toBe(409);
    expect((stale.body as { error: string }).error).toBe('VERSION_CONFLICT');
    await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'decision',
        { action: 'retire', decision_id: decisionId, expected_version: before.version },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, decisionId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'decision',
      { action: 'retire', decision_id: decisionId, expected_version: before.version },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, decisionId);
    expect(after.status).toBe('retired');
    expect(after.provisionalContenderId).toBeNull();
    expect(after.version).toBe(before.version + 1);
    expect(after.events.length).toBe(before.events.length + 1);
    expect(after.events.at(-1)).toMatchObject({ kind: 'decision_changed', ref: decisionId });
    expect(after.prNeedsEvalCount).toBeGreaterThan(0);
    expect(after.prEvalGenerationTotal).toBeGreaterThan(before.prEvalGenerationTotal);
  });
});
