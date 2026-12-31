import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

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
  attention_budget: {
    max_open_real_surface: 5,
    max_pending_prs_per_surface: 10,
  },
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type DecisionBody = {
  decision: {
    id: string;
    version: number;
    status: string;
    provisional_contender_id: string | null;
    badge?: string;
    contenders: Array<{ id: string }>;
  };
};

describe('provisional contender is cleared when no longer awaiting_real_surface', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;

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

    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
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
        ],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function openAwaitingMarked(): Promise<DecisionBody['decision']> {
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
    const decision = (opened.body as DecisionBody).decision;

    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: 1 },
      auth(workerToken),
    );
    expect(finished.status).toBe(200);

    const marked = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'mark_provisional',
        decision_id: decision.id,
        expected_version: 2,
        provisional_contender_id: `${decision.id}:opt-1`,
      },
      auth(workerToken),
    );
    expect(marked.status).toBe(200);
    return (marked.body as DecisionBody).decision;
  }

  async function getDecision(decisionId: string): Promise<DecisionBody['decision']> {
    const res = await handleHttpTool(
      runtime,
      'get_decision',
      { decision_id: decisionId },
      auth(workerToken),
    );
    expect(res.status).toBe(200);
    return (res.body as DecisionBody).decision;
  }

  it('clears provisional contender and badge after tweak', async () => {
    const decision = await openAwaitingMarked();
    expect(decision.provisional_contender_id).toBe(`${decision.id}:opt-1`);
    expect(decision.badge).toBe('UNVERIFIED_REAL_SURFACE');

    const tweaked = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decision.id,
        expected_version: 3,
        result: 'tweak',
        winner_id: `${decision.id}:opt-1`,
        rationale: 'needs work',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(tweaked.status).toBe(200);
    const body = (tweaked.body as DecisionBody).decision;
    expect(body.status).toBe('open');
    expect(body.provisional_contender_id).toBeNull();
    expect(body.badge).toBeUndefined();

    const fetched = await getDecision(decision.id);
    expect(fetched.provisional_contender_id).toBeNull();
    expect(fetched.badge).toBeUndefined();
  });

  it('clears provisional contender and badge after fail', async () => {
    const decision = await openAwaitingMarked();

    const failed = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decision.id,
        expected_version: 3,
        result: 'fail',
        winner_id: `${decision.id}:opt-1`,
        rationale: 'nope',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(failed.status).toBe(200);
    const body = (failed.body as DecisionBody).decision;
    expect(body.status).toBe('retired');
    expect(body.provisional_contender_id).toBeNull();
    expect(body.badge).toBeUndefined();

    const fetched = await getDecision(decision.id);
    expect(fetched.provisional_contender_id).toBeNull();
    expect(fetched.badge).toBeUndefined();
  });

  it('clears provisional contender and badge after retire from awaiting_real_surface', async () => {
    const decision = await openAwaitingMarked();

    const retired = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'retire',
        decision_id: decision.id,
        expected_version: 3,
      },
      auth(ownerToken),
    );
    expect(retired.status).toBe(200);
    const body = (retired.body as DecisionBody).decision;
    expect(body.status).toBe('retired');
    expect(body.provisional_contender_id).toBeNull();
    expect(body.badge).toBeUndefined();

    const fetched = await getDecision(decision.id);
    expect(fetched.provisional_contender_id).toBeNull();
    expect(fetched.badge).toBeUndefined();
  });

  it('stays cleared after tweak then finish until mark_provisional is called again', async () => {
    const decision = await openAwaitingMarked();

    const tweaked = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decision.id,
        expected_version: 3,
        result: 'tweak',
        winner_id: `${decision.id}:opt-1`,
        rationale: 'needs work',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(tweaked.status).toBe(200);
    expect((tweaked.body as DecisionBody).decision.status).toBe('open');

    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: 4 },
      auth(workerToken),
    );
    expect(finished.status).toBe(200);
    const finishedBody = (finished.body as DecisionBody).decision;
    expect(finishedBody.status).toBe('awaiting_real_surface');
    expect(finishedBody.provisional_contender_id).toBeNull();
    expect(finishedBody.badge).toBeUndefined();

    const fetched = await getDecision(decision.id);
    expect(fetched.provisional_contender_id).toBeNull();
    expect(fetched.badge).toBeUndefined();

    const markedAgain = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'mark_provisional',
        decision_id: decision.id,
        expected_version: 5,
        provisional_contender_id: `${decision.id}:opt-1`,
      },
      auth(workerToken),
    );
    expect(markedAgain.status).toBe(200);
    const markedBody = (markedAgain.body as DecisionBody).decision;
    expect(markedBody.provisional_contender_id).toBe(`${decision.id}:opt-1`);
    expect(markedBody.badge).toBe('UNVERIFIED_REAL_SURFACE');
  });

  it('leaves provisional contender unchanged when tweak is rejected for invalid head_sha', async () => {
    const decision = await openAwaitingMarked();
    const contenderId = `${decision.id}:opt-1`;

    const rejected = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decision.id,
        expected_version: 3,
        result: 'tweak',
        winner_id: contenderId,
        head_sha: 'not-a-sha',
        rationale: 'needs work',
        assumptions: [],
      },
      auth(ownerToken),
    );
    expect(rejected.status).toBe(422);

    const fetched = await getDecision(decision.id);
    expect(fetched.status).toBe('awaiting_real_surface');
    expect(fetched.provisional_contender_id).toBe(contenderId);
    expect(fetched.badge).toBe('UNVERIFIED_REAL_SURFACE');
    expect(fetched.version).toBe(3);
  });
});
