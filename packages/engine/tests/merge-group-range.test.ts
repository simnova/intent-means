import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BASE = 'cccccccccccccccccccccccccccccccccccccccc';
const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const RANGE = `simnova/demo:${BASE}...${HEAD}`;
const TIP = `simnova/demo:${HEAD}`;

describe('merge group base..head range', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let deliveries = 0;

  const auth = () => new Headers({ authorization: `Bearer ${ownerToken}` });

  async function tool(name: string, args: Record<string, unknown>) {
    const result = await handleHttpTool(runtime, name, args, auth());
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body as Record<string, unknown>;
  }

  beforeEach(async () => {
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
    github.trees.set(`11:${HEAD}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    for (const [dir, char] of [
      ['auth', '1'],
      ['billing', '2'],
    ] as const) {
      github.objects.set(`11:${HEAD}:packages/${dir}`, { oid: char.repeat(40), typename: 'Tree' });
    }
    github.refs.set(`simnova/demo:${HEAD}`, HEAD);
    // The tip commit is harmless; the first commit in the group touched packages/auth.
    github.commitFiles.set(TIP, [{ filename: 'docs/readme.md', status: 'modified' }]);
    github.compares.set(RANGE, [
      { filename: 'packages/auth/login.ts', status: 'modified' },
      { filename: 'docs/readme.md', status: 'modified' },
    ]);
    runtime = createRuntime(await createDb({ usePglite: true }), github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });
    const created = await handleHttpTool(
      runtime,
      'create_project',
      {
        name: 'Demo',
        profile: {
          ...DEFAULT_PROFILE,
          surfaces: [
            { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
          ],
        },
        github_oauth_token: 'oauth-owner',
      },
      new Headers(),
    );
    ownerToken = (created.body as { token: string }).token;
    await tool('register_repo', {
      github_repo_id: 11,
      installation_id: 22,
      github_oauth_token: 'oauth-owner',
    });
    const constraint = (id: string, dir: string, blocks: boolean) => ({
      id,
      invariant: `${dir} remains reviewed`,
      watch_paths: [{ github_repo_id: 11, prefix: `packages/${dir}/` }],
      surface: 'owner_review',
      blocks_merge: blocks,
      status: 'active',
    });
    await tool('upsert_intent', {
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
        constraint('C-AUTH', 'auth', true),
        constraint('C-BILLING', 'billing', true),
        constraint('C-ADVISORY', 'advisory', false),
      ],
      forbidden: [],
      unlocked: [],
    });
    await enforcement('enforced');
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  const enforcement = (status: string) =>
    runtime.db.query('UPDATE project_repos SET enforcement_status = $1', [status]);

  async function deliver(baseSha?: string) {
    const raw = JSON.stringify({
      action: 'checks_requested',
      merge_group: {
        head_sha: HEAD,
        base_ref: 'refs/heads/main',
        ...(baseSha ? { base_sha: baseSha } : {}),
      },
      repository: { id: 11, full_name: 'simnova/demo', default_branch: 'main' },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    deliveries += 1;
    const response = await handleWebhook(
      runtime,
      raw,
      new Headers({
        'x-hub-signature-256': `sha256=${createHmac('sha256', 'webhook-secret').update(raw).digest('hex')}`,
        'x-github-delivery': `mg-${deliveries}`,
        'x-github-event': 'merge_group',
      }),
    );
    expect(response.status).toBe(202);
  }

  async function prove(constraintId: string) {
    await tool('record_evidence', {
      target_type: 'constraint',
      target_id: constraintId,
      github_repo_id: 11,
      head_sha: HEAD,
      kind: 'owner_review',
      uri: 'https://example.test/review/1',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
  }

  async function evaluate() {
    await runtime.db.query(
      'UPDATE merge_group_evaluations SET needs_eval = true, next_run_at = now()',
    );
    await reconcileOnce(runtime, 'worker');
    const rows = await runtime.db.query('SELECT * FROM merge_group_evaluations');
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    return {
      row,
      touched: row.touched_constraints as string[],
      details: row.details as {
        diagnosis: string[];
        blast_radius: { changed_file_count: number; crossed_bounded_contexts: unknown[] };
      },
      check: github.checkRuns.at(-1),
    };
  }

  it('sees a blocking constraint touched only by an earlier commit', async () => {
    await deliver(BASE);
    const pending = await evaluate();
    expect(pending.row.base_sha).toBe(BASE);
    expect(pending.check?.conclusion).toBe('failure');
    expect(pending.touched).toEqual(['C-AUTH']);
    expect(pending.details.blast_radius.changed_file_count).toBe(2);
    expect(pending.details.diagnosis.join('\n')).not.toContain('RANGE incomplete');

    await prove('C-AUTH');
    const proven = await evaluate();
    expect(proven.check?.conclusion).toBe('success');
    expect(proven.touched).toEqual(['C-AUTH']);
    expect(proven.row).toMatchObject({ needs_eval: false, publish_pending: false });
  });

  it('publishes success in notify_only while still recording the touched constraint', async () => {
    await enforcement('notify_only');
    await deliver(BASE);
    const result = await evaluate();
    expect(result.check?.conclusion).toBe('success');
    expect(result.row.proof_status).toBe('pending');
    expect(result.touched).toEqual(['C-AUTH']);
  });

  it.each([
    ['truncated compare', BASE, 'was truncated at 300 files'],
    ['missing base', undefined, 'merge group base is unknown'],
  ])(
    'fails closed on a %s until every blocking constraint is proven',
    async (_label, base, why) => {
      github.compares.set(
        RANGE,
        Array.from({ length: 300 }, (_, i) => ({
          filename: `docs/f${i}.md`,
          status: 'modified' as const,
        })),
      );
      await deliver(base);
      const pending = await evaluate();
      expect(pending.check?.conclusion).toBe('failure');
      expect(pending.check?.summary).toContain(why);
      expect(pending.details.diagnosis.join('\n')).toContain('RANGE incomplete');
      expect(pending.touched).toEqual(['C-AUTH', 'C-BILLING']);
      // A gap is a verdict, not an error: nothing is left queued for retry.
      expect(pending.row).toMatchObject({ needs_eval: false, attempts: 0 });

      await prove('C-AUTH');
      expect((await evaluate()).check?.conclusion).toBe('failure');
      await prove('C-BILLING');
      expect((await evaluate()).check?.conclusion).toBe('success');
    },
  );

  it('counts both sides of a rename', async () => {
    await runtime.db.query(
      `INSERT INTO bounded_contexts (project_id, context_key, name, purpose, watch_paths)
       SELECT id, 'BC-AUTH', 'Auth', 'Sign in', '["packages/auth/**"]'::jsonb FROM projects`,
    );
    github.compares.set(RANGE, [
      {
        filename: 'packages/billing/login.ts',
        previous_filename: 'packages/auth/login.ts',
        status: 'renamed',
      },
    ]);
    await deliver(BASE);
    const result = await evaluate();
    expect(result.check?.conclusion).toBe('failure');
    expect(result.touched).toEqual(['C-AUTH', 'C-BILLING']);
    expect(result.details.blast_radius.changed_file_count).toBe(1);
    expect(result.details.blast_radius.crossed_bounded_contexts).toHaveLength(1);
  });

  it('keeps a stored base when a redelivery omits it', async () => {
    await deliver(BASE);
    await deliver();
    const result = await evaluate();
    expect(result.row.base_sha).toBe(BASE);
    expect(Number(result.row.eval_generation)).toBe(2);
    expect(result.touched).toEqual(['C-AUTH']);
  });

  it('backs off with GITHUB_UNAVAILABLE when compare throws', async () => {
    github.failCompareCommits = true;
    await deliver(BASE);
    const down = await evaluate();
    expect(down.check?.conclusion).toBe('action_required');
    expect(down.check?.summary).toContain('GITHUB_UNAVAILABLE');
    expect(down.row).toMatchObject({ needs_eval: true, attempts: 1, lease_owner: null });

    github.failCompareCommits = false;
    expect((await evaluate()).check?.conclusion).toBe('failure');
  });

  it('discards a result when a new delivery arrives mid-evaluation', async () => {
    await deliver();
    const list = github.listCommitFiles.bind(github);
    github.listCommitFiles = async (...args) => {
      await deliver(BASE);
      return list(...args);
    };
    const superseded = await evaluate();
    expect(superseded.check?.conclusion).toBe('action_required');
    expect(superseded.row).toMatchObject({ needs_eval: true, base_sha: BASE, proof_status: null });
    expect((await evaluate()).touched).toEqual(['C-AUTH']);
  });
});
