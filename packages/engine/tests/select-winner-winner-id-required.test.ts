import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 11;
const SHA_A = `aaaaaaaa${'a'.repeat(32)}`;
const SHA_B = `bbbbbbbb${'b'.repeat(32)}`;

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
    protected_deletions: [],
  },
  attention_budget: {
    max_open_real_surface: 1000,
    max_pending_prs_per_surface: 1000,
  },
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type DecisionSnapshot = {
  status: string;
  version: number;
  verdict: unknown;
  budget: unknown;
  evidenceCount: number;
};

describe('select_winner requires winner_id for multi-contender Decisions', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    const db = await openTestDb();
    const github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: REPO_ID,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.refs.set('simnova/demo:opt-1', SHA_A);
    github.refs.set('simnova/demo:opt-2', SHA_B);
    github.refs.set(`simnova/demo:${SHA_A}`, SHA_A);
    github.refs.set(`simnova/demo:${SHA_B}`, SHA_B);
    github.refs.set('simnova/demo:main', SHA_A);
    for (const sha of [SHA_A, SHA_B]) {
      github.trees.set(`${REPO_ID}:${sha}`, `tree-${sha}`);
      github.objects.set(`${REPO_ID}:${sha}:packages/auth`, {
        oid: `auth-${sha}`,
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
    expect(created.status).toBe(200);
    ownerToken = (created.body as { token: string }).token;
    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = projects[0]?.id as string;

    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: REPO_ID, installation_id: 22, github_oauth_token: 'oauth-owner' },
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
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  async function openAwaitingDecision(contenders: Array<{ label: string; ref: string }>): Promise<{
    decisionId: string;
    version: number;
  }> {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Which login flow?',
        budget: { max_rounds: 2 },
        contenders: contenders.map((c) => ({ ...c, github_repo_id: REPO_ID })),
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    const decision = (opened.body as { decision: { id: string; version: number } }).decision;
    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: decision.version },
      auth(ownerToken),
    );
    expect(finished.status).toBe(200);
    const finishedDecision = (finished.body as { decision: { version: number } }).decision;
    return { decisionId: decision.id, version: finishedDecision.version };
  }

  async function snapshot(decisionId: string): Promise<DecisionSnapshot> {
    const decisions = await runtime.db.query(
      `SELECT status, version, verdict, budget FROM decisions WHERE project_id = $1 AND id = $2`,
      [projectId, decisionId],
    );
    const decision = decisions[0]!;
    const evidence = await runtime.db.query(
      `SELECT COUNT(*) AS n FROM evidence
       WHERE project_id = $1 AND target_type = 'decision' AND target_id = $2`,
      [projectId, decisionId],
    );
    return {
      status: decision.status as string,
      version: Number(decision.version),
      verdict: decision.verdict,
      budget: decision.budget,
      evidenceCount: Number(evidence[0]?.n),
    };
  }

  it('rejects omitted winner_id for pass/fail/tweak on a multi-contender Decision and leaves it unchanged', async () => {
    const { decisionId, version } = await openAwaitingDecision([
      { label: 'A', ref: 'opt-1' },
      { label: 'B', ref: 'opt-2' },
    ]);
    const before = await snapshot(decisionId);
    expect(before.status).toBe('awaiting_real_surface');
    expect(before.version).toBe(2);
    expect(before.evidenceCount).toBe(0);

    for (const body of [
      { result: 'pass', rationale: 'looks good', head_sha: SHA_B },
      { result: 'fail', rationale: 'nope' },
      { result: 'tweak', rationale: 'needs work' },
    ]) {
      const res = await handleHttpTool(
        runtime,
        'select_winner',
        {
          decision_id: decisionId,
          expected_version: version,
          ...body,
        },
        auth(ownerToken),
      );
      expect(res.status, body.result).toBe(422);
      const payload = res.body as { error: string; message: string };
      expect(payload.error).toBe('VALIDATION_ERROR');
      const message = payload.message ?? '';
      expect(message.toLowerCase()).toContain('winner_id');
      expect(message).toContain(`${decisionId}:opt-1`);
      expect(message).toContain(`${decisionId}:opt-2`);

      const after = await snapshot(decisionId);
      expect(after).toEqual(before);
    }

    // The same Decision can still be certified with an explicit winner_id.
    const certified = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: version,
        winner_id: `${decisionId}:opt-2`,
        result: 'pass',
        rationale: 'B is the one',
        head_sha: SHA_B,
      },
      auth(ownerToken),
    );
    expect(certified.status).toBe(200);
    expect(certified.body).toMatchObject({
      decision: {
        status: 'certified',
        verdict: {
          winner_id: `${decisionId}:opt-2`,
          head_sha: SHA_B,
          result: 'pass',
        },
      },
    });
  });

  it('keeps the opt-1 default for a single-contender Decision when winner_id is omitted', async () => {
    const { decisionId, version } = await openAwaitingDecision([{ label: 'Only', ref: 'opt-1' }]);

    const res = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: version,
        result: 'pass',
        rationale: 'sole contender passes',
        head_sha: SHA_A,
      },
      auth(ownerToken),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      decision: {
        status: 'certified',
        verdict: {
          winner_id: `${decisionId}:opt-1`,
          head_sha: SHA_A,
          result: 'pass',
        },
      },
    });
  });
});
