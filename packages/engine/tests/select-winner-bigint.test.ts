import type { QueryResultRow, SqlClient } from '@intentmeans/db';
import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REPO_ID = 11;
const OTHER_REPO_ID = 12;
const TREE_OID = 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo';
const AUTH_OID = 'authoidauthoidauthoidauthoidauthoidauthoid';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

/**
 * Simulate node-postgres on a real Postgres instance, where BIGINT columns
 * arrive as strings (the repo registers no pg type parser). PGlite returns
 * numbers, so every `github_repo_id` in a row is stringified here — including
 * rows read through the client handed to transaction callbacks.
 */
function bigintAsStringClient(inner: SqlClient): SqlClient {
  const stringifyRepoId = <T extends QueryResultRow>(rows: T[]): T[] =>
    rows.map((row) => {
      if (!row || typeof row !== 'object' || !('github_repo_id' in row)) {
        return row;
      }
      const value = row.github_repo_id;
      if (typeof value === 'number' || typeof value === 'bigint') {
        return { ...row, github_repo_id: String(value) } as T;
      }
      return row;
    });
  return {
    query: async (sql, params) => stringifyRepoId(await inner.query(sql, params)),
    exec: (sql) => inner.exec(sql),
    transaction: (fn) => inner.transaction(async (tx) => fn(bigintAsStringClient(tx))),
    close: () => inner.close(),
  };
}

describe('select_winner with BIGINT github_repo_id arriving as a string', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let closerToken: string;

  beforeEach(async () => {
    const db = bigintAsStringClient(await openTestDb());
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
    github.seedRepo({
      id: OTHER_REPO_ID,
      full_name: 'simnova/other',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    for (const repoId of [REPO_ID, OTHER_REPO_ID]) {
      github.trees.set(`${repoId}:${SHA}`, TREE_OID);
      github.objects.set(`${repoId}:${SHA}:packages/auth`, {
        oid: AUTH_OID,
        typename: 'Tree',
      });
    }
    github.refs.set('simnova/demo:opt-1', SHA);
    github.refs.set(`simnova/demo:${SHA}`, SHA);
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

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);
    workerToken = (worker.body as { token: string }).token;

    const closer = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: {
          constraint_ids: ['C-1', 'C-PATHLESS'],
          surfaces: ['owner_review'],
        },
      },
      auth(ownerToken),
    );
    expect(closer.status).toBe(200);
    closerToken = (closer.body as { token: string }).token;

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
          {
            id: 'C-PATHLESS',
            invariant: 'Reviewed without a code path',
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

  it('lets an in-scope delegated_closer pass when the matching evidence repo id arrives as a string', async () => {
    await recordPathEvidence(REPO_ID);

    // The wrapper really does hand evidence.github_repo_id back as a string,
    // as node-postgres does for BIGINT on a real Postgres instance.
    const rows = await runtime.db.query(
      `SELECT github_repo_id FROM evidence WHERE target_type = 'constraint' AND target_id = 'C-1'`,
    );
    expect(rows).toHaveLength(1);
    expect(typeof rows[0]?.github_repo_id).toBe('string');
    expect(rows[0]?.github_repo_id).toBe(String(REPO_ID));

    const decision = await openAwaitingDecision(['C-1']);
    const attempt = await closerSelectWinner(decision);
    expect(attempt.status).toBe(200);
    const certified = (
      attempt.body as { decision: { status: string; verdict: { result: string } } }
    ).decision;
    expect(certified.status).toBe('certified');
    expect(certified.verdict.result).toBe('pass');
  });

  it('still rejects when the only matching evidence is for a different repo', async () => {
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: OTHER_REPO_ID, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    expect(registered.status).toBe(200);
    await recordPathEvidence(OTHER_REPO_ID);

    const rows = await runtime.db.query(
      `SELECT github_repo_id FROM evidence WHERE target_type = 'constraint' AND target_id = 'C-1'`,
    );
    expect(typeof rows[0]?.github_repo_id).toBe('string');

    const decision = await openAwaitingDecision(['C-1']);
    const attempt = await closerSelectWinner(decision);
    expect(attempt.status).toBe(422);
    expect(JSON.stringify(attempt.body)).toContain('is not satisfied at head_sha');
  });

  it('still rejects when there is no evidence for the constraint', async () => {
    const decision = await openAwaitingDecision(['C-1']);
    const attempt = await closerSelectWinner(decision);
    expect(attempt.status).toBe(422);
    expect(JSON.stringify(attempt.body)).toContain('is not satisfied at head_sha');
  });

  it('keeps pathless constraints (null github_repo_id) passing as before', async () => {
    const recorded = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-PATHLESS',
        kind: 'owner_review',
        uri: 'https://example.test/pathless/1',
        result: 'pass',
        tier: 'real_surface_verdict',
      },
      auth(ownerToken),
    );
    expect(recorded.status).toBe(200);

    const rows = await runtime.db.query(
      `SELECT github_repo_id FROM evidence WHERE target_type = 'constraint' AND target_id = 'C-PATHLESS'`,
    );
    expect(rows[0]?.github_repo_id).toBeNull();

    const decision = await openAwaitingDecision(['C-PATHLESS']);
    const attempt = await closerSelectWinner(decision);
    expect(attempt.status).toBe(200);
    expect((attempt.body as { decision: { status: string } }).decision.status).toBe('certified');
  });

  async function recordPathEvidence(githubRepoId: number) {
    const recorded = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-1',
        github_repo_id: githubRepoId,
        head_sha: SHA,
        kind: 'owner_review',
        uri: `https://example.test/review/${githubRepoId}`,
        result: 'pass',
        tier: 'real_surface_verdict',
      },
      auth(ownerToken),
    );
    expect(recorded.status).toBe(200);
  }

  async function openAwaitingDecision(constraintIds: string[]) {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Which login flow?',
        constraint_ids: constraintIds,
        contenders: [{ label: 'A', github_repo_id: REPO_ID, ref: 'opt-1' }],
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    const decision = (opened.body as { decision: { id: string; version: number } }).decision;

    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: decision.version },
      auth(workerToken),
    );
    expect(finished.status).toBe(200);
    return (finished.body as { decision: { id: string; version: number } }).decision;
  }

  async function closerSelectWinner(decision: { id: string; version: number }) {
    return handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decision.id,
        expected_version: decision.version,
        result: 'pass',
        head_sha: SHA,
        kind: 'owner_review',
        rationale: 'Reviewed at head',
        assumptions: [],
      },
      auth(closerToken),
    );
  }
});

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}
