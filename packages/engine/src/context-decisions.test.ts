import { createPgliteClient, migrate } from '@intentmeans/db';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleHttpTool } from './http';
import { createRuntime, type Runtime } from './runtime';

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
    protected_deletions: ['packages/auth/index.ts'],
  },
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('get_intent_context decisions filtering', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;

  beforeEach(async () => {
    const db = await createPgliteClient();
    await migrate(db);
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
    github.seedRepo({
      id: 99,
      full_name: 'simnova/other',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.trees.set(`11:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.trees.set(`99:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.refs.set('simnova/demo:opt-1', SHA);
    github.refs.set('simnova/other:opt-2', SHA);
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
    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 99, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    await handleHttpTool(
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
          {
            id: 'O-2',
            observable: 'Other',
            proof: 'Other works',
            watch_paths: [{ github_repo_id: 99, prefix: 'packages/other/' }],
            status: 'active',
          },
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    const d1 = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Which login flow?',
        contenders: [{ label: 'A', github_repo_id: 11, ref: 'opt-1' }],
      },
      auth(workerToken),
    );
    expect(d1.status).toBe(200);
    const d2 = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-2',
        surface: 'owner_review',
        question: 'Other?',
        contenders: [{ label: 'B', github_repo_id: 99, ref: 'opt-2' }],
      },
      auth(workerToken),
    );
    expect(d2.status).toBe(200);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('filters decisions by repo/path by default and returns all with include_all_decisions', async () => {
    const ctx = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11, paths: ['packages/auth/login.ts'] },
      auth(workerToken),
    );
    expect(ctx.status).toBe(200);
    const ids = (ctx.body as { decisions: Array<{ id: string }> }).decisions.map((d) => d.id);
    // only the O-1 decision should be present
    expect(ids).toHaveLength(1);

    const all = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11, paths: ['packages/auth/login.ts'], include_all_decisions: true },
      auth(workerToken),
    );
    expect(all.status).toBe(200);
    const allIds = (all.body as { decisions: Array<{ id: string }> }).decisions.map((d) => d.id);
    expect(allIds).toHaveLength(2);
  });
});
