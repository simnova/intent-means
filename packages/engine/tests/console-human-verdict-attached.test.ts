import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 11;
const OTHER_REPO_ID = 12;
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLD_HEAD_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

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

type VerdictInput = {
  targetType?: string;
  targetId: string;
  result?: string;
  githubRepoId?: number | null;
  headSha?: string | null;
  definitionSha256?: string | null;
  reviewSurface?: string | null;
  tier?: string;
};

describe('console human_verdict_attached covers touched constraints', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let projectId: string;
  let ownerPrincipalId: string;
  let definitionById: Record<string, string>;
  let outcomeDefinitionSha256: string;
  let evidenceCounter = 0;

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
    github.seedRepo({
      id: OTHER_REPO_ID,
      full_name: 'simnova/other',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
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
    const createdBody = created.body as { project_id: string; token: string };
    projectId = createdBody.project_id;
    ownerToken = createdBody.token;

    for (const repoId of [REPO_ID, OTHER_REPO_ID]) {
      const registered = await handleHttpTool(
        runtime,
        'register_repo',
        { github_repo_id: repoId, installation_id: 22, github_oauth_token: 'oauth-owner' },
        auth(ownerToken),
      );
      expect(registered.status).toBe(200);
    }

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
            id: 'C-2',
            invariant: 'Billing remains reviewed',
            watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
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
        forbidden: ['no secrets in git'],
        unlocked: ['spike login'],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);

    const principals = await runtime.db.query<{ id: string }>(
      `SELECT id FROM principals WHERE project_id = $1 AND role = 'owner' LIMIT 1`,
      [projectId],
    );
    ownerPrincipalId = principals[0]!.id;

    const intentRows = await runtime.db.query<{
      outcomes: Array<{ id: string; definition_sha256: string }>;
      constraints: Array<{ id: string; definition_sha256: string }>;
    }>(
      `SELECT outcomes, constraints FROM intent_versions WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
      [projectId],
    );
    outcomeDefinitionSha256 = intentRows[0]!.outcomes[0]!.definition_sha256;
    definitionById = Object.fromEntries(
      intentRows[0]!.constraints.map((constraint) => [constraint.id, constraint.definition_sha256]),
    );
    expect(definitionById['C-1']).toBeTruthy();
    expect(definitionById['C-2']).toBeTruthy();
    expect(definitionById['C-PATHLESS']).toBeTruthy();
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  beforeEach(async () => {
    await runtime.db.query(`DELETE FROM evidence WHERE project_id = $1`, [projectId]);
    await runtime.db.query(`DELETE FROM pr_evaluations WHERE project_id = $1`, [projectId]);
  });

  async function insertPr(touched: string[]): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status,
         touched_constraints, details, needs_eval
       ) VALUES ($1, 1, $2, $1, $3, 'feat/test', 'main', 1, 1, 'open', 'ok', 'pending', $4::jsonb, $5::jsonb, false)`,
      [
        REPO_ID,
        projectId,
        HEAD_SHA,
        JSON.stringify(touched),
        JSON.stringify({ changed_files: [{ path: 'packages/auth/login.ts' }] }),
      ],
    );
  }

  async function insertVerdict(input: VerdictInput): Promise<void> {
    evidenceCounter += 1;
    const targetType = input.targetType ?? 'constraint';
    const defaultDefinition =
      targetType === 'outcome' ? outcomeDefinitionSha256 : definitionById[input.targetId];
    const definitionSha256 =
      input.definitionSha256 !== undefined ? input.definitionSha256 : (defaultDefinition ?? null);
    const githubRepoId =
      input.githubRepoId !== undefined
        ? input.githubRepoId
        : targetType === 'constraint' && input.targetId === 'C-PATHLESS'
          ? null
          : REPO_ID;
    const headSha =
      input.headSha !== undefined
        ? input.headSha
        : targetType === 'constraint' && input.targetId === 'C-PATHLESS'
          ? null
          : HEAD_SHA;
    await runtime.db.query(
      `INSERT INTO evidence (
         project_id, id, definition_sha256, github_repo_id, head_sha,
         target_type, target_id, tier, kind, uri, result, actor_id, review_surface
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'owner_review', $9, $10, $11, $12)`,
      [
        projectId,
        `ev_human_verdict_${evidenceCounter}`,
        definitionSha256,
        githubRepoId,
        headSha,
        targetType,
        input.targetId,
        input.tier ?? 'real_surface_verdict',
        `https://example.test/verdict/${evidenceCounter}`,
        input.result ?? 'pass',
        ownerPrincipalId,
        input.reviewSurface !== undefined ? input.reviewSurface : 'web_reviewed',
      ],
    );
  }

  async function humanVerdictAttached(): Promise<boolean> {
    const res = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(res.status).toBe(200);
    const body = res.body as {
      pull_requests: Array<{ human_verdict_attached: boolean }>;
    };
    expect(body.pull_requests).toHaveLength(1);
    return body.pull_requests[0]!.human_verdict_attached;
  }

  it('is false for an outcome-only pass', async () => {
    await insertPr(['C-1']);
    await insertVerdict({ targetType: 'outcome', targetId: 'O-1', result: 'pass' });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it('is false when only one of two touched constraints passed', async () => {
    await insertPr(['C-1', 'C-2']);
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it('is true when both touched constraints passed', async () => {
    await insertPr(['C-1', 'C-2']);
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    await insertVerdict({ targetId: 'C-2', result: 'pass' });
    expect(await humanVerdictAttached()).toBe(true);
  });

  it('is false when a pass is followed by a fail on the same head', async () => {
    await insertPr(['C-1']);
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    await insertVerdict({ targetId: 'C-1', result: 'fail' });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it.each([
    ['fail', 'headset_worn'],
    ['partial', null],
  ] as const)(
    'clears proof after %s on %s until a qualifying pass',
    async (result, reviewSurface) => {
      await insertPr(['C-1']);
      const pass = { targetId: 'C-1', result: 'pass' };
      await insertVerdict(pass);
      await insertVerdict({ ...pass, reviewSurface });
      expect(await humanVerdictAttached()).toBe(true);
      await insertVerdict({ ...pass, result, reviewSurface });
      expect(await humanVerdictAttached()).toBe(false);
      await insertVerdict({ ...pass, reviewSurface });
      expect(await humanVerdictAttached()).toBe(false);
      await insertVerdict(pass);
      expect(await humanVerdictAttached()).toBe(true);
    },
  );

  it('is true when a fail is followed by a pass on the same head', async () => {
    await insertPr(['C-1']);
    await insertVerdict({ targetId: 'C-1', result: 'fail' });
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    expect(await humanVerdictAttached()).toBe(true);
  });

  it('is false for a pass on an old head', async () => {
    await insertPr(['C-1']);
    await insertVerdict({ targetId: 'C-1', result: 'pass', headSha: OLD_HEAD_SHA });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it('is false for a pass from another repo', async () => {
    await insertPr(['C-1']);
    await insertVerdict({ targetId: 'C-1', result: 'pass', githubRepoId: OTHER_REPO_ID });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it('is false for a pass against a changed constraint definition', async () => {
    await insertPr(['C-1']);
    await insertVerdict({
      targetId: 'C-1',
      result: 'pass',
      definitionSha256: 'changed-definition-sha256',
    });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it('is false when the PR touches no constraints', async () => {
    await insertPr([]);
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it('is false when only pathless constraints are touched and passed', async () => {
    await insertPr(['C-PATHLESS']);
    await insertVerdict({ targetId: 'C-PATHLESS', result: 'pass' });
    expect(await humanVerdictAttached()).toBe(false);
  });

  it('requires pathless touched constraints to pass alongside a SHA-pinned pass', async () => {
    await insertPr(['C-1', 'C-PATHLESS']);
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    await insertVerdict({ targetId: 'C-PATHLESS', result: 'fail' });
    expect(await humanVerdictAttached()).toBe(false);

    await runtime.db.query(`DELETE FROM evidence WHERE project_id = $1`, [projectId]);
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    await insertVerdict({ targetId: 'C-PATHLESS', result: 'pass' });
    expect(await humanVerdictAttached()).toBe(true);
  });

  it('ignores a trailing info verdict when finding the latest verdict', async () => {
    await insertPr(['C-1']);
    await insertVerdict({ targetId: 'C-1', result: 'pass' });
    await insertVerdict({ targetId: 'C-1', result: 'info' });
    expect(await humanVerdictAttached()).toBe(true);
  });

  it('is false when the latest pass does not satisfy the review surface', async () => {
    await insertPr(['C-1']);
    await insertVerdict({ targetId: 'C-1', result: 'pass', reviewSurface: 'automated' });
    expect(await humanVerdictAttached()).toBe(false);
  });
});
