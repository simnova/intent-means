import { createHmac } from 'node:crypto';
import {
  createRuntime,
  handleHttpTool,
  handleMcp,
  handleWebhook,
  type Runtime,
  reconcileOnce,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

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

describe('M1 engine with PGLite', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let closerToken: string;

  beforeEach(async () => {
    const db = await openTestDb();
    github = new FakeGithubClient();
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
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('enforces blocking conclusions on main after set_enforcement_status', async () => {
    github.protection = { ok: true, reasons: [] };
    const enforced = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(enforced.status).toBe(200);

    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-auth', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    github.files.set('simnova/demo#1', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr(1, 'feat-auth', SHA, 42);
    const queued = await runtime.db.query(
      `SELECT scope_status, proof_status FROM pr_evaluations WHERE pr_number = 1`,
    );
    expect(queued[0]?.scope_status).toBeNull();
    expect(queued[0]?.proof_status).toBeNull();

    await reconcileOnce(runtime, 'eval-block');
    const row = await loadPr(1);
    expect(row.scope_status).toBe('ok');
    expect(row.proof_status).toBe('pending');
    expect(github.checkRuns.at(-1)?.conclusion).toBe('failure');
    expect(row.check_run_id).toBeTruthy();
  });

  it('runs the 5-state Decision lifecycle, WIP cap, and non-bypassable gating', async () => {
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
    const decision = (opened.body as { decision: { id: string; version: number } }).decision;
    expect(decision.version).toBe(1);

    const capsule = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11 },
      auth(workerToken),
    );
    expect(
      (capsule.body as { decisions: Array<{ id: string; version: number }> }).decisions[0]?.version,
    ).toBe(1);

    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: 1 },
      auth(workerToken),
    );
    expect(
      (finished.body as { decision: { status: string; version: number } }).decision.status,
    ).toBe('awaiting_real_surface');

    const provisional = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'mark_provisional',
        decision_id: decision.id,
        expected_version: 2,
        provisional_contender_id: `${decision.id}:opt-2`,
      },
      auth(workerToken),
    );
    expect(
      (provisional.body as { decision: { provisional_contender_id: string } }).decision
        .provisional_contender_id,
    ).toBe(`${decision.id}:opt-2`);

    const missingSha = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decision.id,
        expected_version: 3,
        result: 'pass',
        winner_id: `${decision.id}:opt-2`,
        rationale: 'winner',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(missingSha.status).toBe(422);

    const certified = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decision.id,
        expected_version: 3,
        result: 'pass',
        winner_id: `${decision.id}:opt-2`,
        head_sha: SHA2,
        rationale: 'winner',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(certified.status).toBe(200);
    const certifiedDecision = (
      certified.body as { decision: { status: string; verdict: { certified_tree_sha: string } } }
    ).decision;
    expect(certifiedDecision.status).toBe('certified');
    expect(certifiedDecision.verdict.certified_tree_sha).toHaveLength(64);

    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'opt-1', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    github.files.set('simnova/demo#4', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr(4, 'opt-1', SHA, 42);
    await reconcileOnce(runtime, 'loser');
    const loser = await loadPr(4);
    expect(loser.scope_status).toBe('fault');
    const frozen = await runtime.db.query(
      `SELECT frozen_at FROM principals WHERE github_user_id = 42`,
    );
    expect(frozen[0]?.frozen_at).toBeNull();

    const tasting = await handleHttpTool(runtime, 'get_tasting_flight', {}, auth(ownerToken));
    expect(tasting.status).toBe(200);

    const revisit = await handleHttpTool(
      runtime,
      'decision',
      { action: 'flag_revisit', decision_id: decision.id, expected_version: 4 },
      auth(ownerToken),
    );
    expect((revisit.body as { decision: { status: string } }).decision.status).toBe(
      'revisit_flagged',
    );
    const reopened = await handleHttpTool(
      runtime,
      'decision',
      { action: 'reopen', decision_id: decision.id, expected_version: 5 },
      auth(workerToken),
    );
    expect((reopened.body as { decision: { status: string } }).decision.status).toBe('open');

    for (let index = 0; index < 4; index += 1) {
      const extra = await handleHttpTool(
        runtime,
        'decision',
        {
          action: 'open',
          outcome_id: 'O-1',
          surface: 'owner_review',
          question: `WIP ${index}`,
          contenders: [{ label: 'solo', github_repo_id: 11, ref: 'opt-1' }],
        },
        auth(workerToken),
      );
      expect(extra.status).toBe(200);
    }
    const capped = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'WIP overflow',
        contenders: [{ label: 'solo', github_repo_id: 11, ref: 'opt-1' }],
      },
      auth(workerToken),
    );
    expect(capped.status).toBe(409);
    expect((capped.body as { error: string }).error).toBe('WIP_CAP_EXCEEDED');
  });

  it('enforces delegated_closer RBAC boundaries', async () => {
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      { expected_intent_version: 1, purpose: 'x', end_state: 'y', outcomes: [], constraints: [] },
      auth(closerToken),
    );
    expect(intent.status).toBe(403);

    const exception = await handleHttpTool(
      runtime,
      'grant_exception',
      {
        scope_type: 'paths',
        scope_value: { paths: ['packages/auth/'] },
        ttl_hours: 1,
        reason: 'nope',
      },
      auth(closerToken),
    );
    expect(exception.status).toBe(403);

    const promote = await handleHttpTool(
      runtime,
      'promote_pr',
      {
        github_repo_id: 11,
        pr_number: 1,
        sha: SHA,
        waive_proof: true,
        reason: 'nope',
      },
      auth(closerToken),
    );
    expect(promote.status).toBe(403);

    const verdict = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-CLIN-1',
        kind: 'clinical_signoff',
        uri: 'https://example.test/clinic/1',
        result: 'pass',
        tier: 'real_surface_verdict',
      },
      auth(closerToken),
    );
    expect(verdict.status).toBe(200);

    const outOfScope = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-1',
        github_repo_id: 11,
        head_sha: SHA,
        kind: 'owner_review',
        uri: 'https://example.test/owner/1',
        result: 'pass',
      },
      auth(closerToken),
    );
    expect(outOfScope.status).toBe(403);
    expect((outOfScope.body as { error: string }).error).toBe('FORBIDDEN_SCOPE');
  });

  it('freezes STOP_BUDGET, unfreezes with unfrozen_at, and re-evaluates principal PRs', async () => {
    github.protection = { ok: true, reasons: [] };
    await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-red', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    github.files.set('simnova/demo#3', [{ filename: 'packages/auth/index.ts', status: 'removed' }]);
    await deliverPr(3, 'feat-red', SHA, 42);
    await reconcileOnce(runtime, 'freeze');
    const worker = await runtime.db.query(
      `SELECT id, frozen_at FROM principals WHERE github_user_id = 42`,
    );
    expect(worker[0]?.frozen_at).toBeTruthy();
    const claimed = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-other', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    expect(claimed.status).toBe(409);
    expect((claimed.body as { error: string }).error).toBe('FROZEN');

    const unfrozen = await handleHttpTool(
      runtime,
      'unfreeze_principal',
      { principal_id: worker[0]?.id, reason: 'reset' },
      auth(ownerToken),
    );
    expect(unfrozen.status).toBe(200);
    const after = await runtime.db.query(
      `SELECT frozen_at, unfrozen_at FROM principals WHERE github_user_id = 42`,
    );
    expect(after[0]?.frozen_at).toBeNull();
    expect(after[0]?.unfrozen_at).toBeTruthy();
    const queued = await runtime.db.query(
      `SELECT needs_eval FROM pr_evaluations WHERE pr_number = 3`,
    );
    expect(queued[0]?.needs_eval).toBe(true);
  });

  it('freezes only the scope holder when two workers share a GitHub user', async () => {
    github.protection = { ok: true, reasons: [] };
    await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    const second = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    expect(second.status).toBe(200);
    const secondToken = (second.body as { token: string }).token;
    const claim = (branch: string, token: string) =>
      handleHttpTool(
        runtime,
        'claim_branch_scope',
        { github_repo_id: 11, branch, outcome_id: 'O-1', paths: ['packages/auth/'] },
        auth(token),
      );
    // Principals load in no fixed order, so each worker takes a turn as the holder.
    for (const [prNumber, holderToken, otherToken] of [
      [4, secondToken, workerToken],
      [5, workerToken, secondToken],
    ] as const) {
      const branch = `feat-wide-${prNumber}`;
      expect((await claim(branch, holderToken)).status).toBe(200);
      const [scope] = await runtime.db.query(
        `SELECT holder_id FROM branch_scopes WHERE branch = $1`,
        [branch],
      );
      github.files.set(
        `simnova/demo#${prNumber}`,
        ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({
          filename: `packages/auth/${name}.ts`,
          status: 'modified',
        })),
      );
      await deliverPr(prNumber, branch, SHA, 42);
      await reconcileOnce(runtime, `shared-user-${prNumber}`);

      expect(
        await runtime.db.query(`SELECT id FROM principals WHERE frozen_at IS NOT NULL`),
      ).toEqual([{ id: scope?.holder_id }]);
      const blocked = await claim(`feat-holder-${prNumber}`, holderToken);
      expect(blocked.status).toBe(409);
      expect((blocked.body as { error: string }).error).toBe('FROZEN');
      expect((await claim(`feat-other-${prNumber}`, otherToken)).status).toBe(200);

      const unfrozen = await handleHttpTool(
        runtime,
        'unfreeze_principal',
        { principal_id: scope?.holder_id, reason: 'reset' },
        auth(ownerToken),
      );
      expect(unfrozen.status).toBe(200);
    }
  });

  it('separates standing exceptions from PR-pinned overrides and handles /im commands', async () => {
    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-auth', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    github.files.set('simnova/demo#8', [
      { filename: 'packages/auth/a.ts', status: 'modified' },
      { filename: 'packages/auth/b.ts', status: 'modified' },
      { filename: 'packages/auth/c.ts', status: 'modified' },
      { filename: 'packages/auth/d.ts', status: 'modified' },
      { filename: 'packages/auth/e.ts', status: 'modified' },
      { filename: 'packages/auth/f.ts', status: 'modified' },
    ]);
    await deliverPr(8, 'feat-auth', SHA, 42);

    await deliverComment(8, 1, "/im except 2h paths:'' 'wide prototype'");
    const standing = await runtime.db.query(
      `SELECT scope_type, waive_proof FROM exceptions WHERE scope_type = 'paths'`,
    );
    expect(standing).toHaveLength(1);
    expect(standing[0]?.waive_proof).toBe(false);

    const standingWaive = await handleHttpTool(
      runtime,
      'grant_exception',
      {
        github_repo_id: 11,
        scope_type: 'paths',
        scope_value: { paths: [''] },
        ttl_hours: 1,
        reason: 'bad',
        waive_proof: true,
      },
      auth(ownerToken),
    );
    expect(standingWaive.status).toBe(422);

    await deliverComment(8, 1, `/im promote sha:${SHA} waive_proof 'owner override'`);
    const override = await runtime.db.query(
      `SELECT scope_type, waive_proof FROM exceptions WHERE scope_type = 'pr_override'`,
    );
    expect(override).toHaveLength(1);
    expect(override[0]?.waive_proof).toBe(true);

    await deliverComment(8, 42, "/im except 2h paths:'' 'worker nope'");
    expect(github.comments.at(-1)?.body.includes('/im')).toBe(false);

    const mcp = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'intentmeans_get_decision', arguments: { decision_id: 'missing' } },
      },
      auth(workerToken),
    );
    expect(mcp.status).toBe(200);
  });

  it('resolves documented short SHA prefixes for /im promote against the stored PR head', async () => {
    github.files.set('simnova/demo#9', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await deliverPr(9, 'feat-auth', SHA, 42);

    // A 7-char prefix of the current head creates one pr_override pinned to the full head.
    await deliverComment(9, 1, `/im promote sha:${SHA.slice(0, 7)} waive_proof 'prefix head'`);
    let override = await runtime.db.query(
      `SELECT scope_value FROM exceptions WHERE scope_type = 'pr_override'`,
    );
    expect(override).toHaveLength(1);
    let scopeValue =
      typeof override[0]?.scope_value === 'string'
        ? JSON.parse(override[0]!.scope_value)
        : override[0]?.scope_value;
    expect(scopeValue.head_sha).toBe(SHA);
    expect(scopeValue.pr_number).toBe(9);

    // A short SHA from an older head replies SHA_MISMATCH and creates no exception.
    await deliverPr(9, 'feat-auth', SHA2, 42);
    await deliverComment(9, 1, `/im promote sha:${SHA.slice(0, 7)} waive_proof 'older head sha'`);
    expect(github.comments.at(-1)?.body).toContain('SHA_MISMATCH');
    override = await runtime.db.query(
      `SELECT scope_value FROM exceptions WHERE scope_type = 'pr_override'`,
    );
    expect(override).toHaveLength(1);

    // A full SHA still works through the comment path.
    await deliverComment(9, 1, `/im promote sha:${SHA2} waive_proof 'full sha ok'`);
    override = await runtime.db.query(
      `SELECT scope_value FROM exceptions WHERE scope_type = 'pr_override'`,
    );
    expect(override).toHaveLength(2);
    scopeValue =
      typeof override[1]?.scope_value === 'string'
        ? JSON.parse(override[1]!.scope_value)
        : override[1]?.scope_value;
    expect(scopeValue.head_sha).toBe(SHA2);

    // A direct promote_pr call with a short SHA is still rejected (H3 hardening).
    const direct = await handleHttpTool(
      runtime,
      'promote_pr',
      {
        github_repo_id: 11,
        pr_number: 9,
        sha: SHA2.slice(0, 7),
        waive_proof: true,
        reason: 'short sha nope',
      },
      auth(ownerToken),
    );
    expect(direct.status).toBe(422);
    expect((direct.body as { error: string }).error).toBe('VALIDATION_ERROR');

    // A delegated_closer is still refused before any lookup.
    await deliverComment(9, 77, `/im promote sha:${SHA2.slice(0, 7)} waive_proof 'closer nope'`);
    expect(github.comments.at(-1)?.body).toContain('FORBIDDEN_ROLE');
    override = await runtime.db.query(
      `SELECT scope_value FROM exceptions WHERE scope_type = 'pr_override'`,
    );
    expect(override).toHaveLength(2);

    // A pull request the engine has never evaluated replies NOT_FOUND and creates no exception.
    await deliverComment(404, 1, `/im promote sha:${SHA2.slice(0, 7)} waive_proof 'unknown pr'`);
    expect(github.comments.at(-1)?.body).toContain('NOT_FOUND');
    override = await runtime.db.query(
      `SELECT scope_value FROM exceptions WHERE scope_type = 'pr_override'`,
    );
    expect(override).toHaveLength(2);
  });

  it('evaluates merge_group rows and records direct_push_fault for unassociated tips', async () => {
    github.commitFiles.set(`simnova/demo:${SHA}`, [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    const mergePayload = JSON.stringify({
      action: 'checks_requested',
      merge_group: { head_sha: SHA, base_ref: 'refs/heads/main' },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const merge = await handleWebhook(
      runtime,
      mergePayload,
      signedHeaders(mergePayload, 'd-merge', 'merge_group'),
    );
    expect(merge.status).toBe(202);
    await reconcileOnce(runtime, 'merge');
    const mergeRow = await runtime.db.query(
      `SELECT proof_status, check_run_id FROM merge_group_evaluations WHERE head_sha = $1`,
      [SHA],
    );
    expect(mergeRow[0]?.proof_status).toBe('pending');
    expect(mergeRow[0]?.check_run_id).toBeTruthy();

    const pushPayload = JSON.stringify({
      ref: 'refs/heads/main',
      after: SHA2,
      repository: { id: 11, default_branch: 'main' },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const pushed = await handleWebhook(
      runtime,
      pushPayload,
      signedHeaders(pushPayload, 'd-push', 'push'),
    );
    expect(pushed.status).toBe(202);
    const fault = await runtime.db.query(
      `SELECT kind FROM events WHERE kind = 'direct_push_fault' AND ref_id = $1`,
      [SHA2],
    );
    expect(fault).toHaveLength(1);

    github.mergedShas.add(SHA);
    const associated = JSON.stringify({
      ref: 'refs/heads/main',
      after: SHA,
      repository: { id: 11, default_branch: 'main' },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    await handleWebhook(runtime, associated, signedHeaders(associated, 'd-push-ok', 'push'));
    const ok = await runtime.db.query(
      `SELECT kind FROM events WHERE kind = 'direct_push_fault' AND ref_id = $1`,
      [SHA],
    );
    expect(ok).toHaveLength(0);
  });

  async function deliverPr(prNumber: number, branch: string, sha: string, actor: number) {
    github.pulls.set(`simnova/demo#${prNumber}`, {
      number: prNumber,
      head_sha: sha,
      head_branch: branch,
      html_url: `https://github.com/simnova/demo/pull/${prNumber}`,
    });
    const payload = JSON.stringify({
      action: 'opened',
      number: prNumber,
      pull_request: {
        number: prNumber,
        state: 'open',
        merged: false,
        user: { id: actor },
        head: { sha, ref: branch, repo: { id: 11 } },
        base: { ref: 'main' },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: actor },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-pr-${prNumber}-${sha}`, 'pull_request'),
    );
    expect(result.status).toBe(202);
  }

  async function deliverComment(prNumber: number, actor: number, body: string) {
    const payload = JSON.stringify({
      action: 'created',
      issue: { number: prNumber, pull_request: { url: 'https://example.test' } },
      comment: {
        body,
        html_url: `https://github.com/simnova/demo/pull/${prNumber}#issuecomment-1`,
        user: { id: actor, type: 'User' },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: actor },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-cmt-${prNumber}-${actor}-${body.length}`, 'issue_comment'),
    );
    expect(result.status).toBe(202);
  }

  async function loadPr(prNumber: number) {
    const rows = await runtime.db.query(`SELECT * FROM pr_evaluations WHERE pr_number = $1`, [
      prNumber,
    ]);
    return rows[0] as {
      scope_status: string;
      proof_status: string;
      check_run_id: number | null;
    };
  }
});

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

function signedHeaders(payload: string, delivery: string, event: string): Headers {
  return new Headers({
    'x-hub-signature-256': signGithubPayload('webhook-secret', payload),
    'x-github-delivery': delivery,
    'x-github-event': event,
  });
}
