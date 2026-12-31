import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 11;
const FULL_SHA = `2a5c992${'a'.repeat(33)}`;
const NO_AUTH_SHA = 'b'.repeat(40);
const SHORT_SHA = FULL_SHA.slice(0, 7);
const UPPER_SHORT_SHA = SHORT_SHA.toUpperCase();
const UPPER_FULL_SHA = FULL_SHA.toUpperCase();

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

describe('select_winner verifies head_sha on every verdict', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let projectId: string;

  beforeAll(async () => {
    const db = await openTestDb();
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
    // Abbreviated and uppercase forms resolve to the full commit. The
    // watch-tree objects are seeded under the short forms too, so an
    // unverified value could slip through if it were stored verbatim.
    github.refs.set('simnova/demo:opt-1', FULL_SHA);
    github.refs.set('simnova/demo:opt-2', FULL_SHA);
    github.refs.set(`simnova/demo:${FULL_SHA}`, FULL_SHA);
    github.refs.set(`simnova/demo:${SHORT_SHA}`, FULL_SHA);
    github.refs.set(`simnova/demo:${UPPER_SHORT_SHA}`, FULL_SHA);
    github.refs.set(`simnova/demo:${UPPER_FULL_SHA}`, FULL_SHA);
    github.refs.set('simnova/demo:main', FULL_SHA);
    github.refs.set('simnova/demo:deadbeef', FULL_SHA);
    github.trees.set(`${REPO_ID}:${FULL_SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    for (const sha of [FULL_SHA, SHORT_SHA, UPPER_SHORT_SHA, UPPER_FULL_SHA]) {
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

  afterEach(() => {
    github.failResolveRef = false;
  });

  async function openAwaitingDecision(): Promise<string> {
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
          { label: 'A', github_repo_id: REPO_ID, ref: 'opt-1' },
          { label: 'B', github_repo_id: REPO_ID, ref: 'opt-2' },
        ],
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
    return decision.id;
  }

  async function selectWinner(
    decisionId: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    return handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: 2,
        winner_id: `${decisionId}:opt-2`,
        rationale: 'closer verdict',
        assumptions: [],
        ...body,
      },
      auth(ownerToken),
    );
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

  async function evidenceHeadShas(decisionId: string): Promise<Array<string | null>> {
    const rows = await runtime.db.query(
      `SELECT head_sha FROM evidence
       WHERE project_id = $1 AND target_type = 'decision' AND target_id = $2
       ORDER BY seq ASC`,
      [projectId, decisionId],
    );
    return rows.map((row) => (typeof row.head_sha === 'string' ? row.head_sha : null));
  }

  describe('outside local development', () => {
    beforeEach(() => {
      vi.stubEnv('INTENTMEANS_LOCAL_GITHUB_FAKE', '');
      vi.stubEnv('INTENTMEANS_USE_PGLITE', '');
      vi.stubEnv('INTENTMEANS_DEV_UI', '');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('refuses to certify a commit where every certified path is missing', async () => {
      const decisionId = await openAwaitingDecision();
      github.refs.set(`simnova/demo:${NO_AUTH_SHA}`, NO_AUTH_SHA);
      const before = await snapshot(decisionId);
      const events = async () =>
        (await runtime.db.query(`SELECT id FROM events WHERE kind = 'decision_changed'`)).length;
      const eventsBefore = await events();

      const refused = await selectWinner(decisionId, { result: 'pass', head_sha: NO_AUTH_SHA });

      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body).toMatchObject({
        error: 'ALL_WATCH_PATHS_MISSING',
        message: expect.stringContaining('packages/auth'),
      });
      expect(await snapshot(decisionId)).toEqual(before);
      expect(await events()).toBe(eventsBefore);
    });

    it('still certifies a commit where a certified path exists', async () => {
      const decisionId = await openAwaitingDecision();
      const res = await selectWinner(decisionId, { result: 'pass', head_sha: FULL_SHA });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await snapshot(decisionId)).status).toBe('certified');
    });

    it.each(['fail', 'tweak'])('still records %s when the paths are missing', async (result) => {
      const decisionId = await openAwaitingDecision();
      github.refs.set(`simnova/demo:${NO_AUTH_SHA}`, NO_AUTH_SHA);
      const res = await selectWinner(decisionId, { result, head_sha: NO_AUTH_SHA });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });
  });

  it('stores the full lowercase SHA for pass, fail and tweak from short or uppercase input', async () => {
    const inputs = [SHORT_SHA, UPPER_SHORT_SHA, UPPER_FULL_SHA];
    for (const result of ['pass', 'fail', 'tweak'] as const) {
      for (const input of inputs) {
        const decisionId = await openAwaitingDecision();
        const res = await selectWinner(decisionId, { result, head_sha: input });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(await evidenceHeadShas(decisionId)).toEqual([FULL_SHA]);
        const after = await snapshot(decisionId);
        if (result === 'pass') {
          expect(after.status).toBe('certified');
          expect((after.verdict as { head_sha: string }).head_sha).toBe(FULL_SHA);
        } else if (result === 'fail') {
          expect(after.status).toBe('retired');
        } else {
          expect(after.status).toBe('open');
          expect(after.verdict).toBeNull();
        }
      }
    }
  });

  it('rejects non-hex, branch names and unknown commits without changing the Decision or writing evidence', async () => {
    for (const result of ['pass', 'fail', 'tweak'] as const) {
      for (const bad of ['not-a-sha!', 'main', 'feat/auth']) {
        const decisionId = await openAwaitingDecision();
        const before = await snapshot(decisionId);
        const res = await selectWinner(decisionId, { result, head_sha: bad });
        expect(res.status, `${result} ${bad}`).toBe(422);
        expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
        await expect(snapshot(decisionId)).resolves.toEqual(before);
      }
      for (const bad of ['abcdef0', 'deadbeef']) {
        const decisionId = await openAwaitingDecision();
        const before = await snapshot(decisionId);
        const res = await selectWinner(decisionId, { result, head_sha: bad });
        expect(res.status, `${result} ${bad}`).toBe(422);
        expect((res.body as { error: string }).error).toBe('SHA_MISMATCH');
        await expect(snapshot(decisionId)).resolves.toEqual(before);
      }
    }
  });

  it('fails closed when GitHub ref resolution is unavailable', async () => {
    for (const result of ['pass', 'fail', 'tweak'] as const) {
      const decisionId = await openAwaitingDecision();
      const before = await snapshot(decisionId);
      github.failResolveRef = true;
      const res = await selectWinner(decisionId, { result, head_sha: SHORT_SHA });
      github.failResolveRef = false;
      expect(res.status, result).toBe(503);
      expect((res.body as { error: string }).error).toBe('SERVICE_UNAVAILABLE');
      await expect(snapshot(decisionId)).resolves.toEqual(before);
    }
  });

  it('still allows fail and tweak without head_sha and stores null', async () => {
    for (const result of ['fail', 'tweak'] as const) {
      const decisionId = await openAwaitingDecision();
      const res = await selectWinner(decisionId, { result });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await evidenceHeadShas(decisionId)).toEqual([null]);
      const after = await snapshot(decisionId);
      expect(after.version).toBe(3);
      expect(after.evidenceCount).toBe(1);
    }
  });
});
