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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const BASE = 'cccccccccccccccccccccccccccccccccccccccc';
const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_HEAD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const UNKNOWN_HEAD = 'dddddddddddddddddddddddddddddddddddddddd';

describe('merge group destroyed', () => {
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

  function seedGroup(headSha: string) {
    github.trees.set(`11:${headSha}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.objects.set(`11:${headSha}:packages/auth`, {
      oid: '1'.repeat(40),
      typename: 'Tree',
    });
    github.refs.set(`simnova/demo:${headSha}`, headSha);
    github.commitFiles.set(`simnova/demo:${headSha}`, [
      { filename: 'docs/readme.md', status: 'modified' },
    ]);
    github.compares.set(`simnova/demo:${BASE}...${headSha}`, [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
  }

  beforeEach(async () => {
    deliveries = 0;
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
    runtime = createRuntime(await openTestDb(), github, {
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
        {
          id: 'C-AUTH',
          invariant: 'auth remains reviewed',
          watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
          surface: 'owner_review',
          blocks_merge: true,
          status: 'active',
        },
      ],
      forbidden: [],
      unlocked: [],
    });
    await runtime.db.query('UPDATE project_repos SET enforcement_status = $1', ['enforced']);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function deliver(action: string, headSha: string) {
    const raw = JSON.stringify({
      action,
      merge_group: {
        head_sha: headSha,
        base_ref: 'refs/heads/main',
        base_sha: BASE,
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
        'x-github-delivery': `mg-destroyed-${deliveries}`,
        'x-github-event': 'merge_group',
      }),
    );
    expect(response.status).toBe(202);
    return response;
  }

  async function pendingMergeGroupShas() {
    const body = await tool('get_tasting_flight', {});
    const surfaces = body.surfaces as Array<{
      pending_merge_groups: Array<{ head_sha: string }>;
    }>;
    return surfaces.flatMap((surface) =>
      surface.pending_merge_groups.map((group) => group.head_sha),
    );
  }

  it('checks_requested then destroyed leaves no row, clears tasting flight, and publishes no check', async () => {
    seedGroup(HEAD);
    await deliver('checks_requested', HEAD);
    expect(await runtime.db.query('SELECT * FROM merge_group_evaluations')).toHaveLength(1);
    expect(await pendingMergeGroupShas()).toContain(HEAD);

    const checksBefore = github.checkRuns.length;
    await deliver('destroyed', HEAD);

    expect(await runtime.db.query('SELECT * FROM merge_group_evaluations')).toHaveLength(0);
    expect(await pendingMergeGroupShas()).not.toContain(HEAD);

    await reconcileOnce(runtime, 'worker');
    expect(github.checkRuns.length).toBe(checksBefore);
    expect(github.checkRuns.some((check) => check.headSha === HEAD)).toBe(false);
  });

  it('destroying one group leaves another group in the same repo untouched', async () => {
    seedGroup(HEAD);
    seedGroup(OTHER_HEAD);
    await deliver('checks_requested', HEAD);
    await deliver('checks_requested', OTHER_HEAD);

    await deliver('destroyed', HEAD);

    const rows = await runtime.db.query(
      'SELECT head_sha FROM merge_group_evaluations ORDER BY head_sha ASC',
    );
    expect(rows.map((row) => row.head_sha)).toEqual([OTHER_HEAD]);
    expect(await pendingMergeGroupShas()).toEqual([OTHER_HEAD]);
  });

  it('destroyed for an unknown SHA creates no row and returns 202', async () => {
    const response = await deliver('destroyed', UNKNOWN_HEAD);
    expect(response.status).toBe(202);
    expect(await runtime.db.query('SELECT * FROM merge_group_evaluations')).toHaveLength(0);
  });
});
