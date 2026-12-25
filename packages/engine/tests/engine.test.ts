import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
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

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
    protected_deletions: ['packages/auth/index.ts'],
  },
};

describe('M0 engine with PGLite', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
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
    github.trees.set(
      '11:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'treeoidtreeoidtreeoidtreeoidtreeoidtreeo',
    );
    github.objects.set('11:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:packages/auth', {
      oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
      typename: 'Tree',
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
    expect(created.status).toBe(200);
    const body = created.body as { project_id: string; token: string };
    ownerToken = body.token;

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    workerToken = (worker.body as { token: string }).token;

    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    expect(registered.status).toBe(200);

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
        forbidden: ['no secrets in git'],
        unlocked: ['spike login'],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('returns a capsule and supports ETag not-modified', async () => {
    const capsule = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11, paths: ['packages/auth/login.ts'] },
      auth(workerToken),
    );
    expect(capsule.status).toBe(200);
    const body = capsule.body as { purpose: string; etag: string; outcomes: Array<{ id: string }> };
    expect(body.purpose).toBe('Ship auth');
    expect(body.outcomes[0]?.id).toBe('O-1');
    const again = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11, paths: ['packages/auth/login.ts'], if_none_match: body.etag },
      auth(workerToken),
    );
    expect(again.body).toEqual({ not_modified: true, etag: body.etag });
  });

  it('claims a branch scope and records evidence with path_tree_sha', async () => {
    const claimed = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'feat-auth',
        outcome_id: 'O-1',
        paths: ['packages/auth/'],
      },
      auth(workerToken),
    );
    expect(claimed.status).toBe(200);

    const evidence = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-1',
        github_repo_id: 11,
        head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        kind: 'unit',
        uri: 'https://example.test/run/1',
        result: 'pass',
      },
      auth(workerToken),
    );
    expect(evidence.status).toBe(200);
    expect((evidence.body as { watch_tree_sha: string }).watch_tree_sha).toHaveLength(64);

    github.objects.set('11:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:packages/auth', null);
    const missing = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-1',
        github_repo_id: 11,
        head_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        kind: 'unit',
        uri: 'https://example.test/run/2',
        result: 'pass',
      },
      auth(workerToken),
    );
    expect(missing.status).toBe(422);
    expect((missing.body as { error: string }).error).toBe('ALL_WATCH_PATHS_MISSING');
  });

  it('rejects invalid webhook signatures and records unregistered deliveries', async () => {
    const payload = JSON.stringify({ repository: { id: 999 }, installation: { id: 1 } });
    await expect(
      handleWebhook(
        runtime,
        payload,
        new Headers({
          'x-hub-signature-256': 'sha256=deadbeef',
          'x-github-delivery': 'd1',
          'x-github-event': 'ping',
        }),
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const headers = signedHeaders(payload, 'd-unreg', 'ping');
    const accepted = await handleWebhook(runtime, payload, headers);
    expect(accepted.status).toBe(202);
    const rows = await runtime.db.query(
      `SELECT * FROM unregistered_deliveries WHERE delivery_id = 'd-unreg'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('enqueues PRs, leases them, and posts notify-only Green/Amber/Red verdicts', async () => {
    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-auth', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );

    github.files.set('simnova/demo#1', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPr(1, 'feat-auth', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 42);

    await runtime.db.query(
      `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL WHERE pr_number = 1`,
    );

    await reconcileOnce(runtime, 'eval-green');
    let row = await loadPr(1);
    expect(row.scope_status).toBe('ok');
    expect(row.proof_status).toBe('pending');
    expect(github.checkRuns.at(-1)?.conclusion).toBe('success');

    github.files.set('simnova/demo#2', [
      { filename: 'packages/auth/a.ts', status: 'modified' },
      { filename: 'packages/auth/b.ts', status: 'modified' },
      { filename: 'packages/auth/c.ts', status: 'modified' },
    ]);
    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-amber', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    await deliverPr(2, 'feat-amber', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 42);
    await reconcileOnce(runtime, 'eval-amber');
    row = await loadPr(2);
    expect(row.scope_status).toBe('spill');
    expect(github.checkRuns.at(-1)?.conclusion).toBe('success');

    github.files.set('simnova/demo#3', [{ filename: 'packages/auth/index.ts', status: 'removed' }]);
    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat-red', outcome_id: 'O-1', paths: ['packages/auth/'] },
      auth(workerToken),
    );
    await deliverPr(3, 'feat-red', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 42);
    await reconcileOnce(runtime, 'eval-red');
    row = await loadPr(3);
    expect(row.scope_status).toBe('fault');
    expect(github.checkRuns.at(-1)?.conclusion).toBe('success');
    expect(github.checkRuns.some((run) => /fault/i.test(run.summary))).toBe(true);
  });

  it('exposes worker MCP tools and dispatches get_intent_context', async () => {
    const listed = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      auth(workerToken),
    );
    const tools = (listed.body as { result: { tools: Array<{ name: string }> } }).result.tools.map(
      (tool) => tool.name,
    );
    expect(tools).toEqual([
      'intentmeans_get_intent_context',
      'intentmeans_get_repo_status',
      'intentmeans_claim_branch_scope',
      'intentmeans_release_branch_scope',
      'intentmeans_record_evidence',
      'intentmeans_decision',
      'intentmeans_get_decision',
      'intentmeans_record_note',
      'intentmeans_list_evidence',
      'intentmeans_list_notes',
      'intentmeans_register_agent_persona',
      'intentmeans_list_agent_personas',
      'intentmeans_get_console_state',
      'intentmeans_list_bounded_contexts',
      'intentmeans_list_glossary_terms',
    ]);

    const called = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'intentmeans_get_intent_context', arguments: { github_repo_id: 11 } },
      },
      auth(workerToken),
    );
    const structured = (called.body as { result: { structuredContent: { purpose: string } } })
      .result.structuredContent;
    expect(structured.purpose).toBe('Ship auth');
  });

  it('keeps set_enforcement_status in notify_only for M0 and audits before enforced', async () => {
    const notify = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'notify_only' },
      auth(ownerToken),
    );
    expect(notify.status).toBe(200);
    github.protection = { ok: false, reasons: ['missing required check'] };
    const enforced = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(enforced.status).toBe(409);
    github.protection = { ok: true, reasons: [] };
    const ok = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(ok.status).toBe(200);
    await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'notify_only' },
      auth(ownerToken),
    );
  });

  async function deliverPr(prNumber: number, branch: string, sha: string, actor: number) {
    github.seedPr('simnova/demo', prNumber, {
      head_sha: sha,
      head_branch: branch,
      base_branch: 'main',
      state: 'open',
      updated_at: '2026-12-24T00:00:00.000Z',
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
      signedHeaders(payload, `d-pr-${prNumber}`, 'pull_request'),
    );
    expect(result.status).toBe(202);
  }

  async function loadPr(prNumber: number) {
    const rows = await runtime.db.query(`SELECT * FROM pr_evaluations WHERE pr_number = $1`, [
      prNumber,
    ]);
    return rows[0] as { scope_status: string; proof_status: string };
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
