import { createPgliteClient, migrate } from '@intentmeans/db';
import { FakeGithubClient, UnconfiguredGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleHttpTool } from './http';
import { createRuntime, type Runtime } from './runtime';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA64 = 'b'.repeat(64);

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('worker principals', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;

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
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
    });
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    ownerToken = (created.body as { token: string }).token;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('allows worker without github_user_id', async () => {
    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', label: 'agent' },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);
    expect((worker.body as { token: string }).token).toBeTruthy();
  });

  it('rejects supplied invalid github_user_id', async () => {
    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 'bad' },
      auth(ownerToken),
    );
    expect(worker.status).toBe(422);
  });

  it('requires github_user_id for owner', async () => {
    const principal = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner' },
      auth(ownerToken),
    );
    expect(principal.status).toBe(422);
  });

  it('requires github_user_id for delegated_closer', async () => {
    const principal = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'delegated_closer', closer_scope: { constraint_ids: [], surfaces: [] } },
      auth(ownerToken),
    );
    expect(principal.status).toBe(422);
  });
});

describe('parent outcomes in engine', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;

  beforeEach(async () => {
    const db = await createPgliteClient();
    await migrate(db);
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
    });
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    ownerToken = (created.body as { token: string }).token;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('accepts valid hierarchy and surfaces fields in context', async () => {
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'p',
        end_state: 'e',
        outcomes: [
          { id: 'O-root', observable: 'root', proof: 'p', status: 'active' },
          {
            id: 'O-child',
            observable: 'child',
            proof: 'p',
            status: 'active',
            parent_outcome_id: 'O-root',
            domain: 'clinical',
          },
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);
    const ctx = await handleHttpTool(
      runtime,
      'context',
      { include_rationale: true },
      auth(ownerToken),
    );
    expect(ctx.status).toBe(200);
    const outcomes = (ctx.body as { outcomes: Array<Record<string, unknown>> }).outcomes;
    const child = outcomes.find((o) => o.id === 'O-child');
    expect(child?.parent_outcome_id).toBe('O-root');
    expect(child?.domain).toBe('clinical');
  });

  it('rejects self-parent', async () => {
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'p',
        end_state: 'e',
        outcomes: [
          { id: 'O-1', observable: 'x', proof: 'p', status: 'active', parent_outcome_id: 'O-1' },
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(422);
  });

  it('rejects unknown parent', async () => {
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'p',
        end_state: 'e',
        outcomes: [
          {
            id: 'O-1',
            observable: 'x',
            proof: 'p',
            status: 'active',
            parent_outcome_id: 'O-missing',
          },
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(422);
  });

  it('rejects cycle', async () => {
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'p',
        end_state: 'e',
        outcomes: [
          { id: 'O-a', observable: 'a', proof: 'p', status: 'active', parent_outcome_id: 'O-b' },
          { id: 'O-b', observable: 'b', proof: 'p', status: 'active', parent_outcome_id: 'O-a' },
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(422);
  });
});

describe('SHA-256 validation', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;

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
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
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
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('rejects 50-char sha in promote_pr', async () => {
    const bad = 'c'.repeat(50);
    const res = await handleHttpTool(
      runtime,
      'promote_pr',
      { github_repo_id: 11, pr_number: 1, sha: bad, reason: 'r' },
      auth(ownerToken),
    );
    expect(res.status).toBe(422);
  });

  it('accepts 40 and 64 char sha format', async () => {
    // validation only; expect NOT_FOUND/unknown pr not validation
    const res40 = await handleHttpTool(
      runtime,
      'promote_pr',
      { github_repo_id: 11, pr_number: 1, sha: SHA, reason: 'r' },
      auth(ownerToken),
    );
    expect(res40.status).not.toBe(422);
    const res64 = await handleHttpTool(
      runtime,
      'promote_pr',
      { github_repo_id: 11, pr_number: 1, sha: SHA64, reason: 'r' },
      auth(ownerToken),
    );
    expect(res64.status).not.toBe(422);
  });
});

describe('claim_branch_scope overlaps', () => {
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
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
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
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'p',
        end_state: 'e',
        outcomes: [
          {
            id: 'O-1',
            observable: 'o',
            proof: 'p',
            status: 'active',
            watch_paths: [{ github_repo_id: 11, prefix: 'src/' }],
          },
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);
    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    workerToken = (worker.body as { token: string }).token;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('reports overlaps on insert and update paths', async () => {
    const first = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'b1', outcome_id: 'O-1', paths: ['src/a/'] },
      auth(workerToken),
    );
    expect(first.status).toBe(200);
    // second principal
    const worker2 = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 43 },
      auth(ownerToken),
    );
    const worker2Token = (worker2.body as { token: string }).token;
    const second = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'b2', outcome_id: 'O-1', paths: ['src/a/x/'] },
      auth(worker2Token),
    );
    expect(second.status).toBe(200);
    const overlaps = (second.body as { overlaps: unknown[] }).overlaps;
    expect(Array.isArray(overlaps)).toBe(true);
    expect(overlaps.length).toBeGreaterThan(0);

    // update path on first branch
    const updated = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'b1', outcome_id: 'O-1', paths: ['src/c/'] },
      auth(workerToken),
    );
    expect(updated.status).toBe(200);
    expect((updated.body as { updated: boolean }).updated).toBe(true);
    const overlaps2 = (updated.body as { overlaps: unknown[] }).overlaps;
    expect(Array.isArray(overlaps2)).toBe(true);
  });

  it('returns empty overlaps when no overlap', async () => {
    const worker2 = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 43 },
      auth(ownerToken),
    );
    const worker2Token = (worker2.body as { token: string }).token;
    await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'b1', outcome_id: 'O-1', paths: ['src/a/'] },
      auth(workerToken),
    );
    const second = await handleHttpTool(
      runtime,
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'b2', outcome_id: 'O-1', paths: ['src/b/'] },
      auth(worker2Token),
    );
    expect(second.status).toBe(200);
    const overlaps = (second.body as { overlaps: unknown[] }).overlaps;
    expect(overlaps).toHaveLength(0);
  });
});

describe('advisory caps', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;

  beforeEach(async () => {
    const db = await createPgliteClient();
    await migrate(db);
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
    });
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    ownerToken = (created.body as { token: string }).token;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('accepts up to 25 forbidden/unlocked and rejects 26', async () => {
    const forbidden25 = Array.from({ length: 25 }, (_, i) => `f${i}`);
    const unlocked25 = Array.from({ length: 25 }, (_, i) => `u${i}`);
    const ok = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'p',
        end_state: 'e',
        outcomes: [],
        constraints: [],
        forbidden: forbidden25,
        unlocked: unlocked25,
      },
      auth(ownerToken),
    );
    expect(ok.status).toBe(200);

    const forbidden26 = Array.from({ length: 26 }, (_, i) => `f${i}`);
    const badForbidden = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: [],
        constraints: [],
        forbidden: forbidden26,
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(badForbidden.status).toBe(422);

    const unlocked26 = Array.from({ length: 26 }, (_, i) => `u${i}`);
    const badUnlocked = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: [],
        constraints: [],
        forbidden: [],
        unlocked: unlocked26,
      },
      auth(ownerToken),
    );
    expect(badUnlocked.status).toBe(422);
  });

  it('accepts more than old caps (8 forbidden, 11 unlocked)', async () => {
    const ok = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'p',
        end_state: 'e',
        outcomes: [],
        constraints: [],
        forbidden: Array.from({ length: 8 }, (_, i) => `f${i}`),
        unlocked: Array.from({ length: 11 }, (_, i) => `u${i}`),
      },
      auth(ownerToken),
    );
    expect(ok.status).toBe(200);
  });
});

describe('service unavailable propagation', () => {
  it('UnconfiguredGithubClient app-dependent method throws SERVICE_UNAVAILABLE (503)', async () => {
    const github = new UnconfiguredGithubClient();
    try {
      await github.installationOwnsRepo();
      throw new Error('expected throw');
    } catch (error) {
      const { isIntentMeansError } = await import('@intentmeans/kernel');
      expect(isIntentMeansError(error)).toBe(true);
      if (isIntentMeansError(error)) {
        expect(error.code).toBe('SERVICE_UNAVAILABLE');
        expect(error.status).toBe(503);
      }
    }
  });
});
