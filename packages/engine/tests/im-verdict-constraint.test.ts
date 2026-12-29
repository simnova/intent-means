import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const REPO_ID = 11;
const PR_NUMBER = 8;
const PR_SHA = 'a'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const MERGE_NULL_SHA = 'f'.repeat(40);
const AMBIG_SHA_1 = `${'c'.repeat(7)}${'1'.repeat(33)}`;
const AMBIG_SHA_2 = `${'c'.repeat(7)}${'2'.repeat(33)}`;
const VERIFIED_SHA = 'd'.repeat(40);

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

type EvidenceRow = {
  target_id: string;
  result: string;
  summary: string | null;
  head_sha: string | null;
  github_repo_id: number | null;
};

describe('/im verdict for constraints keeps notes and resolves merge-group heads', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let deliverySeq = 0;

  beforeEach(async () => {
    deliverySeq = 0;
    const db = await createDb({ usePglite: true });
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: REPO_ID,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    for (const sha of [PR_SHA, MERGE_SHA, MERGE_NULL_SHA, AMBIG_SHA_1, AMBIG_SHA_2, VERIFIED_SHA]) {
      github.trees.set(`${REPO_ID}:${sha}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
      github.objects.set(`${REPO_ID}:${sha}:packages/auth`, {
        oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
        typename: 'Tree',
      });
    }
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
          {
            id: 'C-PATHLESS',
            invariant: 'Pathless review remains recorded',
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
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('stores the reviewer note for pass, fail and tweak verdicts on the PR head', async () => {
    await deliverPr(PR_SHA);

    await deliverComment(`/im verdict C-1 pass sha:${PR_SHA.slice(0, 7)} 'pass note on PR head'`);
    await deliverComment(`/im verdict C-1 fail sha:${PR_SHA.slice(0, 7)} 'fail note on PR head'`);
    await deliverComment(`/im verdict C-1 tweak sha:${PR_SHA.slice(0, 7)} 'tweak note on PR head'`);

    const rows = await loadEvidence();
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.result)).toEqual(['pass', 'fail', 'partial']);
    expect(rows.map((row) => row.summary)).toEqual([
      'pass note on PR head',
      'fail note on PR head',
      'tweak note on PR head',
    ]);
    expect(rows.every((row) => row.head_sha === PR_SHA)).toBe(true);
    expect(rows.every((row) => row.github_repo_id === REPO_ID)).toBe(true);
    expect(github.comments).toHaveLength(0);
  });

  it('accepts pending and null-proof merge-group heads while the PR row exists', async () => {
    await deliverPr(PR_SHA);
    await deliverMergeGroup(MERGE_SHA);
    await runtime.db.query(
      `UPDATE merge_group_evaluations SET proof_status = 'pending' WHERE head_sha = $1`,
      [MERGE_SHA],
    );
    await deliverMergeGroup(MERGE_NULL_SHA);

    await deliverComment(
      `/im verdict C-1 pass sha:${MERGE_SHA.slice(0, 7)} 'pending merge group note'`,
    );
    await deliverComment(
      `/im verdict C-1 pass sha:${MERGE_NULL_SHA.slice(0, 7)} 'null proof merge group note'`,
    );

    const rows = await loadEvidence();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      target_id: 'C-1',
      result: 'pass',
      summary: 'pending merge group note',
      head_sha: MERGE_SHA,
    });
    expect(rows[1]).toMatchObject({
      target_id: 'C-1',
      result: 'pass',
      summary: 'null proof merge group note',
      head_sha: MERGE_NULL_SHA,
    });
    expect(github.comments).toHaveLength(0);
  });

  it('rejects a prefix matching more than one distinct candidate SHA', async () => {
    await deliverPr(PR_SHA);
    await deliverMergeGroup(AMBIG_SHA_1);
    await deliverMergeGroup(AMBIG_SHA_2);

    await deliverComment(`/im verdict C-1 pass sha:${'c'.repeat(7)} 'ambiguous prefix note'`);

    expect(github.comments.at(-1)?.body).toContain('SHA_MISMATCH');
    expect(await loadEvidence()).toHaveLength(0);
  });

  it('rejects an unknown SHA', async () => {
    await deliverPr(PR_SHA);

    await deliverComment(`/im verdict C-1 pass sha:${'e'.repeat(7)} 'unknown sha note'`);

    expect(github.comments.at(-1)?.body).toContain('SHA_MISMATCH');
    expect(await loadEvidence()).toHaveLength(0);
  });

  it('rejects a verified merge group', async () => {
    await deliverPr(PR_SHA);
    await deliverMergeGroup(VERIFIED_SHA);
    await runtime.db.query(
      `UPDATE merge_group_evaluations SET proof_status = 'verified' WHERE head_sha = $1`,
      [VERIFIED_SHA],
    );

    await deliverComment(
      `/im verdict C-1 pass sha:${VERIFIED_SHA.slice(0, 7)} 'verified merge group note'`,
    );

    expect(github.comments.at(-1)?.body).toContain('SHA_MISMATCH');
    expect(await loadEvidence()).toHaveLength(0);
  });

  it('keeps the note for a pathless constraint verdict without a SHA', async () => {
    await deliverPr(PR_SHA);

    await deliverComment(`/im verdict C-PATHLESS pass 'pathless note kept'`);

    const rows = await loadEvidence();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target_id: 'C-PATHLESS',
      result: 'pass',
      summary: 'pathless note kept',
      head_sha: null,
      github_repo_id: null,
    });
    expect(github.comments).toHaveLength(0);
  });

  async function deliverPr(sha: string) {
    github.pulls.set(`simnova/demo#${PR_NUMBER}`, {
      number: PR_NUMBER,
      head_sha: sha,
      head_branch: 'feat-auth',
      html_url: `https://github.com/simnova/demo/pull/${PR_NUMBER}`,
    });
    const payload = JSON.stringify({
      action: 'opened',
      number: PR_NUMBER,
      pull_request: {
        number: PR_NUMBER,
        state: 'open',
        merged: false,
        user: { id: 42 },
        head: { sha, ref: 'feat-auth', repo: { id: REPO_ID } },
        base: { ref: 'main' },
      },
      repository: { id: REPO_ID },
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

  async function deliverMergeGroup(sha: string) {
    const payload = JSON.stringify({
      action: 'checks_requested',
      merge_group: { head_sha: sha, base_ref: 'refs/heads/main' },
      repository: { id: REPO_ID },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-merge-${++deliverySeq}`, 'merge_group'),
    );
    expect(result.status).toBe(202);
  }

  async function deliverComment(body: string) {
    const payload = JSON.stringify({
      action: 'created',
      issue: { number: PR_NUMBER, pull_request: { url: 'https://example.test' } },
      comment: {
        body,
        html_url: `https://github.com/simnova/demo/pull/${PR_NUMBER}#issuecomment-1`,
        user: { id: 1, type: 'User' },
      },
      repository: { id: REPO_ID },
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

  async function loadEvidence(): Promise<EvidenceRow[]> {
    const rows = await runtime.db.query(
      `SELECT target_id, result, summary, head_sha, github_repo_id FROM evidence ORDER BY seq ASC`,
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
