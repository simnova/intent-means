import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [
    { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
    {
      id: 'clinical_review',
      accepted_kinds: ['clinical_signoff'],
      metrics_schema: ['rubric_score'],
    },
  ],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
    protected_deletions: ['packages/auth/index.ts'],
  },
  attention_budget: {
    max_open_real_surface: 5,
    max_pending_prs_per_surface: 10,
  },
};

type Snapshot = {
  status: unknown;
  version: number;
  verdict: unknown;
  budget: unknown;
  provisionalContenderId: unknown;
  evidenceCount: number;
  decisionChangedEvents: number;
  evalGenerationTotal: number;
};

describe('select_winner settlement is atomic', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;
  let projectId: string;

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
    github.trees.set(`11:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.trees.set(`11:${SHA2}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.objects.set(`11:${SHA}:packages/auth`, {
      oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
      typename: 'Tree',
    });
    github.objects.set(`11:${SHA2}:packages/auth`, {
      oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
      typename: 'Tree',
    });
    github.refs.set('simnova/demo:opt-1', SHA);
    github.refs.set('simnova/demo:opt-2', SHA2);
    github.refs.set(`simnova/demo:${SHA}`, SHA);
    github.refs.set(`simnova/demo:${SHA2}`, SHA2);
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
    workerToken = (worker.body as { token: string }).token;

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
        purpose: 'Ship auth',
        end_state: 'Users sign in',
        outcomes: [
          {
            id: 'O-1',
            observable: 'Users can sign in',
            proof: 'Login works',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            status: 'active',
          },
        ],
        constraints: [
          {
            id: 'C-1',
            invariant: 'Auth remains reviewed',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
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

    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = String(projects[0]?.id);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('leaves nothing behind for pass, fail or tweak with a stale expected_version', async () => {
    const decisionId = await openAwaitingDecision();
    await seedOpenPrs();
    const before = await snapshot(decisionId);
    expect(before.status).toBe('awaiting_real_surface');
    expect(before.version).toBe(2);
    expect(before.evidenceCount).toBe(0);

    for (const result of ['pass', 'fail', 'tweak'] as const) {
      const res = await handleHttpTool(
        runtime,
        'select_winner',
        {
          decision_id: decisionId,
          expected_version: before.version - 1,
          result,
          winner_id: `${decisionId}:opt-2`,
          ...(result === 'pass' ? { head_sha: SHA2 } : {}),
          rationale: 'stale closer',
          assumptions: [],
        },
        auth(ownerToken),
      );
      expect(res.status).toBe(409);
      expect((res.body as { error: string }).error).toBe('VERSION_CONFLICT');
      await expect(snapshot(decisionId)).resolves.toEqual(before);
    }
  });

  it('rolls back the Decision change when the evidence insert fails', async () => {
    const decisionId = await openAwaitingDecision();
    await seedOpenPrs();
    const before = await snapshot(decisionId);

    await runtime.db.exec(`
      CREATE OR REPLACE FUNCTION fail_select_winner_evidence() RETURNS trigger AS $fn$
      BEGIN
        RAISE EXCEPTION 'forced evidence insert failure';
      END;
      $fn$ LANGUAGE plpgsql
    `);
    await runtime.db.exec(`
      CREATE TRIGGER select_winner_evidence_fail
      BEFORE INSERT ON evidence
      FOR EACH ROW EXECUTE FUNCTION fail_select_winner_evidence()
    `);
    try {
      const res = await handleHttpTool(
        runtime,
        'select_winner',
        {
          decision_id: decisionId,
          expected_version: before.version,
          result: 'pass',
          winner_id: `${decisionId}:opt-2`,
          head_sha: SHA2,
          rationale: 'winner',
          assumptions: [],
        },
        auth(ownerToken),
      );
      expect(res.status).toBe(500);
      await expect(snapshot(decisionId)).resolves.toEqual(before);
    } finally {
      await runtime.db.exec(`DROP TRIGGER IF EXISTS select_winner_evidence_fail ON evidence`);
      await runtime.db.exec(`DROP FUNCTION IF EXISTS fail_select_winner_evidence()`);
    }

    const retried = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: before.version,
        result: 'pass',
        winner_id: `${decisionId}:opt-2`,
        head_sha: SHA2,
        rationale: 'winner',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(retried.status).toBe(200);
    const after = await snapshot(decisionId);
    expect(after.status).toBe('certified');
    expect(after.version).toBe(before.version + 1);
    expect(after.evidenceCount).toBe(1);
    expect(after.decisionChangedEvents).toBe(before.decisionChangedEvents + 1);
  });

  it('settles exactly once when two closers race with the same version', async () => {
    const decisionId = await openAwaitingDecision();
    await seedOpenPrs();
    const before = await snapshot(decisionId);

    const body = {
      decision_id: decisionId,
      expected_version: before.version,
      result: 'pass',
      winner_id: `${decisionId}:opt-2`,
      head_sha: SHA2,
      rationale: 'winner',
      assumptions: [],
    };
    const results = await Promise.all([
      handleHttpTool(runtime, 'select_winner', body, auth(ownerToken)),
      handleHttpTool(runtime, 'select_winner', body, auth(ownerToken)),
    ]);

    const statuses = results.map((res) => res.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const loser = results.find((res) => res.status === 409);
    if (!loser) {
      throw new Error('expected exactly one losing caller');
    }
    expect((loser.body as { error: string }).error).toBe('VERSION_CONFLICT');

    const after = await snapshot(decisionId);
    expect(after.status).toBe('certified');
    expect(after.version).toBe(before.version + 1);
    expect(after.evidenceCount).toBe(1);
    expect(after.decisionChangedEvents).toBe(before.decisionChangedEvents + 1);
    expect(after.evalGenerationTotal).toBe(before.evalGenerationTotal + 2);
  });

  it('still returns the decision and evidence_id for successful pass, fail and tweak', async () => {
    const outcomes = [
      { result: 'pass' as const, status: 'certified', evidenceResult: 'pass' },
      { result: 'fail' as const, status: 'retired', evidenceResult: 'fail' },
      { result: 'tweak' as const, status: 'open', evidenceResult: 'partial' },
    ];
    for (const outcome of outcomes) {
      const decisionId = await openAwaitingDecision();
      const res = await handleHttpTool(
        runtime,
        'select_winner',
        {
          decision_id: decisionId,
          expected_version: 2,
          result: outcome.result,
          winner_id: `${decisionId}:opt-2`,
          ...(outcome.result === 'pass' ? { head_sha: SHA2 } : {}),
          rationale: 'closer verdict',
          assumptions: [],
        },
        auth(ownerToken),
      );
      expect(res.status).toBe(200);
      const body = res.body as {
        decision: {
          status: string;
          version: number;
          verdict: { result: string } | null;
          budget: { max_rounds: number } | null;
        };
        evidence_id: string;
      };
      expect(body.decision.status).toBe(outcome.status);
      expect(body.decision.version).toBe(3);
      expect(typeof body.evidence_id).toBe('string');
      if (outcome.result === 'tweak') {
        expect(body.decision.verdict).toBeNull();
        expect(body.decision.budget?.max_rounds).toBe(4);
      }
      const evidence = await runtime.db.query(
        `SELECT id, result, summary FROM evidence WHERE project_id = $1 AND id = $2`,
        [projectId, body.evidence_id],
      );
      expect(evidence).toHaveLength(1);
      expect(evidence[0]?.result).toBe(outcome.evidenceResult);
      expect(evidence[0]?.summary).toBe('closer verdict');
    }
  });

  async function openAwaitingDecision(): Promise<string> {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Which login flow?',
        budget: { max_rounds: 2 },
        contenders: [
          { label: 'A', github_repo_id: 11, ref: 'opt-1' },
          { label: 'B', github_repo_id: 11, ref: 'opt-2' },
        ],
      },
      auth(workerToken),
    );
    expect(opened.status).toBe(200);
    const decision = (opened.body as { decision: { id: string } }).decision;
    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: 1 },
      auth(workerToken),
    );
    expect(finished.status).toBe(200);
    return decision.id;
  }

  async function seedOpenPrs(): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch,
         base_branch, pr_author_gh_id, last_sender_gh_id, pr_state, eval_generation
       ) VALUES (11, 99, $1, 11, $2, 'feat-auth', 'main', 42, 42, 'open', 7)`,
      [projectId, SHA],
    );
    await runtime.db.query(
      `INSERT INTO merge_group_evaluations (
         github_repo_id, head_sha, project_id, base_branch, eval_generation
       ) VALUES (11, $1, $2, 'main', 3)`,
      [SHA2, projectId],
    );
  }

  async function snapshot(decisionId: string): Promise<Snapshot> {
    const decisions = await runtime.db.query(
      `SELECT status, version, verdict, budget, provisional_contender_id
       FROM decisions WHERE project_id = $1 AND id = $2`,
      [projectId, decisionId],
    );
    const decision = decisions[0] as {
      status: unknown;
      version: unknown;
      verdict: unknown;
      budget: unknown;
      provisional_contender_id: unknown;
    };
    const evidence = await runtime.db.query(
      `SELECT COUNT(*) AS n FROM evidence
       WHERE project_id = $1 AND target_type = 'decision' AND target_id = $2`,
      [projectId, decisionId],
    );
    const events = await runtime.db.query(
      `SELECT COUNT(*) AS n FROM events
       WHERE project_id = $1 AND kind = 'decision_changed' AND ref_id = $2`,
      [projectId, decisionId],
    );
    const prGenerations = await runtime.db.query(
      `SELECT COALESCE(SUM(eval_generation), 0) AS total FROM pr_evaluations WHERE project_id = $1`,
      [projectId],
    );
    const mergeGenerations = await runtime.db.query(
      `SELECT COALESCE(SUM(eval_generation), 0) AS total
       FROM merge_group_evaluations WHERE project_id = $1`,
      [projectId],
    );
    return {
      status: decision.status,
      version: Number(decision.version),
      verdict: decision.verdict,
      budget: decision.budget,
      provisionalContenderId: decision.provisional_contender_id,
      evidenceCount: Number(evidence[0]?.n),
      decisionChangedEvents: Number(events[0]?.n),
      evalGenerationTotal: Number(prGenerations[0]?.total) + Number(mergeGenerations[0]?.total),
    };
  }
});

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}
