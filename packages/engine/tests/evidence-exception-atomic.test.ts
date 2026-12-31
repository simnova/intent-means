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

async function snapshot(runtime: Runtime, projectId: string, principalId: string) {
  const evidence = await runtime.db.query(
    `SELECT id FROM evidence WHERE project_id = $1 ORDER BY id`,
    [projectId],
  );
  const exceptions = await runtime.db.query(
    `SELECT id, revoked_at FROM exceptions WHERE project_id = $1 ORDER BY id`,
    [projectId],
  );
  const events = await runtime.db.query(
    `SELECT kind, ref_id FROM events WHERE project_id = $1 ORDER BY id`,
    [projectId],
  );
  const prGen = await runtime.db.query(
    `SELECT coalesce(sum(eval_generation), 0) AS total, coalesce(sum(CASE WHEN needs_eval THEN 1 ELSE 0 END), 0) AS needs
     FROM pr_evaluations WHERE project_id = $1`,
    [projectId],
  );
  const principal = await runtime.db.query(
    `SELECT frozen_at, freeze_reason, unfrozen_at FROM principals WHERE project_id = $1 AND id = $2`,
    [projectId, principalId],
  );
  return {
    evidenceIds: evidence.map((r) => String(r.id)),
    exceptionIds: exceptions.map((r) => String(r.id)),
    events: events.map((r) => ({ kind: String(r.kind), ref: r.ref_id ? String(r.ref_id) : null })),
    prEvalGenerationTotal: Number(prGen[0]?.total ?? 0),
    prNeedsEvalCount: Number(prGen[0]?.needs ?? 0),
    frozenAt: principal[0]?.frozen_at ?? null,
    freezeReason: principal[0]?.freeze_reason ?? null,
    unfrozenAt: principal[0]?.unfrozen_at ?? null,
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

describe('evidence/exception writers are atomic with event + PR re-queue', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let projectId: string;
  let workerPrincipalId: string;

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

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);

    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = String(projects[0]?.id);
    const wrows = await runtime.db.query(
      `SELECT id FROM principals WHERE project_id = $1 AND role = 'worker' AND github_user_id = 42`,
      [projectId],
    );
    workerPrincipalId = String(wrows[0]?.id);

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
        constraints: [
          {
            id: 'C-1',
            invariant: 'Reviewed',
            watch_paths: [],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'active',
          },
        ],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);

    // Seed an open PR evaluation so eval_generation/needs_eval are observable.
    // pr_author_gh_id matches the worker so enqueuePrincipalPrs touches it too.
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
  it('recordEvidence: event insert failure leaves no evidence row/event and keeps eval_generation', async () => {
    const before = await snapshot(runtime, projectId, workerPrincipalId);

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'record_evidence',
        {
          target_type: 'constraint',
          target_id: 'C-1',
          kind: 'owner_review',
          uri: 'https://example.com/review/1',
          result: 'pass',
          tier: 'real_surface_verdict',
          review_surface: 'web_reviewed',
          summary: 'Looks good',
        },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, workerPrincipalId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-1',
        kind: 'owner_review',
        uri: 'https://example.com/review/1',
        result: 'pass',
        tier: 'real_surface_verdict',
        review_surface: 'web_reviewed',
        summary: 'Looks good',
      },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, workerPrincipalId);
    expect(after.evidenceIds).toHaveLength(before.evidenceIds.length + 1);
    expect(after.events.filter((e) => e.kind === 'evidence_recorded')).toHaveLength(
      before.events.filter((e) => e.kind === 'evidence_recorded').length + 1,
    );
    // real_surface_verdict non-info re-queues PRs
    expect(after.prEvalGenerationTotal).toBe(before.prEvalGenerationTotal + 1);
    expect(after.prNeedsEvalCount).toBe(1);
  });

  it('grantException: event insert failure leaves no exception row/event and keeps eval_generation', async () => {
    const before = await snapshot(runtime, projectId, workerPrincipalId);

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'grant_exception',
        {
          scope_type: 'paths',
          scope_value: { paths: ['packages/'] },
          reason: 'temporary',
          ttl_hours: 1,
        },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, workerPrincipalId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'grant_exception',
      {
        scope_type: 'paths',
        scope_value: { paths: ['packages/'] },
        reason: 'temporary',
        ttl_hours: 1,
      },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, workerPrincipalId);
    expect(after.exceptionIds).toHaveLength(before.exceptionIds.length + 1);
    expect(after.events.filter((e) => e.kind === 'exception_changed')).toHaveLength(
      before.events.filter((e) => e.kind === 'exception_changed').length + 1,
    );
    expect(after.prEvalGenerationTotal).toBe(before.prEvalGenerationTotal + 1);
  });

  it('unfreezePrincipal: event insert failure leaves principal frozen and keeps eval_generation', async () => {
    // Freeze the worker principal first.
    await runtime.db.query(
      `UPDATE principals SET frozen_at = now(), freeze_reason = 'test' WHERE project_id = $1 AND id = $2`,
      [projectId, workerPrincipalId],
    );
    const before = await snapshot(runtime, projectId, workerPrincipalId);
    expect(before.frozenAt).not.toBeNull();

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'unfreeze_principal',
        { principal_id: workerPrincipalId, reason: 'ok now' },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, workerPrincipalId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'unfreeze_principal',
      { principal_id: workerPrincipalId, reason: 'ok now' },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, workerPrincipalId);
    expect(after.frozenAt).toBeNull();
    expect(after.unfrozenAt).not.toBeNull();
    expect(after.events.filter((e) => e.kind === 'principal_unfrozen')).toHaveLength(
      before.events.filter((e) => e.kind === 'principal_unfrozen').length + 1,
    );
    // worker has github_user_id so PRs for that principal are re-queued
    expect(after.prEvalGenerationTotal).toBe(before.prEvalGenerationTotal + 1);
  });

  it('promotePr: event insert failure leaves no exception row/event and keeps eval_generation', async () => {
    const before = await snapshot(runtime, projectId, workerPrincipalId);

    await installEventFailTrigger(runtime);
    try {
      const res = await handleHttpTool(
        runtime,
        'promote_pr',
        {
          github_repo_id: 11,
          pr_number: 7,
          sha: SHA,
          reason: 'emergency',
        },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(runtime, projectId, workerPrincipalId)).resolves.toEqual(before);
    } finally {
      await dropEventFailTrigger(runtime);
    }

    const retried = await handleHttpTool(
      runtime,
      'promote_pr',
      {
        github_repo_id: 11,
        pr_number: 7,
        sha: SHA,
        reason: 'emergency',
      },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(runtime, projectId, workerPrincipalId);
    expect(after.exceptionIds).toHaveLength(before.exceptionIds.length + 1);
    expect(after.events.filter((e) => e.kind === 'exception_changed')).toHaveLength(
      before.events.filter((e) => e.kind === 'exception_changed').length + 1,
    );
    expect(after.prEvalGenerationTotal).toBe(before.prEvalGenerationTotal + 1);
  });
});
