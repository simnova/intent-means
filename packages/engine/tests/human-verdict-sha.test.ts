import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 11;
const FULL_SHA = `2a5c992${'a'.repeat(33)}`;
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
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('human verdicts store the full verified SHA in record_evidence', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let closerToken: string;
  let projectId: string;
  let pathlessDecisionId: string;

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
    // watch-tree objects are also seeded under the short forms so the
    // unfixed code would happily store them verbatim.
    github.refs.set('simnova/demo:opt-1', FULL_SHA);
    github.refs.set(`simnova/demo:${FULL_SHA}`, FULL_SHA);
    github.refs.set(`simnova/demo:${SHORT_SHA}`, FULL_SHA);
    github.refs.set(`simnova/demo:${UPPER_SHORT_SHA}`, FULL_SHA);
    github.refs.set(`simnova/demo:${UPPER_FULL_SHA}`, FULL_SHA);
    github.refs.set('simnova/demo:main', FULL_SHA);
    github.refs.set('simnova/demo:deadbeef', FULL_SHA);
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
        closer_scope: { constraint_ids: ['C-1'], surfaces: ['owner_review'] },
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
            requires_review_surface: 'web_reviewed',
          },
          {
            id: 'C-PATHLESS',
            invariant: 'Tone remains plain',
            watch_paths: [],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'active',
            requires_review_surface: 'web_reviewed',
          },
        ],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);

    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Pathless decision?',
        constraint_ids: ['C-PATHLESS'],
        contenders: [{ label: 'A', github_repo_id: REPO_ID, ref: 'opt-1' }],
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    pathlessDecisionId = (opened.body as { decision: { id: string } }).decision.id;
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  beforeEach(async () => {
    github.failResolveRef = false;
    await runtime.db.query(`DELETE FROM evidence WHERE project_id = $1`, [projectId]);
    await runtime.db.query(`DELETE FROM pr_evaluations WHERE project_id = $1`, [projectId]);
  });

  afterEach(async () => {
    github.failResolveRef = false;
  });

  async function insertPr(): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status,
         touched_constraints, details, needs_eval
       ) VALUES ($1, 1, $2, $1, $3, 'feat/test', 'main', 1, 1, 'open', 'ok', 'pending', $4::jsonb, $5::jsonb, false)`,
      [
        REPO_ID,
        projectId,
        FULL_SHA,
        JSON.stringify(['C-1']),
        JSON.stringify({ changed_files: [{ path: 'packages/auth/login.ts' }] }),
      ],
    );
  }

  async function record(
    token: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    return handleHttpTool(runtime, 'record_evidence', body, auth(token));
  }

  function constraintVerdict(headSha: string) {
    return {
      target_type: 'constraint',
      target_id: 'C-1',
      github_repo_id: REPO_ID,
      head_sha: headSha,
      kind: 'owner_review',
      uri: `https://example.test/constraint/${headSha}`,
      result: 'pass',
      tier: 'real_surface_verdict',
      review_surface: 'web_reviewed',
    };
  }

  function decisionVerdict(headSha: string, extra: Record<string, unknown> = {}) {
    return {
      target_type: 'decision',
      target_id: pathlessDecisionId,
      github_repo_id: REPO_ID,
      head_sha: headSha,
      kind: 'owner_review',
      uri: `https://example.test/decision/${headSha}`,
      result: 'pass',
      tier: 'real_surface_verdict',
      ...extra,
    };
  }

  async function evidenceHeads(): Promise<Array<string | null>> {
    const rows = await runtime.db.query(
      `SELECT head_sha FROM evidence WHERE project_id = $1 ORDER BY seq ASC`,
      [projectId],
    );
    return rows.map((row) => (typeof row.head_sha === 'string' ? row.head_sha : null));
  }

  async function humanVerdictAttached(): Promise<boolean> {
    const res = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(res.status).toBe(200);
    const body = res.body as { pull_requests: Array<{ human_verdict_attached: boolean }> };
    expect(body.pull_requests).toHaveLength(1);
    return body.pull_requests[0]!.human_verdict_attached;
  }

  it('stores the full SHA for an abbreviated constraint verdict and attaches it in the console', async () => {
    await insertPr();
    const res = await record(ownerToken, constraintVerdict(SHORT_SHA));
    expect(res.status).toBe(200);
    expect(await evidenceHeads()).toEqual([FULL_SHA]);
    expect(await humanVerdictAttached()).toBe(true);
  });

  it('stores the full SHA for an uppercase abbreviated constraint verdict', async () => {
    await insertPr();
    const res = await record(ownerToken, constraintVerdict(UPPER_SHORT_SHA));
    expect(res.status).toBe(200);
    expect(await evidenceHeads()).toEqual([FULL_SHA]);
    expect(await humanVerdictAttached()).toBe(true);
  });

  it('stores the full lowercase SHA for an uppercase full constraint verdict', async () => {
    await insertPr();
    const res = await record(ownerToken, constraintVerdict(UPPER_FULL_SHA));
    expect(res.status).toBe(200);
    expect(await evidenceHeads()).toEqual([FULL_SHA]);
    expect(await humanVerdictAttached()).toBe(true);
  });

  it('resolves an abbreviated SHA on an outcome verdict', async () => {
    const res = await record(ownerToken, {
      target_type: 'outcome',
      target_id: 'O-1',
      github_repo_id: REPO_ID,
      head_sha: SHORT_SHA,
      kind: 'owner_review',
      uri: 'https://example.test/outcome/short',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(res.status).toBe(200);
    expect(await evidenceHeads()).toEqual([FULL_SHA]);
  });

  it('resolves an abbreviated SHA on a decision verdict without watch paths', async () => {
    const res = await record(ownerToken, decisionVerdict(SHORT_SHA));
    expect(res.status).toBe(200);
    expect(await evidenceHeads()).toEqual([FULL_SHA]);
  });

  it('resolves an abbreviated SHA on a contender verdict', async () => {
    const res = await record(ownerToken, {
      target_type: 'contender',
      target_id: `${pathlessDecisionId}:opt-1`,
      github_repo_id: REPO_ID,
      head_sha: SHORT_SHA,
      kind: 'owner_review',
      uri: 'https://example.test/contender/short',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(res.status).toBe(200);
    expect(await evidenceHeads()).toEqual([FULL_SHA]);
  });

  it('rejects branch names and non-hex SHAs on a decision without watch paths, writing no row', async () => {
    for (const bad of ['main', 'feat/auth', 'not-a-sha!']) {
      const res = await record(ownerToken, decisionVerdict(bad));
      expect(res.status).toBe(422);
      expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
    }
    expect(await evidenceHeads()).toEqual([]);
  });

  it('rejects a human verdict carrying a head_sha without github_repo_id, writing no row', async () => {
    const res = await record(ownerToken, {
      ...decisionVerdict(SHORT_SHA),
      github_repo_id: undefined,
    });
    expect(res.status).toBe(422);
    expect((res.body as { error: string }).error).toBe('VALIDATION_ERROR');
    expect(await evidenceHeads()).toEqual([]);
  });

  it('rejects an unknown commit on a decision without watch paths, writing no row', async () => {
    const res = await record(ownerToken, decisionVerdict('abcdef0'));
    expect(res.status).toBe(422);
    expect((res.body as { error: string }).error).toBe('SHA_MISMATCH');
    expect(await evidenceHeads()).toEqual([]);
  });

  it('rejects a resolved commit that does not start with the supplied SHA, writing no row', async () => {
    const res = await record(ownerToken, decisionVerdict('deadbeef'));
    expect(res.status).toBe(422);
    expect((res.body as { error: string }).error).toBe('SHA_MISMATCH');
    expect(await evidenceHeads()).toEqual([]);
  });

  it('fails closed when GitHub resolution is unavailable for a human verdict, writing no row', async () => {
    github.failResolveRef = true;
    const res = await record(ownerToken, decisionVerdict(SHORT_SHA));
    expect(res.status).toBe(503);
    expect((res.body as { error: string }).error).toBe('SERVICE_UNAVAILABLE');
    expect(await evidenceHeads()).toEqual([]);
  });

  it('still requires null repo and SHA for pathless constraint verdicts', async () => {
    const withSha = await record(ownerToken, {
      target_type: 'constraint',
      target_id: 'C-PATHLESS',
      github_repo_id: REPO_ID,
      head_sha: FULL_SHA,
      kind: 'owner_review',
      uri: 'https://example.test/pathless/with-sha',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(withSha.status).toBe(422);
    expect(await evidenceHeads()).toEqual([]);

    const withoutSha = await record(ownerToken, {
      target_type: 'constraint',
      target_id: 'C-PATHLESS',
      kind: 'owner_review',
      uri: 'https://example.test/pathless/without-sha',
      result: 'pass',
      tier: 'real_surface_verdict',
    });
    expect(withoutSha.status).toBe(200);
    expect(await evidenceHeads()).toEqual([null]);
  });

  it('leaves agent_harness evidence verbatim, including without GitHub resolution', async () => {
    const decision = await record(ownerToken, {
      ...decisionVerdict('main'),
      tier: 'agent_harness',
    });
    expect(decision.status).toBe(200);

    github.failResolveRef = true;
    const constraint = await record(ownerToken, {
      ...constraintVerdict(SHORT_SHA),
      tier: 'agent_harness',
      review_surface: undefined,
    });
    expect(constraint.status).toBe(200);
    expect(await evidenceHeads()).toEqual(['main', SHORT_SHA]);
  });

  it('keeps role and closer_scope error codes ahead of SHA validation', async () => {
    const worker = await record(workerToken, decisionVerdict('main'));
    expect(worker.status).toBe(403);
    expect((worker.body as { error: string }).error).toBe('FORBIDDEN_ROLE');

    const closer = await record(closerToken, decisionVerdict('main'));
    expect(closer.status).toBe(403);
    expect((closer.body as { error: string }).error).toBe('FORBIDDEN_SCOPE');

    expect(await evidenceHeads()).toEqual([]);
  });
});
