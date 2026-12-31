import { createHmac } from 'node:crypto';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('group1 security hardening', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;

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

  async function hook(
    event: string,
    payload: Record<string, unknown> = {},
    id = String(Math.random()),
  ) {
    const raw = JSON.stringify({
      repository: { id: 11, full_name: 'simnova/demo', default_branch: 'main' },
      installation: { id: 22 },
      ...payload,
    });
    return handleWebhook(
      runtime,
      raw,
      new Headers({
        'x-hub-signature-256': signGithubPayload('webhook-secret', raw),
        'x-github-delivery': id,
        'x-github-event': event,
      }),
    );
  }
  function pr(n: number, action: string, o: Record<string, unknown> = {}) {
    if (o.live !== false)
      github.seedPr('simnova/demo', n, {
        head_sha: (o.sha as string | undefined) ?? SHA,
        head_branch: (o.branch as string | undefined) ?? 'feat',
        base_branch: (o.base as string | undefined) ?? 'main',
        state: (o.state as string | undefined) ?? 'open',
        updated_at: (o.at as string | undefined) ?? '2026-12-24T00:00:00Z',
      });
    return hook('pull_request', {
      action,
      sender: { id: o.sender ?? 42 },
      number: n,
      pull_request: {
        number: n,
        state: o.state ?? 'open',
        merged: false,
        updated_at: o.at ?? '2026-12-24T00:00:00Z',
        user: { id: o.author ?? 42 },
        head: { ref: o.branch ?? 'feat', sha: o.sha ?? SHA, repo: { id: 11 } },
        base: { ref: o.base ?? 'main' },
      },
    });
  }
  const row = async (n: number) =>
    (await runtime.db.query('SELECT * FROM pr_evaluations WHERE pr_number=$1', [n]))[0]!;
  const enforce = () => runtime.db.query(`UPDATE project_repos SET enforcement_status='enforced'`);
  const checks = () =>
    github.checkRuns.map(
      (c) =>
        `${c.headSha.slice(0, 2)} ${c.checkName ?? 'default'} ${c.conclusion} id=${c.checkRunId ?? 'new'}`,
    );
  const ok = async () => {
    await runtime.db.query(`UPDATE intent_versions SET constraints='[]'::jsonb`);
  };
  const tool = (n: string, b: unknown, t = ownerToken) => handleHttpTool(runtime, n, b, auth(t));
  const claim = (branch: string, paths = ['packages/auth/']) =>
    tool(
      'claim_branch_scope',
      { github_repo_id: 11, branch, outcome_id: 'O-1', paths },
      workerToken,
    );

  // H1
  it('H1: shared SHA uses advisory name for non-default base and strict name for default base', async () => {
    await enforce();
    await ok();
    await claim('feat');
    for (const n of [1, 2])
      github.files.set(`simnova/demo#${n}`, [{ filename: 'apps/evil.ts', status: 'modified' }]);
    await pr(1, 'opened', { base: 'main' });
    await pr(2, 'opened', { base: 'dev' });
    await reconcileOnce(runtime, 'a');
    const names = github.checkRuns.map((c) => c.checkName ?? 'default');
    expect(names.some((n) => n === 'IntentMeans / Scope Gate')).toBe(true);
    expect(names.some((n) => n === 'IntentMeans / Scope Gate (advisory)')).toBe(true);
  });

  it('H1: two default-base PRs on one SHA post strict verdicts via commit_checks', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'apps/evil.ts', status: 'modified' }]);
    github.files.set('simnova/demo#2', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    await pr(2, 'opened');
    for (const o of ['b', 'c', 'd']) await reconcileOnce(runtime, o);
    const rows = await runtime.db.query('SELECT check_run_id FROM commit_checks');
    expect(rows.length).toBeGreaterThan(0);
    const runIds = rows.map((r) => (r as { check_run_id: unknown }).check_run_id).filter(Boolean);
    const sharedRuns = github.checkRuns.filter((c) => runIds.includes(c.checkRunId));
    expect(sharedRuns.some((c) => c.conclusion === 'failure')).toBe(true);
    expect(github.checkRuns.length).toBeGreaterThanOrEqual(3);
  });

  it.each(['webhook push', 'live push', 'live retarget'])(
    'clears the shared failure on the old commit after a %s',
    async (change) => {
      await enforce();
      await ok();
      await claim('feat');
      for (const n of [1, 2])
        github.files.set(`simnova/demo#${n}`, [
          { filename: 'packages/auth/a.ts', status: 'modified' },
        ]);
      await pr(1, 'opened', { branch: 'unclaimed' });
      await pr(2, 'opened');
      await reconcileOnce(runtime, 'initial');
      const required = () => github.latestCheckRuns.get(`${SHA}:IntentMeans / Scope Gate`);
      expect((await row(2)).details).toMatchObject({ conclusion: 'success' });
      expect(required()?.conclusion).toBe('failure');

      const at = '2026-12-25T00:00:00Z';
      if (change === 'webhook push') {
        await pr(1, 'synchronize', { branch: 'unclaimed', sha: SHA2, at });
      } else {
        github.seedPr('simnova/demo', 1, {
          head_branch: 'unclaimed',
          head_sha: change === 'live push' ? SHA2 : SHA,
          base_branch: change === 'live push' ? 'main' : 'dev',
          state: 'open',
          updated_at: at,
        });
        await runtime.db.query(
          'UPDATE pr_evaluations SET needs_eval=true, next_run_at=now() WHERE pr_number=1',
        );
        await reconcileOnce(runtime, 'sync');
      }
      expect((await row(2)).needs_eval).toBe(true);
      await reconcileOnce(runtime, 'remaining');
      expect(required()?.conclusion).toBe('success');
    },
  );

  it('does not requeue siblings when a stale head change is rejected', async () => {
    await pr(1, 'opened');
    await pr(2, 'opened', { branch: 'other' });
    const before = await row(2);
    await pr(1, 'synchronize', { sha: SHA2, at: '2026-12-23T00:00:00Z', live: false });
    expect((await row(1)).head_sha).toBe(SHA);
    expect((await row(2)).eval_generation).toBe(before.eval_generation);
  });

  it('H1: after default-branch change required and advisory checks do not share a run', async () => {
    await enforce();
    await ok();
    await claim('feat');
    for (const n of [1, 2])
      github.files.set(`simnova/demo#${n}`, [{ filename: 'apps/evil.ts', status: 'modified' }]);
    await pr(1, 'opened', { base: 'main' });
    await pr(2, 'opened', { base: 'develop' });
    await reconcileOnce(runtime, 'a');
    await hook('repository', {
      action: 'edited',
      repository: { id: 11, full_name: 'simnova/demo', default_branch: 'develop' },
    });
    for (const o of ['b', 'c']) await reconcileOnce(runtime, o);
    const requiredIds = github.checkRuns
      .filter((c) => !(c.checkName ?? '').includes('(advisory)'))
      .map((c) => c.checkRunId)
      .filter(Boolean);
    const advisoryIds = github.checkRuns
      .filter((c) => (c.checkName ?? '').includes('(advisory)'))
      .map((c) => c.checkRunId)
      .filter(Boolean);
    const shared = requiredIds.filter((id) => advisoryIds.includes(id));
    expect(shared).toHaveLength(0);
    const cc = await runtime.db.query('SELECT check_run_id FROM commit_checks');
    const distinct = new Set(
      cc.map((r) => (r as { check_run_id: unknown }).check_run_id).filter(Boolean),
    );
    expect(distinct.size).toBeGreaterThanOrEqual(2);
    const prRows = await runtime.db.query('SELECT publish_pending FROM pr_evaluations');
    expect(prRows.every((r) => (r as { publish_pending: unknown }).publish_pending === false)).toBe(
      true,
    );
  });

  // H2
  it('H2: second push creates a new check run and leaves old commit run untouched', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const firstId = (await row(1)).check_run_id;
    const firstHead = (await row(1)).check_run_head_sha;
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'synchronize', { sha: SHA2, at: '2026-12-24T00:01:00Z' });
    await reconcileOnce(runtime, 'b');
    const secondId = (await row(1)).check_run_id;
    expect(secondId).not.toBe(firstId);
    const oldRun = github.checkRunHeadShas.get(Number(firstId));
    expect(oldRun).toBe(firstHead);
    expect(github.checkRuns.some((c) => c.headSha === SHA2)).toBe(true);
  });

  it('H2: FakeGitHubClient rejects updating an existing run with different head_sha or name', async () => {
    const id = await github.upsertCheckRun(22, {
      owner: 'o',
      repo: 'r',
      headSha: SHA,
      conclusion: 'success',
      summary: 's',
    });
    await expect(
      github.upsertCheckRun(22, {
        owner: 'o',
        repo: 'r',
        headSha: SHA2,
        conclusion: 'success',
        summary: 's',
        checkRunId: id,
      }),
    ).rejects.toThrow(/head_sha mismatch/i);
    await expect(
      github.upsertCheckRun(22, {
        owner: 'o',
        repo: 'r',
        headSha: SHA,
        conclusion: 'success',
        summary: 's',
        checkRunId: id,
        checkName: 'Other',
      }),
    ).rejects.toThrow(/name mismatch/i);
  });

  // H3
  it('H3: promote rejects short SHA', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [
      { filename: 'packages/auth/a.ts', status: 'modified', sha: 'blob1' },
    ]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const res = await tool('promote_pr', {
      github_repo_id: 11,
      pr_number: 1,
      sha: SHA.slice(0, 7),
      reason: 'ok',
      waive_proof: true,
    });
    expect(res.status).toBe(422);
  });

  it('H3: promote records full 40-char head SHA in exception', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [
      { filename: 'packages/auth/a.ts', status: 'modified', sha: 'blob1' },
    ]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const res = await tool('promote_pr', {
      github_repo_id: 11,
      pr_number: 1,
      sha: SHA,
      reason: 'ok',
      waive_proof: true,
    });
    expect(res.status).toBe(200);
    const exc = await runtime.db.query(`SELECT scope_value FROM exceptions`);
    const sv =
      typeof exc[0]!.scope_value === 'string'
        ? JSON.parse(exc[0]!.scope_value)
        : exc[0]!.scope_value;
    expect(sv.head_sha).toBe(SHA);
    expect(sv.files_fingerprint_sha256).toBeTruthy();
  });

  it('H3: new push invalidates override by clearing exception_id', async () => {
    await enforce();
    await claim('feat');
    github.files.set('simnova/demo#1', [
      { filename: 'packages/auth/a.ts', status: 'modified', sha: 'blob1' },
    ]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const promoted = await tool('promote_pr', {
      github_repo_id: 11,
      pr_number: 1,
      sha: SHA,
      reason: 'ok',
      waive_proof: true,
    });
    expect(promoted.status).toBe(200);
    await runtime.db.query('UPDATE pr_evaluations SET needs_eval=true, next_run_at=now()');
    await reconcileOnce(runtime, 'b');
    expect(checks().some((c) => c.includes('success'))).toBe(true);
    await pr(1, 'synchronize', { sha: SHA2, at: '2026-12-24T00:01:00Z' });
    await runtime.db.query('UPDATE pr_evaluations SET needs_eval=true, next_run_at=now()');
    await reconcileOnce(runtime, 'c');
    const r = await row(1);
    expect(r.exception_id).toBeNull();
    expect(checks().some((c) => c.includes('failure'))).toBe(true);
  });

  // H4
  it('H4: file rename out of watched dir is checked on PR', async () => {
    await enforce();
    await ok();
    await tool(
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'feat', outcome_id: 'O-1', paths: ['packages/auth/docs/'] },
      workerToken,
    );
    github.files.set('simnova/demo#1', [
      {
        filename: 'packages/auth/docs/c.md',
        previous_filename: 'packages/auth/c.ts',
        status: 'renamed',
      },
    ]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const last = checks().at(-1) ?? '';
    expect(last).toContain('failure');
  });

  it('H4: GITHUB_CAP_EXCEEDED thrown at 3000 files', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set(
      'simnova/demo#1',
      Array.from({ length: 3000 }, (_, i) => ({
        filename: `packages/auth/f${i}.ts`,
        status: 'modified',
      })),
    );
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const r = await row(1);
    expect(r.last_error).toBe('GITHUB_CAP_EXCEEDED');
  });

  // H4 (merge group)
  it('H4: GITHUB_CAP_EXCEEDED thrown at 3000 files on merge group', async () => {
    github.commitFiles.set(
      `simnova/demo:${SHA}`,
      Array.from({ length: 3000 }, (_, i) => ({
        filename: `packages/auth/f${i}.ts`,
        status: 'modified',
      })),
    );
    await hook('merge_group', { merge_group: { head_sha: SHA, base_ref: 'refs/heads/main' } });
    await reconcileOnce(runtime, 'a');
    const rows = await runtime.db.query(
      'SELECT attempts, needs_eval FROM merge_group_evaluations WHERE head_sha=$1',
      [SHA],
    );
    expect(rows[0]!.attempts).toBe(1);
    expect(rows[0]!.needs_eval).toBe(true);
  });

  // H5
  it('H5: owner label does not grant exemption to worker commits', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'apps/evil.ts', status: 'modified' }]);
    await pr(1, 'opened', { author: 1, sender: 1 });
    await reconcileOnce(runtime, 'a');
    // worker pushed SHA2
    github.pulls.set('simnova/demo#1', {
      number: 1,
      head_sha: SHA2,
      head_branch: 'feat',
      base_branch: 'main',
      state: 'open',
      updated_at: '2026-12-24T00:01:00Z',
      html_url: '',
    });
    await tool('reevaluate_pr', { github_repo_id: 11, pr_number: 1 });
    await reconcileOnce(runtime, 'a2');
    await pr(1, 'labeled', { author: 1, sender: 1, sha: SHA2, at: '2026-12-24T00:02:00Z' });
    await reconcileOnce(runtime, 'b');
    const afterSender = (await row(1)).last_sender_gh_id;
    expect(afterSender).not.toBe(1); // owner label must not reset sender to owner
  });

  // H6
  it('H6: revoking worker revokes scopes and cannot claim new scope', async () => {
    await enforce();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const [p] = await runtime.db.query(`SELECT id FROM principals WHERE github_user_id=42`);
    await tool('revoke_principal', { principal_id: p!.id });
    const scopes = await runtime.db.query(`SELECT closed_at FROM branch_scopes`);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((s) => (s as { closed_at: unknown }).closed_at !== null)).toBe(true);
    await runtime.db.query('UPDATE pr_evaluations SET needs_eval=true, next_run_at=now()');
    await reconcileOnce(runtime, 'b');
    expect(checks().some((c) => c.includes('failure'))).toBe(true);
    const r = await claim('feat2');
    expect(r.status).toBeGreaterThanOrEqual(400);
  });

  it('H6: reopen restores scope closed by that PR only for active holders', async () => {
    await claim('feat');
    await pr(1, 'opened');
    await pr(1, 'closed', { state: 'closed', at: '2026-12-24T00:01:00Z' });
    await pr(1, 'reopened', { at: '2026-12-24T00:02:00Z' });
    const scopes = await runtime.db.query(`SELECT closed_at FROM branch_scopes`);
    expect(scopes.some((s) => (s as { closed_at: unknown }).closed_at === null)).toBe(true);
  });

  // H7
  it('H7: moving repo to new project re-homes PRs and resets exception/check state', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    await pr(1, 'closed', { state: 'closed', at: '2026-12-24T00:01:00Z' });
    const u = await tool('unregister_repo', { github_repo_id: 11 });
    const c = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'B', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    const t = (c.body as { token: string }).token;
    const reg = await tool(
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      t,
    );
    await runtime.db.query(
      `UPDATE project_repos SET enforcement_status='enforced' WHERE archived_at IS NULL`,
    );
    await pr(1, 'reopened', { at: '2026-12-24T00:02:00Z' });
    const [pb] = await runtime.db.query(
      'SELECT project_id FROM project_repos WHERE archived_at IS NULL',
    );
    await reconcileOnce(runtime, 'b');
    const r = await row(1);
    expect(u.status).toBe(200);
    expect(reg.status).toBe(200);
    expect(r.project_id).toBe(pb!.project_id);
    expect(r.exception_id).toBeNull();
  });

  // H8
  it('H8: worker scope loop cannot pin stale passing check', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const lf = github.listPullRequestFiles.bind(github);
    let i = 0;
    github.listPullRequestFiles = async (...a: unknown[]) => {
      await claim('feat', [`packages/auth/x${i++}/`]);
      return lf(a[0] as number, a[1] as string, a[2] as number);
    };
    await tool('reevaluate_pr', { github_repo_id: 11, pr_number: 1 });
    for (const o of ['b', 'c']) await reconcileOnce(runtime, o);
    const r = await row(1);
    // latest check must be action_required, not a pinned success
    expect(checks().some((c) => c.includes('action_required'))).toBe(true);
    expect(r).toBeTruthy();
  });

  it('H8: per-token rate limit enforced including whitespace variants', async () => {
    const call = (h: string) =>
      handleHttpTool(runtime, 'record_note', {}, new Headers({ authorization: h }));
    // The bucket refills 10 calls a second, so a slow machine never empties it.
    // Stop the clock to count calls, not machine speed.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      for (let i = 0; i < 25; i++) await call(`Bearer ${workerToken}`);
      const spaced = await call(`Bearer   ${workerToken}`);
      expect(spaced.status).toBe(429);
    } finally {
      clock.mockRestore();
    }
  });

  // H9
  it('H9: publish_pending retried after failure for PR', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    github.files.set('simnova/demo#1', [{ filename: 'apps/evil.ts', status: 'modified' }]);
    github.failUpsertCheckRun = true;
    await tool('reevaluate_pr', { github_repo_id: 11, pr_number: 1 });
    await reconcileOnce(runtime, 'b');
    const r = await row(1);
    expect(r.publish_pending).toBe(true);
    github.failUpsertCheckRun = false;
    await runtime.db.query('UPDATE pr_evaluations SET next_run_at=now()');
    await reconcileOnce(runtime, 'c');
    expect(checks().some((c) => c.includes('failure'))).toBe(true);
  });

  it('H9: tree-lookup (GraphQL) failure posts action_required not old success', async () => {
    await enforce();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    github.failGraphql = true;
    (github as unknown as { getObject: (...args: unknown[]) => Promise<unknown> }).getObject =
      async () => {
        throw new Error('502');
      };
    for (const o of ['b', 'c']) {
      await runtime.db.query('UPDATE pr_evaluations SET needs_eval=true, next_run_at=now()');
      await reconcileOnce(runtime, o);
    }
    await row(1);
    expect(checks().some((c) => c.includes('action_required'))).toBe(true);
  });

  // H11
  it('H11: failed webhook redelivery succeeds', async () => {
    const f = github.findMergedPullBySha.bind(github);
    (
      github as unknown as { findMergedPullBySha: (...args: unknown[]) => Promise<boolean> }
    ).findMergedPullBySha = async () => {
      throw new Error('502');
    };
    const p = { ref: 'refs/heads/main', after: SHA };
    await expect(hook('push', p, 'dp')).rejects.toThrow('502');
    (
      github as unknown as {
        findMergedPullBySha: (
          _installationId: number,
          _repoFullName: string,
          _sha: string,
        ) => Promise<boolean>;
      }
    ).findMergedPullBySha = f;
    const retry = await hook('push', p, 'dp');
    expect(retry.status).toBe(202);
    expect((retry.body as { duplicate?: unknown } | undefined)?.duplicate).toBeUndefined();
    const ev = await runtime.db.query(
      `SELECT count(*)::int n FROM events WHERE kind='direct_push_fault'`,
    );
    expect((ev[0] as { n: number }).n).toBeGreaterThan(0);
  });

  it('H11: concurrent duplicate /im except creates one exception', async () => {
    await pr(1, 'opened');
    const b = {
      action: 'created',
      sender: { id: 1 },
      issue: { number: 1, pull_request: {} },
      comment: {
        body: "/im except 1h paths:packages/auth/ 'x'",
        user: { id: 1, type: 'User' },
        html_url: 'https://x',
      },
    };
    await Promise.all([hook('issue_comment', b, 'same'), hook('issue_comment', b, 'same')]);
    const rows = await runtime.db.query('SELECT count(*)::int n FROM exceptions');
    expect(rows[0]!.n).toBe(1);
  });

  // M2
  it('M2: inaccessible repo does not stop audit; transient GitHub error returns unknown', async () => {
    const { runEnforcementAudit } = await import('@intentmeans/engine');
    await enforce();
    const st = async () =>
      (await runtime.db.query('SELECT enforcement_status s FROM project_repos'))[0]!.s;
    github.failAuditBranchProtection = true;
    await runEnforcementAudit(runtime);
    const a = await st();
    github.failAuditBranchProtection = false;
    github.protection = {
      ok: false,
      reasons: ['required check IntentMeans / Scope Gate is not pinned to this app_id'],
      unknown: true,
    } as unknown as typeof github.protection;
    await runEnforcementAudit(runtime);
    const b = await st();
    github.protection = {
      ok: false,
      reasons: ['x'],
      unknown: false,
    } as unknown as typeof github.protection;
    await runEnforcementAudit(runtime);
    const c = await st();
    expect(a).toBe('enforced');
    expect(b).toBe('enforced');
    expect(c).toBe('unprotected');
  });

  // M8
  it('M8: live head mismatch before/after file listing does not publish stale verdict', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    github.pulls.set('simnova/demo#1', {
      number: 1,
      head_sha: SHA2,
      head_branch: 'feat',
      base_branch: 'main',
      state: 'open',
      updated_at: '2026-12-24T00:01:00Z',
      html_url: '',
    });
    await reconcileOnce(runtime, 'a');
    await reconcileOnce(runtime, 'a2');
    await reconcileOnce(runtime, 'a3');
    const runs = github.checkRuns;
    expect(runs.every((c) => c.headSha === SHA2)).toBe(true);
  });

  it('M8: failed live PR read does not publish success', async () => {
    await enforce();
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    github.failGetPullRequest = true;
    await reconcileOnce(runtime, 'a');
    const last = checks().at(-1) ?? '';
    expect(last).not.toContain('success');
  });

  it('M8: stale closed webhook does not mutate scopes', async () => {
    await claim('feat');
    await pr(1, 'opened', { at: '2026-12-24T00:10:00Z' });
    await pr(1, 'closed', { state: 'closed', at: '2026-12-24T00:01:00Z', sha: SHA2 });
    const scopes = await runtime.db.query('SELECT closed_at IS NULL open FROM branch_scopes');
    expect(scopes[0]!.open).toBe(true);
  });

  // M24
  it('M24: default-branch change via webhook re-queues open PRs', async () => {
    await pr(1, 'opened', { base: 'develop' });
    await reconcileOnce(runtime, 'a');
    await hook('repository', {
      action: 'edited',
      repository: { id: 11, full_name: 'simnova/demo', default_branch: 'develop' },
    });
    const r = await row(1);
    expect(r.needs_eval).toBe(true);
  });

  it('M24: register_repo re-queues open PRs on default branch change', async () => {
    await pr(1, 'opened', { base: 'develop' });
    const repo = github.repos.get(11)!;
    (github.repos as unknown as Map<number, unknown>).set(11, {
      ...repo,
      default_branch: 'develop',
    });
    const res = await tool('register_repo', {
      github_repo_id: 11,
      installation_id: 22,
      github_oauth_token: 'oauth-owner',
    });
    expect(res.status).toBe(200);
    const r = await row(1);
    expect(r.needs_eval).toBe(true);
  });

  // B4
  it('B4: non-numeric/fractional/unknown github_repo_id rejected appropriately', async () => {
    for (const id of [999, 1.5, '11']) {
      const s = await tool('set_enforcement_status', {
        enforcement_status: 'notify_only',
        github_repo_id: id,
      });
      const g = await tool('get_intent_context', { github_repo_id: id });
      if (id === 999) {
        expect(s.status).toBe(404);
        expect(g.status).toBe(404);
      } else {
        expect(s.status).toBe(422);
        expect(g.status).toBe(422);
      }
    }
    const nullVerdict = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-CLIN-1',
        github_repo_id: null,
        head_sha: null,
        kind: 'clinical_signoff',
        uri: 'https://x',
        result: 'pass',
        tier: 'real_surface_verdict',
        metrics: {},
      },
      auth(ownerToken),
    );
    // owner token not allowed? record_evidence owner allowed; status either 200 or 403; pathless verdict should not crash
    expect([200, 403]).toContain(nullVerdict.status);
  });

  // Must-fix 1: failing pass replaces stale success while re-queued
  it('must-fix-1: failing pass replaces stale success under worker re-queue', async () => {
    await ok();
    await claim('feat');
    github.files.set(
      'simnova/demo#1',
      Array.from({ length: 3000 }, (_, i) => ({ filename: `apps/f${i}.ts`, status: 'modified' })),
    );
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const switched = await tool('set_enforcement_status', {
      enforcement_status: 'enforced',
      github_repo_id: 11,
    });
    expect(switched.status).toBe(200);
    const lf = github.listPullRequestFiles.bind(github);
    let i = 0;
    github.listPullRequestFiles = async (...a: unknown[]) => {
      await claim('feat', ['packages/auth/', `packages/auth/x${i++}/`]);
      return lf(a[0] as number, a[1] as string, a[2] as number);
    };
    for (let k = 0; k < 6; k++) {
      await runtime.db.query('UPDATE pr_evaluations SET needs_eval=true, next_run_at=now()');
      await reconcileOnce(runtime, `p${k}`);
    }
    github.listPullRequestFiles = lf;
    expect(checks().some((c) => c.includes('action_required'))).toBe(true);
  });

  // Must-fix 2: decision changes re-queue merge groups project-wide
  it('must-fix-2: decision open re-queues merge groups', async () => {
    await enforce();
    await ok();
    await hook('merge_group', { merge_group: { head_sha: SHA, base_ref: 'refs/heads/main' } });
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const before = (
      await runtime.db.query(`SELECT eval_generation FROM merge_group_evaluations`)
    )[0] as { eval_generation: unknown };
    const beforeGen = Number(before.eval_generation);
    const d = await tool('decision', {
      action: 'open',
      outcome_id: 'O-1',
      surface: 'owner_review',
      question: 'q',
      budget: { max_rounds: 2 },
      contenders: [
        { label: 'A', github_repo_id: 11, ref: 'opt-1' },
        { label: 'B', github_repo_id: 11, ref: 'opt-2' },
      ],
    });
    expect(d.status).toBe(200);
    const after = (
      await runtime.db.query(`SELECT eval_generation, needs_eval FROM merge_group_evaluations`)
    )[0] as { eval_generation: unknown; needs_eval: unknown };
    expect(Number(after.eval_generation)).toBeGreaterThan(beforeGen);
    expect(after.needs_eval).toBe(true);
    // forced re-evaluation posts failure
    await runtime.db.query('UPDATE merge_group_evaluations SET needs_eval=true, next_run_at=now()');
    await reconcileOnce(runtime, 'b');
    expect(checks().some((c) => c.includes('failure') || c.includes('action_required'))).toBe(true);
  });

  // notify_only superseded pass
  it('H9: superseded pass in notify_only repo posts success not action_required', async () => {
    await ok();
    await claim('feat');
    github.files.set('simnova/demo#1', [{ filename: 'packages/auth/a.ts', status: 'modified' }]);
    await pr(1, 'opened');
    await reconcileOnce(runtime, 'a');
    const lf = github.listPullRequestFiles.bind(github);
    github.listPullRequestFiles = async (...a: unknown[]) => {
      await runtime.db.query('UPDATE pr_evaluations SET eval_generation=eval_generation+1');
      return lf(a[0] as number, a[1] as string, a[2] as number);
    };
    await tool('reevaluate_pr', { github_repo_id: 11, pr_number: 1 });
    await reconcileOnce(runtime, 'b');
    const last = checks().at(-1) ?? '';
    expect(last).toContain('success');
    expect(last).not.toContain('action_required');
  });
});

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}
