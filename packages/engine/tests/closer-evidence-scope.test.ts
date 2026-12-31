import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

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
    max_open_real_surface: 10,
    max_pending_prs_per_surface: 10,
  },
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type Snapshot = {
  evidence: number;
  evidenceRecordedEvents: number;
  evalGeneration: number;
  needsEval: boolean;
};

describe('record_evidence closer_scope on decision and outcome verdicts', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;
  let closerToken: string;
  let closerPrincipalId: string;
  let projectId: string;
  // surface clinical_review, constraints [C-CLIN-1] — fully in closer scope
  let inScopeDecisionId: string;
  // surface owner_review, constraints [C-1] — surface and constraint out of scope
  let outOfScopeSurfaceDecisionId: string;
  // surface clinical_review (in scope), constraints [C-1] (out of scope)
  let outOfScopeConstraintDecisionId: string;
  // surface clinical_review (in scope), constraints [] — empty
  let emptyConstraintsDecisionId: string;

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
    expect(created.status).toBe(200);
    ownerToken = (created.body as { token: string }).token;
    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = projects[0]?.id as string;

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);
    workerToken = (worker.body as { token: string }).token;

    const closer = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-CLIN-1'], surfaces: ['clinical_review'] },
      },
      auth(ownerToken),
    );
    expect(closer.status).toBe(200);
    closerToken = (closer.body as { token: string }).token;
    closerPrincipalId = (closer.body as { principal_id: string }).principal_id;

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
            watch_paths: [],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'active',
          },
          {
            id: 'C-CLIN-1',
            invariant: 'Clinical sign-off',
            watch_paths: [],
            surface: 'clinical_review',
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

    // An open PR row so a forbidden verdict can be checked for not
    // re-queueing evaluation (eval_generation / needs_eval unchanged).
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status, touched_constraints, details, needs_eval
       ) VALUES ($1, 1, $2, $1, $3, 'feat-auth', 'main', 42, 42, 'open', 'ok', 'pending', $4::jsonb, $5::jsonb, false)`,
      [11, projectId, SHA, JSON.stringify([]), JSON.stringify({ changed_files: [] })],
    );

    inScopeDecisionId = await openDecision({
      token: workerToken,
      surface: 'clinical_review',
      question: 'In scope?',
    });
    outOfScopeSurfaceDecisionId = await openDecision({
      token: workerToken,
      surface: 'owner_review',
      question: 'Out of scope surface?',
    });
    outOfScopeConstraintDecisionId = await openDecision({
      token: ownerToken,
      surface: 'clinical_review',
      constraintIds: ['C-1'],
      question: 'Out of scope constraint?',
    });
    emptyConstraintsDecisionId = await openDecision({
      token: ownerToken,
      surface: 'clinical_review',
      constraintIds: [],
      question: 'Empty constraints?',
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function openDecision(args: {
    token: string;
    surface: string;
    question: string;
    constraintIds?: string[];
  }): Promise<string> {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: args.surface,
        question: args.question,
        ...(args.constraintIds ? { constraint_ids: args.constraintIds } : {}),
        contenders: [{ label: 'A', github_repo_id: 11, ref: 'opt-1' }],
      },
      auth(args.token),
    );
    expect(opened.status).toBe(200);
    return (opened.body as { decision: { id: string } }).decision.id;
  }

  async function record(
    token: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    return handleHttpTool(runtime, 'record_evidence', body, auth(token));
  }

  function decisionVerdict(decisionId: string, kind = 'clinical_signoff') {
    return {
      target_type: 'decision',
      target_id: decisionId,
      kind,
      uri: `https://example.test/decision/${decisionId}`,
      result: 'pass',
      tier: 'real_surface_verdict',
    };
  }

  async function snapshot(): Promise<Snapshot> {
    const evidence = await runtime.db.query(
      `SELECT count(*)::int AS n FROM evidence WHERE project_id = $1`,
      [projectId],
    );
    const events = await runtime.db.query(
      `SELECT count(*)::int AS n FROM events WHERE project_id = $1 AND kind = 'evidence_recorded'`,
      [projectId],
    );
    const pr = await runtime.db.query(
      `SELECT eval_generation, needs_eval FROM pr_evaluations WHERE project_id = $1 AND pr_number = 1`,
      [projectId],
    );
    return {
      evidence: Number(evidence[0]?.n),
      evidenceRecordedEvents: Number(events[0]?.n),
      evalGeneration: Number(pr[0]?.eval_generation),
      needsEval: pr[0]?.needs_eval === true,
    };
  }

  async function expectForbiddenScopeNoSideEffects(
    attempt: () => Promise<{ status: number; body: unknown }>,
  ): Promise<void> {
    const before = await snapshot();
    const res = await attempt();
    expect(res.status).toBe(403);
    expect((res.body as { error: string }).error).toBe('FORBIDDEN_SCOPE');
    expect(await snapshot()).toEqual(before);
  }

  it('rejects a closer decision verdict whose surface is outside closer_scope, with no side effects', async () => {
    await expectForbiddenScopeNoSideEffects(() =>
      record(closerToken, decisionVerdict(outOfScopeSurfaceDecisionId, 'owner_review')),
    );
  });

  it('rejects a closer decision verdict with a constraint outside closer_scope, with no side effects', async () => {
    await expectForbiddenScopeNoSideEffects(() =>
      record(closerToken, decisionVerdict(outOfScopeConstraintDecisionId)),
    );
  });

  it('rejects a closer decision verdict with empty constraint_ids, with no side effects', async () => {
    await expectForbiddenScopeNoSideEffects(() =>
      record(closerToken, decisionVerdict(emptyConstraintsDecisionId)),
    );
  });

  it('rejects any closer real_surface_verdict on an outcome, with no side effects', async () => {
    await expectForbiddenScopeNoSideEffects(() =>
      record(closerToken, {
        target_type: 'outcome',
        target_id: 'O-1',
        kind: 'owner_review',
        uri: 'https://example.test/outcome/1',
        result: 'pass',
        tier: 'real_surface_verdict',
      }),
    );
  });

  it('rejects a closer with null closer_scope, with no side effects', async () => {
    await runtime.db.query(`UPDATE principals SET closer_scope = NULL WHERE id = $1`, [
      closerPrincipalId,
    ]);
    await expectForbiddenScopeNoSideEffects(() =>
      record(closerToken, decisionVerdict(inScopeDecisionId)),
    );
    await expectForbiddenScopeNoSideEffects(() =>
      record(closerToken, {
        target_type: 'outcome',
        target_id: 'O-1',
        kind: 'owner_review',
        uri: 'https://example.test/outcome/null-scope',
        result: 'pass',
        tier: 'real_surface_verdict',
      }),
    );
  });

  it('reports the scope error first when the kind is also not accepted', async () => {
    await expectForbiddenScopeNoSideEffects(() =>
      record(closerToken, decisionVerdict(outOfScopeSurfaceDecisionId, 'clinical_signoff')),
    );
  });

  it('allows an in-scope closer decision verdict', async () => {
    const before = await snapshot();
    const res = await record(closerToken, decisionVerdict(inScopeDecisionId));
    expect(res.status).toBe(200);
    expect((res.body as { evidence_id: string }).evidence_id).toBeTruthy();
    const after = await snapshot();
    expect(after.evidence).toBe(before.evidence + 1);
    expect(after.evidenceRecordedEvents).toBe(before.evidenceRecordedEvents + 1);
  });

  it('leaves closer agent_harness evidence unchanged on outcome and out-of-scope decision', async () => {
    const outcome = await record(closerToken, {
      target_type: 'outcome',
      target_id: 'O-1',
      kind: 'unit',
      uri: 'https://example.test/outcome/agent',
      result: 'pass',
    });
    expect(outcome.status).toBe(200);

    const decision = await record(closerToken, {
      ...decisionVerdict(outOfScopeSurfaceDecisionId, 'owner_review'),
      tier: 'agent_harness',
    });
    expect(decision.status).toBe(200);
  });

  it('leaves constraint verdicts unchanged for closers', async () => {
    const inScope = await record(closerToken, {
      target_type: 'constraint',
      target_id: 'C-CLIN-1',
      kind: 'clinical_signoff',
      uri: 'https://example.test/clinic/1',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(inScope.status).toBe(200);

    const before = await snapshot();
    const outOfScope = await record(closerToken, {
      target_type: 'constraint',
      target_id: 'C-1',
      kind: 'owner_review',
      uri: 'https://example.test/owner/1',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(outOfScope.status).toBe(403);
    expect((outOfScope.body as { error: string }).error).toBe('FORBIDDEN_SCOPE');
    expect(await snapshot()).toEqual(before);
  });

  it('leaves the contender ban unchanged for closers', async () => {
    const res = await record(closerToken, {
      target_type: 'contender',
      target_id: `${inScopeDecisionId}:opt-1`,
      github_repo_id: 11,
      head_sha: SHA,
      kind: 'clinical_signoff',
      uri: 'https://example.test/contender/1',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(res.status).toBe(403);
    expect((res.body as { error: string }).error).toBe('FORBIDDEN_ROLE');
  });

  it('leaves owner and worker behaviour unchanged', async () => {
    const ownerOutcome = await record(ownerToken, {
      target_type: 'outcome',
      target_id: 'O-1',
      kind: 'owner_review',
      uri: 'https://example.test/outcome/owner',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(ownerOutcome.status).toBe(200);

    const ownerDecision = await record(
      ownerToken,
      decisionVerdict(outOfScopeSurfaceDecisionId, 'owner_review'),
    );
    expect(ownerDecision.status).toBe(200);

    const workerReal = await record(workerToken, {
      target_type: 'outcome',
      target_id: 'O-1',
      kind: 'owner_review',
      uri: 'https://example.test/outcome/worker-real',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(workerReal.status).toBe(403);
    expect((workerReal.body as { error: string }).error).toBe('FORBIDDEN_ROLE');

    const workerAgent = await record(workerToken, {
      target_type: 'outcome',
      target_id: 'O-1',
      kind: 'unit',
      uri: 'https://example.test/outcome/worker-agent',
      result: 'pass',
    });
    expect(workerAgent.status).toBe(200);
  });
});
