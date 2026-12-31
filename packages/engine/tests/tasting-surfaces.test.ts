import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [
    { id: 'alpha', accepted_kinds: ['alpha_review'], metrics_schema: ['summary'] },
    { id: 'beta', accepted_kinds: ['beta_review'], metrics_schema: ['summary'] },
  ],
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
    max_pending_prs_per_surface: 2,
  },
};

type Contender = {
  id: string;
  label: string;
  github_repo_id: number;
  ref: string;
  ref_verified: boolean;
  launch_handle?: string | null;
};
type MergeGroupView = {
  github_repo_id: number;
  head_sha: string;
  proof_status: string | null;
};
type SurfaceView = {
  id: string;
  decisions: Array<{ id: string }>;
  pending_prs: Array<{ pr_number: number }>;
  total_pending_prs: number;
  pending_merge_groups: MergeGroupView[];
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('get_tasting_flight surfaces pending PRs by touched constraint surface', () => {
  let runtime: Runtime;
  let projectId: string;
  let ownerToken: string;
  let closerToken: string;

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
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Tasting', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    ownerToken = (created.body as { token: string }).token;
    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = String(projects[0]?.id);

    const closer = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-ALPHA-1'], surfaces: ['alpha'] },
      },
      auth(ownerToken),
    );
    expect(closer.status).toBe(200);
    closerToken = (closer.body as { token: string }).token;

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
            id: 'C-ALPHA-1',
            invariant: 'Alpha reviewed',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'alpha',
            blocks_merge: true,
            status: 'active',
          },
          {
            id: 'C-ALPHA-2',
            invariant: 'Alpha second constraint',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'alpha',
            blocks_merge: true,
            status: 'active',
          },
          {
            id: 'C-BETA-1',
            invariant: 'Beta reviewed',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'beta',
            blocks_merge: true,
            status: 'active',
          },
          {
            id: 'C-FREE',
            invariant: 'No review surface',
            watch_paths: [],
            surface: null,
            blocks_merge: false,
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

  async function insertPr(
    prNumber: number,
    options: { branch?: string; touched?: string[] } = {},
  ): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status,
         touched_constraints, needs_eval, created_at
       ) VALUES ($1, $2, $3, $1, $4, $5, 'main', 42, 42, 'open', 'ok', 'pending', $6::jsonb, false, $7)`,
      [
        11,
        prNumber,
        projectId,
        String(prNumber).padStart(40, '0'),
        options.branch ?? `feat-${prNumber}`,
        JSON.stringify(options.touched ?? []),
        `2026-01-01T00:00:${String(prNumber).padStart(2, '0')}Z`,
      ],
    );
  }

  async function insertMergeGroup(
    seed: number,
    options: { touched?: string[]; proofStatus?: string | null; needsEval?: boolean } = {},
  ): Promise<string> {
    const headSha = String(seed).padStart(40, '0');
    await runtime.db.query(
      `INSERT INTO merge_group_evaluations (
         github_repo_id, head_sha, project_id, base_branch, proof_status, touched_constraints, needs_eval
       ) VALUES ($1, $2, $3, 'main', $4, $5::jsonb, $6)`,
      [
        11,
        headSha,
        projectId,
        options.proofStatus === undefined ? 'pending' : options.proofStatus,
        JSON.stringify(options.touched ?? []),
        options.needsEval ?? false,
      ],
    );
    return headSha;
  }

  async function insertDecision(
    id: string,
    surface: string,
    constraintIds: string[],
    contenders?: Contender[],
  ): Promise<void> {
    await runtime.db.query(
      `INSERT INTO decisions (project_id, id, outcome_id, surface, constraint_ids, status, question, contenders)
       VALUES ($1, $2, 'O-1', $3, $4::jsonb, 'awaiting_real_surface', 'Which?', $5::jsonb)`,
      [
        projectId,
        id,
        surface,
        JSON.stringify(constraintIds),
        JSON.stringify(
          contenders ?? [
            { id: `${id}:opt-1`, label: 'A', github_repo_id: 11, ref: 'opt-1', ref_verified: true },
          ],
        ),
      ],
    );
  }

  async function tastingSurfaces(
    token: string,
    body: Record<string, unknown> = {},
  ): Promise<SurfaceView[]> {
    const res = await handleHttpTool(runtime, 'get_tasting_flight', body, auth(token));
    expect(res.status).toBe(200);
    return (res.body as { surfaces: SurfaceView[] }).surfaces;
  }

  function byId(surfaces: SurfaceView[]): Record<string, SurfaceView> {
    return Object.fromEntries(surfaces.map((surface) => [surface.id, surface]));
  }

  const prNumbers = (surface: SurfaceView): number[] =>
    surface.pending_prs.map((pr) => pr.pr_number);

  const mergeGroupShas = (surface: SurfaceView): string[] =>
    surface.pending_merge_groups.map((group) => group.head_sha);

  it('shows each PR only on its own surface when there are no decisions', async () => {
    await insertPr(1, { touched: ['C-ALPHA-1'] });
    await insertPr(2, { touched: ['C-BETA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(prNumbers(views.alpha!)).toEqual([1]);
    expect(views.alpha!.total_pending_prs).toBe(1);
    expect(views.alpha!.decisions).toEqual([]);
    expect(prNumbers(views.beta!)).toEqual([2]);
    expect(views.beta!.total_pending_prs).toBe(1);
    expect(views.beta!.decisions).toEqual([]);

    const filtered = await tastingSurfaces(ownerToken, { surface: 'beta' });
    expect(filtered.map((surface) => surface.id)).toEqual(['beta']);
    expect(prNumbers(filtered[0]!)).toEqual([2]);
  });

  it('shows a PR touching both surfaces on both, and an alpha-only PR on alpha only', async () => {
    await insertPr(1, { touched: ['C-ALPHA-1', 'C-BETA-1'] });
    await insertPr(2, { touched: ['C-ALPHA-2'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(prNumbers(views.alpha!)).toEqual([1, 2]);
    expect(views.alpha!.total_pending_prs).toBe(2);
    expect(prNumbers(views.beta!)).toEqual([1]);
    expect(views.beta!.total_pending_prs).toBe(1);
  });

  it('shows a PR touching a constraint not named by the open decision on that constraint surface', async () => {
    await insertDecision('D-ALPHA', 'alpha', ['C-ALPHA-1']);
    await insertPr(1, { touched: ['C-ALPHA-2'] });
    await insertPr(2, { touched: ['C-BETA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(views.alpha!.decisions.map((decision) => decision.id)).toEqual(['D-ALPHA']);
    expect(prNumbers(views.alpha!)).toEqual([1]);
    expect(prNumbers(views.beta!)).toEqual([2]);
    expect(views.beta!.decisions).toEqual([]);
  });

  it('falls back to the contender branch surface for a PR with no surface-bound touched constraint', async () => {
    await insertDecision(
      'D-BETA',
      'beta',
      ['C-BETA-1'],
      [
        {
          id: 'D-BETA:opt-1',
          label: 'A',
          github_repo_id: 11,
          ref: 'feat-beta',
          ref_verified: true,
        },
      ],
    );
    await insertPr(1, { branch: 'feat-beta', touched: [] });
    await insertPr(2, { branch: 'feat-other', touched: ['C-FREE'] });
    // A surface-bound touched constraint wins over the contender-branch match.
    await insertPr(3, { branch: 'feat-beta', touched: ['C-ALPHA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(prNumbers(views.beta!)).toEqual([1, 2]);
    expect(prNumbers(views.alpha!)).toEqual([2, 3]);
    expect(views.alpha!.total_pending_prs).toBe(2);
    expect(views.beta!.total_pending_prs).toBe(2);
  });

  it('shows an unconstrained PR on every returned surface so it is not lost', async () => {
    await insertPr(1, { touched: [] });
    await insertPr(2, { touched: ['C-FREE'] });
    await insertPr(3, { touched: ['C-UNKNOWN'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(views.alpha!.total_pending_prs).toBe(3);
    expect(views.beta!.total_pending_prs).toBe(3);
    // The attention-budget cap (2) truncates identically on both surfaces.
    expect(prNumbers(views.alpha!)).toEqual([1, 2]);
    expect(prNumbers(views.beta!)).toEqual([1, 2]);
  });

  it('counts total_pending_prs before the attention-budget cap', async () => {
    await insertPr(1, { touched: ['C-ALPHA-1'] });
    await insertPr(2, { touched: ['C-ALPHA-1'] });
    await insertPr(3, { touched: ['C-ALPHA-2'] });
    await insertPr(4, { touched: ['C-BETA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(prNumbers(views.alpha!)).toEqual([1, 2]);
    expect(views.alpha!.total_pending_prs).toBe(3);
    expect(prNumbers(views.beta!)).toEqual([4]);
    expect(views.beta!.total_pending_prs).toBe(1);
  });

  it('scopes a delegated closer to their surface', async () => {
    await insertPr(1, { touched: ['C-ALPHA-1'] });
    await insertPr(2, { touched: ['C-BETA-1'] });
    await insertPr(3, { touched: [] });

    const scoped = await tastingSurfaces(closerToken, { surface: 'alpha' });
    expect(scoped.map((surface) => surface.id)).toEqual(['alpha']);
    expect(prNumbers(scoped[0]!)).toEqual([1, 3]);
    expect(scoped[0]!.total_pending_prs).toBe(2);

    const outOfScope = await handleHttpTool(
      runtime,
      'get_tasting_flight',
      { surface: 'beta' },
      auth(closerToken),
    );
    expect(outOfScope.status).toBe(403);
    expect((outOfScope.body as { error: string }).error).toBe('FORBIDDEN_SCOPE');

    const unfiltered = await handleHttpTool(runtime, 'get_tasting_flight', {}, auth(closerToken));
    expect(unfiltered.status).toBe(403);
    expect((unfiltered.body as { error: string }).error).toBe('FORBIDDEN_SCOPE');
  });

  it('shows an evaluated merge group only on its touched constraint surface', async () => {
    const betaSha = await insertMergeGroup(1, { touched: ['C-BETA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(mergeGroupShas(views.alpha!)).toEqual([]);
    expect(mergeGroupShas(views.beta!)).toEqual([betaSha]);
    expect(views.beta!.pending_merge_groups[0]).toEqual({
      github_repo_id: 11,
      head_sha: betaSha,
      proof_status: 'pending',
    });

    const scoped = await tastingSurfaces(closerToken, { surface: 'alpha' });
    expect(scoped.map((surface) => surface.id)).toEqual(['alpha']);
    expect(mergeGroupShas(scoped[0]!)).toEqual([]);
  });

  it('shows a merge group touching both surfaces on both', async () => {
    const sha = await insertMergeGroup(1, { touched: ['C-ALPHA-1', 'C-BETA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(mergeGroupShas(views.alpha!)).toEqual([sha]);
    expect(mergeGroupShas(views.beta!)).toEqual([sha]);
  });

  it('shows an unevaluated merge group on every returned surface', async () => {
    const nullProofSha = await insertMergeGroup(1, {
      touched: ['C-BETA-1'],
      proofStatus: null,
    });
    const needsEvalSha = await insertMergeGroup(2, {
      touched: ['C-BETA-1'],
      needsEval: true,
    });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(mergeGroupShas(views.alpha!)).toEqual([nullProofSha, needsEvalSha]);
    expect(mergeGroupShas(views.beta!)).toEqual([nullProofSha, needsEvalSha]);
  });

  it('shows a merge group with no surface-bound touched constraint and no matching decision on every surface', async () => {
    const freeSha = await insertMergeGroup(1, { touched: ['C-FREE'] });
    const unknownSha = await insertMergeGroup(2, { touched: ['C-UNKNOWN'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(mergeGroupShas(views.alpha!)).toEqual([freeSha, unknownSha]);
    expect(mergeGroupShas(views.beta!)).toEqual([freeSha, unknownSha]);
  });

  it('shows a merge group on the surface of an awaiting decision sharing a touched constraint', async () => {
    await insertDecision('D-BETA', 'beta', ['C-ALPHA-1']);
    const sha = await insertMergeGroup(1, { touched: ['C-ALPHA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(mergeGroupShas(views.alpha!)).toEqual([sha]);
    expect(mergeGroupShas(views.beta!)).toEqual([sha]);
  });

  it('shows a merge group on the surface of an awaiting decision with no constraint_ids', async () => {
    await insertDecision('D-BETA', 'beta', []);
    const sha = await insertMergeGroup(1, { touched: ['C-ALPHA-1'] });

    const views = byId(await tastingSurfaces(ownerToken));
    expect(mergeGroupShas(views.alpha!)).toEqual([sha]);
    expect(mergeGroupShas(views.beta!)).toEqual([sha]);
  });
});

describe('get_tasting_flight contender trade-off cards', () => {
  let runtime: Runtime;
  let projectId: string;
  let ownerToken: string;
  let ownerPrincipalId: string;

  const METRIC_PROFILE = {
    ...DEFAULT_PROFILE,
    surfaces: [
      {
        id: 'alpha',
        accepted_kinds: ['alpha_review'],
        metrics_schema: ['latency_ms', 'cost_usd', 'accuracy'],
      },
    ],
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
      max_pending_prs_per_surface: 2,
    },
  };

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
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Tasting', profile: METRIC_PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    ownerToken = (created.body as { token: string }).token;
    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = String(projects[0]?.id);
    const principals = await runtime.db.query<{ id: string }>(
      `SELECT id FROM principals WHERE project_id = $1 AND role = 'owner'`,
      [projectId],
    );
    ownerPrincipalId = principals[0]!.id;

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
            id: 'C-ALPHA-1',
            invariant: 'Alpha reviewed',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'alpha',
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

  async function insertDecision(contenders: Contender[]): Promise<void> {
    await runtime.db.query(
      `INSERT INTO decisions (project_id, id, outcome_id, surface, constraint_ids, status, question, contenders)
       VALUES ($1, 'D-1', 'O-1', 'alpha', $2::jsonb, 'awaiting_real_surface', 'Which?', $3::jsonb)`,
      [projectId, JSON.stringify(['C-ALPHA-1']), JSON.stringify(contenders)],
    );
  }

  let evidenceSeq = 0;
  async function insertEvidence(input: {
    contenderId: string;
    headSha: string | null;
    metrics: Record<string, unknown>;
  }): Promise<void> {
    evidenceSeq += 1;
    await runtime.db.query(
      `INSERT INTO evidence (
         project_id, id, github_repo_id, head_sha,
         target_type, target_id, tier, kind, uri, result, actor_id, metrics
       ) VALUES ($1, $2, $3, $4, 'contender', $5, 'agent_harness', 'measure', $6, 'info', $7, $8::jsonb)`,
      [
        projectId,
        `ev_${evidenceSeq}`,
        11,
        input.headSha,
        input.contenderId,
        `https://example.test/evidence/${evidenceSeq}`,
        ownerPrincipalId,
        JSON.stringify(input.metrics),
      ],
    );
  }

  type TradeoffCard = { key: string; value: unknown }[];
  type ContenderCard = {
    contender_id: string;
    label: string;
    launch_handle: string | null;
    head_sha: string | null;
    tradeoff_card: TradeoffCard;
  };
  type DecisionView = {
    launch_handle: string | null;
    tradeoff_card: TradeoffCard;
    contender_cards: ContenderCard[];
  };

  async function flight(): Promise<DecisionView> {
    const res = await handleHttpTool(runtime, 'get_tasting_flight', {}, auth(ownerToken));
    expect(res.status).toBe(200);
    const surfaces = (res.body as { surfaces: Array<{ decisions: DecisionView[] }> }).surfaces;
    return surfaces[0]!.decisions[0]!;
  }

  it('gives each contender its own card and keeps top-level on the first contender', async () => {
    await insertDecision([
      {
        id: 'D-1:opt-1',
        label: 'Option 1',
        github_repo_id: 11,
        ref: 'opt-1',
        ref_verified: true,
        launch_handle: 'https://preview/1',
      },
      {
        id: 'D-1:opt-2',
        label: 'Option 2',
        github_repo_id: 11,
        ref: 'opt-2',
        ref_verified: true,
        launch_handle: 'https://preview/2',
      },
    ]);
    // opt-1 measured first, opt-2 measured last
    await insertEvidence({
      contenderId: 'D-1:opt-1',
      headSha: '1111111111111111111111111111111111111111',
      metrics: { latency_ms: 120, cost_usd: 0.5, accuracy: 0.91 },
    });
    await insertEvidence({
      contenderId: 'D-1:opt-2',
      headSha: '2222222222222222222222222222222222222222',
      metrics: { latency_ms: 80, cost_usd: 0.9, accuracy: 0.95 },
    });

    const decision = await flight();
    expect(decision.contender_cards).toHaveLength(2);

    expect(decision.contender_cards[0]!).toEqual({
      contender_id: 'D-1:opt-1',
      label: 'Option 1',
      launch_handle: 'https://preview/1',
      head_sha: '1111111111111111111111111111111111111111',
      tradeoff_card: [
        { key: 'latency_ms', value: 120 },
        { key: 'cost_usd', value: 0.5 },
        { key: 'accuracy', value: 0.91 },
      ],
    });
    expect(decision.contender_cards[1]!).toEqual({
      contender_id: 'D-1:opt-2',
      label: 'Option 2',
      launch_handle: 'https://preview/2',
      head_sha: '2222222222222222222222222222222222222222',
      tradeoff_card: [
        { key: 'latency_ms', value: 80 },
        { key: 'cost_usd', value: 0.9 },
        { key: 'accuracy', value: 0.95 },
      ],
    });

    // top-level describes the first contender
    expect(decision.launch_handle).toBe('https://preview/1');
    expect(decision.tradeoff_card).toEqual(decision.contender_cards[0]!.tradeoff_card);
  });

  it('does not blank earlier numbers when a newer contender row has no displayed metrics', async () => {
    await insertDecision([
      {
        id: 'D-1:opt-1',
        label: 'Option 1',
        github_repo_id: 11,
        ref: 'opt-1',
        ref_verified: true,
        launch_handle: 'https://preview/1',
      },
    ]);
    await insertEvidence({
      contenderId: 'D-1:opt-1',
      headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      metrics: { latency_ms: 120, cost_usd: 0.5, accuracy: 0.91 },
    });
    // newer row (e.g. human verdict / note) without displayed metric keys
    await insertEvidence({
      contenderId: 'D-1:opt-1',
      headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      metrics: { note: 'looks good' },
    });

    const decision = await flight();
    expect(decision.contender_cards[0]!.head_sha).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(decision.contender_cards[0]!.tradeoff_card).toEqual([
      { key: 'latency_ms', value: 120 },
      { key: 'cost_usd', value: 0.5 },
      { key: 'accuracy', value: 0.91 },
    ]);
  });

  it('returns null values for a contender with no evidence, not its rival numbers', async () => {
    await insertDecision([
      {
        id: 'D-1:opt-1',
        label: 'Option 1',
        github_repo_id: 11,
        ref: 'opt-1',
        ref_verified: true,
        launch_handle: 'https://preview/1',
      },
      {
        id: 'D-1:opt-2',
        label: 'Option 2',
        github_repo_id: 11,
        ref: 'opt-2',
        ref_verified: true,
        launch_handle: 'https://preview/2',
      },
    ]);
    await insertEvidence({
      contenderId: 'D-1:opt-2',
      headSha: '2222222222222222222222222222222222222222',
      metrics: { latency_ms: 80, cost_usd: 0.9, accuracy: 0.95 },
    });
    // opt-1 has no evidence

    const decision = await flight();
    expect(decision.contender_cards[0]!).toEqual({
      contender_id: 'D-1:opt-1',
      label: 'Option 1',
      launch_handle: 'https://preview/1',
      head_sha: null,
      tradeoff_card: [
        { key: 'latency_ms', value: null },
        { key: 'cost_usd', value: null },
        { key: 'accuracy', value: null },
      ],
    });
    // opt-2 keeps its own numbers
    expect(decision.contender_cards[1]!.head_sha).toBe('2222222222222222222222222222222222222222');
    expect(decision.contender_cards[1]!.tradeoff_card[0]!).toEqual({
      key: 'latency_ms',
      value: 80,
    });

    // top-level describes first contender (opt-1) even when it has no evidence
    expect(decision.launch_handle).toBe('https://preview/1');
    expect(decision.tradeoff_card).toEqual(decision.contender_cards[0]!.tradeoff_card);
  });
});
