import { createHmac } from 'node:crypto';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const REPO_ID = 11;
const REPO = 'simnova/demo';
const OTHER_REPO_ID = 12;
const OTHER_REPO = 'simnova/other';
const FORK_REPO_ID = 999;
const OPT1_SHA = 'a'.repeat(40);
const OPT2_SHA = 'b'.repeat(40);
const UNRELATED_SHA = 'c'.repeat(40);
const FORK_SHA = 'd'.repeat(40);
const SCOPE_SHA = 'e'.repeat(40);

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

type DecisionRow = {
  id: string;
  status: string;
  verdict: { winner_id?: string; head_sha?: string } | null;
};

type EvidenceRow = {
  target_id: string;
  result: string;
  head_sha: string | null;
  summary: string | null;
  github_repo_id: number | null;
};

describe('/im verdict on a cage-match Decision records only the PR contender', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let projectId: string;
  let deliverySeq = 0;

  beforeEach(async () => {
    deliverySeq = 0;
    const db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: REPO_ID,
      full_name: REPO,
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.seedRepo({
      id: OTHER_REPO_ID,
      full_name: OTHER_REPO,
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    for (const sha of [OPT1_SHA, OPT2_SHA, UNRELATED_SHA, FORK_SHA, SCOPE_SHA]) {
      for (const repoId of [REPO_ID, OTHER_REPO_ID]) {
        github.trees.set(`${repoId}:${sha}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
        github.objects.set(`${repoId}:${sha}:packages/auth`, {
          oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
          typename: 'Tree',
        });
      }
    }
    github.refs.set(`${REPO}:opt-1`, OPT1_SHA);
    github.refs.set(`${REPO}:opt-2`, OPT2_SHA);
    github.refs.set(`${OTHER_REPO}:opt-1`, OPT1_SHA);
    github.refs.set(`${OTHER_REPO}:opt-2`, OPT2_SHA);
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
      { github_repo_id: REPO_ID, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: OTHER_REPO_ID, installation_id: 22, github_oauth_token: 'oauth-owner' },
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
            watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/auth/' }],
            status: 'active',
          },
        ],
        constraints: [
          {
            id: 'C-1',
            invariant: 'Auth remains reviewed',
            watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/auth/' }],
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
    projectId = projects[0]?.id as string;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('refuses an explicit winner naming another contender on the opt-1 PR', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 8, sha: OPT1_SHA, branch: 'opt-1' });

    await deliverComment(
      `/im verdict ${decisionId} pass sha:${OPT1_SHA} winner:${decisionId}:opt-2 'pass for the other one'`,
      8,
    );

    expect(github.comments.at(-1)?.body).toContain('VALIDATION_ERROR');
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'awaiting_real_surface',
      verdict: null,
    });
    expect(await loadDecisionEvidence()).toHaveLength(0);
  });

  it('certifies opt-2 at the opt-2 head when winner is omitted on the opt-2 PR', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 9, sha: OPT2_SHA, branch: 'opt-2' });

    await deliverComment(`/im verdict ${decisionId} pass sha:${OPT2_SHA} 'opt-2 reviewed'`, 9);

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'certified',
      verdict: { winner_id: `${decisionId}:opt-2`, head_sha: OPT2_SHA },
    });
    expect(await loadDecisionEvidence()).toEqual([
      {
        target_id: decisionId,
        result: 'pass',
        head_sha: OPT2_SHA,
        summary: 'opt-2 reviewed',
        github_repo_id: REPO_ID,
      },
    ]);
  });

  it('still certifies when winner names the contender carried by the PR', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 8, sha: OPT1_SHA, branch: 'opt-1' });

    await deliverComment(
      `/im verdict ${decisionId} pass sha:${OPT1_SHA} winner:${decisionId}:opt-1 'opt-1 reviewed'`,
      8,
    );

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'certified',
      verdict: { winner_id: `${decisionId}:opt-1`, head_sha: OPT1_SHA },
    });
    expect(await loadDecisionEvidence()).toEqual([
      {
        target_id: decisionId,
        result: 'pass',
        head_sha: OPT1_SHA,
        summary: 'opt-1 reviewed',
        github_repo_id: REPO_ID,
      },
    ]);
  });

  it('refuses a pass on an unrelated PR', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 10, sha: UNRELATED_SHA, branch: 'feat-auth' });

    await deliverComment(`/im verdict ${decisionId} pass sha:${UNRELATED_SHA} 'unrelated'`, 10);
    await deliverComment(
      `/im verdict ${decisionId} pass sha:${UNRELATED_SHA} winner:${decisionId}:opt-1 'unrelated explicit'`,
      10,
    );

    expect(github.comments.at(-1)?.body).toContain('VALIDATION_ERROR');
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'awaiting_real_surface',
      verdict: null,
    });
    expect(await loadDecisionEvidence()).toHaveLength(0);
  });

  it('refuses a fork PR reusing a contender branch name', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 11, sha: FORK_SHA, branch: 'opt-1', headRepoId: FORK_REPO_ID });

    await deliverComment(`/im verdict ${decisionId} pass sha:${FORK_SHA} 'fork reuse'`, 11);

    expect(github.comments.at(-1)?.body).toContain('VALIDATION_ERROR');
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'awaiting_real_surface',
      verdict: null,
    });
    expect(await loadDecisionEvidence()).toHaveLength(0);
  });

  it('still matches a fork PR when the contender ref is the head SHA', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', OPT2_SHA]);
    await deliverPr({ number: 11, sha: OPT2_SHA, branch: 'opt-1', headRepoId: FORK_REPO_ID });

    await deliverComment(`/im verdict ${decisionId} pass sha:${OPT2_SHA} 'fork sha match'`, 11);

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'certified',
      verdict: { winner_id: `${decisionId}:opt-2`, head_sha: OPT2_SHA },
    });
  });

  it('resolves the contender from an open branch scope bound to this Decision', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 12, sha: SCOPE_SHA, branch: 'feat-scoped' });
    await insertBranchScope({
      branch: 'feat-scoped',
      decisionId,
      contenderId: `${decisionId}:opt-2`,
    });

    await deliverComment(`/im verdict ${decisionId} pass sha:${SCOPE_SHA} 'scoped reviewed'`, 12);

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'certified',
      verdict: { winner_id: `${decisionId}:opt-2`, head_sha: SCOPE_SHA },
    });
  });

  it('ignores a branch scope bound to a different Decision', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    const otherId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 12, sha: SCOPE_SHA, branch: 'feat-scoped' });
    await insertBranchScope({
      branch: 'feat-scoped',
      decisionId: otherId,
      contenderId: `${otherId}:opt-2`,
    });

    await deliverComment(`/im verdict ${decisionId} pass sha:${SCOPE_SHA} 'wrong scope'`, 12);

    expect(github.comments.at(-1)?.body).toContain('VALIDATION_ERROR');
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'awaiting_real_surface',
      verdict: null,
    });
    expect(await loadDecisionEvidence()).toHaveLength(0);
  });

  it('leaves a single-contender ruling behaving as before', async () => {
    const decisionId = await openAwaitingDecision(['opt-1']);
    await deliverPr({ number: 10, sha: UNRELATED_SHA, branch: 'feat-auth' });

    await deliverComment(`/im verdict ${decisionId} pass sha:${UNRELATED_SHA} 'ruling'`, 10);

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'certified',
      verdict: { winner_id: `${decisionId}:opt-1`, head_sha: UNRELATED_SHA },
    });
  });

  it('keeps an explicit winner: on fail working as before', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 8, sha: OPT1_SHA, branch: 'opt-1' });

    await deliverComment(
      `/im verdict ${decisionId} fail sha:${OPT1_SHA} winner:${decisionId}:opt-2 'opt-2 failed'`,
      8,
    );

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'retired',
      verdict: { winner_id: `${decisionId}:opt-2`, result: 'fail' },
    });
    expect(await loadDecisionEvidence()).toEqual([
      {
        target_id: decisionId,
        result: 'fail',
        head_sha: OPT1_SHA,
        summary: 'opt-2 failed',
        github_repo_id: REPO_ID,
      },
    ]);
  });

  it('records opt-2 on a fail without winner: on the opt-2 PR across repos', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2'], [REPO_ID, OTHER_REPO_ID]);
    await deliverPr({
      number: 9,
      sha: OPT2_SHA,
      branch: 'opt-2',
      repoId: OTHER_REPO_ID,
      repoFullName: OTHER_REPO,
    });

    await deliverComment(`/im verdict ${decisionId} fail sha:${OPT2_SHA} 'opt-2 failed'`, 9, {
      repoId: OTHER_REPO_ID,
      repoFullName: OTHER_REPO,
    });

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'retired',
      verdict: { winner_id: `${decisionId}:opt-2`, result: 'fail' },
    });
    expect(await loadDecisionEvidence()).toEqual([
      {
        target_id: decisionId,
        result: 'fail',
        head_sha: OPT2_SHA,
        summary: 'opt-2 failed',
        github_repo_id: OTHER_REPO_ID,
      },
    ]);
  });

  it('records opt-2 repo and head on a tweak without winner: across repos', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2'], [REPO_ID, OTHER_REPO_ID]);
    await deliverPr({
      number: 9,
      sha: OPT2_SHA,
      branch: 'opt-2',
      repoId: OTHER_REPO_ID,
      repoFullName: OTHER_REPO,
    });

    await deliverComment(
      `/im verdict ${decisionId} tweak sha:${OPT2_SHA} 'opt-2 needs a tweak'`,
      9,
      { repoId: OTHER_REPO_ID, repoFullName: OTHER_REPO },
    );

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'open',
      verdict: null,
    });
    expect(await loadDecisionEvidence()).toEqual([
      {
        target_id: decisionId,
        result: 'partial',
        head_sha: OPT2_SHA,
        summary: 'opt-2 needs a tweak',
        github_repo_id: OTHER_REPO_ID,
      },
    ]);
  });

  it('keeps an explicit winner: on tweak working as before', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 8, sha: OPT1_SHA, branch: 'opt-1' });

    await deliverComment(
      `/im verdict ${decisionId} tweak sha:${OPT1_SHA} winner:${decisionId}:opt-2 'opt-2 tweaked'`,
      8,
    );

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'open',
      verdict: null,
    });
    expect(await loadDecisionEvidence()).toEqual([
      {
        target_id: decisionId,
        result: 'partial',
        head_sha: OPT1_SHA,
        summary: 'opt-2 tweaked',
        github_repo_id: REPO_ID,
      },
    ]);
  });

  it('refuses fail and tweak without winner: when no contender resolves from the PR', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 10, sha: UNRELATED_SHA, branch: 'feat-auth' });

    await deliverComment(`/im verdict ${decisionId} fail sha:${UNRELATED_SHA} 'unrelated'`, 10);
    expect(github.comments.at(-1)?.body).toContain('VALIDATION_ERROR');
    expect(github.comments.at(-1)?.body).toContain('winner:');

    await deliverComment(
      `/im verdict ${decisionId} tweak sha:${UNRELATED_SHA} 'unrelated tweak'`,
      10,
    );
    expect(github.comments.at(-1)?.body).toContain('VALIDATION_ERROR');
    expect(github.comments.at(-1)?.body).toContain('winner:');
    expect(github.comments.at(-1)?.body).toContain(`${decisionId}:opt-`);

    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'awaiting_real_surface',
      verdict: null,
    });
    expect(await loadDecisionEvidence()).toHaveLength(0);
  });

  it('keeps the tweak note in list_evidence and the console receipt', async () => {
    const decisionId = await openAwaitingDecision(['opt-1', 'opt-2']);
    await deliverPr({ number: 8, sha: OPT1_SHA, branch: 'opt-1' });

    await deliverComment(
      `/im verdict ${decisionId} tweak sha:${OPT1_SHA} 'make the button larger'`,
      8,
    );

    expect(github.comments).toHaveLength(0);
    expect(await loadDecision(decisionId)).toMatchObject({
      status: 'open',
      verdict: null,
    });
    const budgetRows = await runtime.db.query(
      `SELECT budget FROM decisions WHERE project_id = $1 AND id = $2`,
      [projectId, decisionId],
    );
    const budgetRaw = budgetRows[0]?.budget;
    const budget = typeof budgetRaw === 'string' ? JSON.parse(budgetRaw) : budgetRaw;
    expect(budget).toEqual({ max_rounds: 5 });

    const listed = await handleHttpTool(
      runtime,
      'list_evidence',
      { target_type: 'decision', target_id: decisionId },
      auth(ownerToken),
    );
    expect(listed.status).toBe(200);
    const listedBody = listed.body as {
      evidence: Array<{ target_id: string; result: string; summary: string | null }>;
      total: number;
    };
    expect(listedBody.total).toBe(1);
    expect(listedBody.evidence).toHaveLength(1);
    expect(listedBody.evidence[0]).toMatchObject({
      target_id: decisionId,
      result: 'partial',
      summary: 'make the button larger',
    });

    const consoleState = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(consoleState.status).toBe(200);
    const receipts = (
      consoleState.body as {
        receipts: Array<{
          target_type: string;
          target_id: string;
          result: string;
          summary: string | null;
        }>;
      }
    ).receipts;
    const receipt = receipts.find(
      (row) => row.target_type === 'decision' && row.target_id === decisionId,
    );
    expect(receipt).toBeDefined();
    expect(receipt?.result).toBe('partial');
    expect(receipt?.summary).toBe('make the button larger');
  });

  async function openAwaitingDecision(refs: string[], repoIds?: number[]): Promise<string> {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Which contender ships?',
        constraint_ids: ['C-1'],
        ...(refs.length >= 2 ? { budget: { max_rounds: 3 } } : {}),
        contenders: refs.map((ref, index) => ({
          label: `Build ${index + 1}`,
          github_repo_id: repoIds?.[index] ?? REPO_ID,
          ref,
        })),
      },
      auth(ownerToken),
    );
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const openedDecision = (opened.body as { decision: { id: string; version: number } }).decision;
    const finished = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'finish',
        decision_id: openedDecision.id,
        expected_version: openedDecision.version,
      },
      auth(ownerToken),
    );
    expect(finished.status, JSON.stringify(finished.body)).toBe(200);
    return openedDecision.id;
  }

  async function insertBranchScope(args: {
    branch: string;
    decisionId: string;
    contenderId: string;
  }): Promise<void> {
    const owners = await runtime.db.query(
      `SELECT id FROM principals WHERE project_id = $1 AND role = 'owner' LIMIT 1`,
      [projectId],
    );
    await runtime.db.query(
      `INSERT INTO branch_scopes
         (project_id, id, github_repo_id, branch, holder_id, outcome_id, decision_id, contender_id, paths)
       VALUES ($1, $2, $3, $4, $5, 'O-1', $6, $7, $8::jsonb)`,
      [
        projectId,
        'scp-verdict-scope',
        REPO_ID,
        args.branch,
        owners[0]?.id as string,
        args.decisionId,
        args.contenderId,
        JSON.stringify(['packages/auth/']),
      ],
    );
  }

  async function deliverPr(args: {
    number: number;
    sha: string;
    branch: string;
    headRepoId?: number;
    repoId?: number;
    repoFullName?: string;
  }): Promise<void> {
    const repoId = args.repoId ?? REPO_ID;
    const repoFullName = args.repoFullName ?? REPO;
    const headRepoId = args.headRepoId ?? repoId;
    github.pulls.set(`${repoFullName}#${args.number}`, {
      number: args.number,
      head_sha: args.sha,
      head_branch: args.branch,
      html_url: `https://github.com/${repoFullName}/pull/${args.number}`,
    });
    const payload = JSON.stringify({
      action: 'opened',
      number: args.number,
      pull_request: {
        number: args.number,
        state: 'open',
        merged: false,
        user: { id: 42 },
        head: { sha: args.sha, ref: args.branch, repo: { id: headRepoId } },
        base: { ref: 'main' },
      },
      repository: { id: repoId },
      installation: { id: 22 },
      sender: { id: 42 },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-pr-${++deliverySeq}`, 'pull_request'),
    );
    expect(result.status).toBe(202);
  }

  async function deliverComment(
    body: string,
    prNumber: number,
    options?: { repoId?: number; repoFullName?: string },
  ) {
    const repoFullName = options?.repoFullName ?? REPO;
    const payload = JSON.stringify({
      action: 'created',
      issue: { number: prNumber, pull_request: { url: 'https://example.test' } },
      comment: {
        body,
        html_url: `https://github.com/${repoFullName}/pull/${prNumber}#issuecomment-1`,
        user: { id: 1, type: 'User' },
      },
      repository: { id: options?.repoId ?? REPO_ID },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-cmt-${++deliverySeq}`, 'issue_comment'),
    );
    expect(result.status).toBe(202);
  }

  async function loadDecision(id: string): Promise<DecisionRow> {
    const rows = await runtime.db.query(`SELECT id, status, verdict FROM decisions WHERE id = $1`, [
      id,
    ]);
    const row = rows[0]!;
    return {
      id: row.id as string,
      status: row.status as string,
      verdict:
        row.verdict == null
          ? null
          : ((typeof row.verdict === 'string'
              ? JSON.parse(row.verdict)
              : row.verdict) as DecisionRow['verdict']),
    };
  }

  async function loadDecisionEvidence(): Promise<EvidenceRow[]> {
    const rows = await runtime.db.query(
      `SELECT target_id, result, head_sha, summary, github_repo_id FROM evidence WHERE target_type = 'decision' ORDER BY seq ASC`,
    );
    return rows as unknown as EvidenceRow[];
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
