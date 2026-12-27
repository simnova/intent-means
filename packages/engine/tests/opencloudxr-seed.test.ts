import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleWebhook,
  OPENCLINXR_PROJECT_ID,
  OPENCLOUDXR_PROJECT_ID,
  OPENCLOUDXR_SEED_KEY,
  OPENCLOUDXR_SEED_VERSION,
  type Runtime,
  seedDevConsole,
  seedOpenCloudXrModel,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BEFORE = '1111111111111111111111111111111111111111';
const AFTER = '2222222222222222222222222222222222222222';
const REPO_ID = 1485145991;

type WatchPath = { github_repo_id: number; prefix: string };
type Constraint = {
  id: string;
  status: string;
  blocks_merge: boolean;
  surface: string | null;
  watch_paths: WatchPath[];
};
type Profile = {
  surfaces: Array<{ id: string; accepted_kinds: string[]; metrics_schema: string[] }>;
};
type Contender = {
  id: string;
  label: string;
  github_repo_id: number;
  ref: string;
  launch_handle?: string;
};
type Decision = {
  id: string;
  status: string;
  surface: string;
  verdict: unknown;
  provisional_contender_id: string | null;
  contenders: Contender[];
};

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

function parseJson(value: unknown): unknown {
  if (typeof value === 'string') {
    return JSON.parse(value) as unknown;
  }
  return value;
}

function normalized(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key: string, entry: unknown) =>
      typeof entry === 'bigint' ? entry.toString() : entry,
    ),
  ) as unknown;
}

describe('OpenCloudXR standalone seed', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
      directPushRetryMs: 0,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('seeds a fresh database with project, trunk-direct repo, constraints, contexts, and decisions', async () => {
    const result = await seedOpenCloudXrModel(runtime);
    expect(result).toEqual({
      project_id: OPENCLOUDXR_PROJECT_ID,
      seeded: true,
      repo_registration: 'active',
    });

    const projects = await runtime.db.query<{
      id: string;
      name: string;
      intent_version: number;
      branch_claims_enabled: boolean;
      related_project_ids: unknown;
      profile: unknown;
    }>(`SELECT * FROM projects WHERE id = $1`, [OPENCLOUDXR_PROJECT_ID]);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.name).toBe('OpenCloudXR');
    expect(Number(projects[0]?.intent_version)).toBe(1);
    expect(projects[0]?.branch_claims_enabled).toBe(false);
    expect(parseJson(projects[0]?.related_project_ids)).toEqual(['prj_openclinxr']);
    const profile = parseJson(projects[0]?.profile) as Profile;
    expect(profile.surfaces.map((surface) => surface.id)).toEqual([
      'offline-suite',
      'mac-gpu-bench',
      'quest-headset',
    ]);
    expect(profile.surfaces[0]?.accepted_kinds).toEqual(
      expect.arrayContaining(['unit_test', 'make_test', 'golden_vector']),
    );
    expect(profile.surfaces[1]?.accepted_kinds).toEqual(
      expect.arrayContaining(['encode_check', 'optical_benchmark', 'probe']),
    );
    expect(profile.surfaces[2]?.accepted_kinds).toEqual(
      expect.arrayContaining(['headset_session', 'worn_review']),
    );
    for (const surface of profile.surfaces) {
      expect(surface.metrics_schema.length).toBeGreaterThan(0);
    }

    const seed = await runtime.db.query<{ seed_key: string; version: number }>(
      `SELECT seed_key, version FROM self_model_seeds WHERE project_id = $1`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(seed[0]?.seed_key).toBe(OPENCLOUDXR_SEED_KEY);
    expect(Number(seed[0]?.version)).toBe(OPENCLOUDXR_SEED_VERSION);

    const repos = await runtime.db.query<{
      id: string;
      github_repo_id: number;
      installation_id: number;
      repo_full_name: string;
      default_branch: string;
      enforcement_status: string;
      workflow_mode: string;
      archived_at: unknown;
    }>(`SELECT * FROM project_repos WHERE project_id = $1`, [OPENCLOUDXR_PROJECT_ID]);
    expect(repos).toHaveLength(1);
    expect(repos[0]?.id).toBe('repo_prj_opencloudxr');
    expect(Number(repos[0]?.github_repo_id)).toBe(REPO_ID);
    expect(Number(repos[0]?.installation_id)).toBe(9001);
    expect(repos[0]?.repo_full_name).toBe('simnova/open-cloudxr');
    expect(repos[0]?.default_branch).toBe('main');
    expect(repos[0]?.enforcement_status).toBe('notify_only');
    expect(repos[0]?.workflow_mode).toBe('trunk_direct');
    expect(repos[0]?.archived_at).toBeNull();

    const principals = await runtime.db.query<{ id: string; role: string }>(
      `SELECT id, role FROM principals WHERE project_id = $1 ORDER BY id ASC`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(principals).toEqual([
      { id: 'own_patrick', role: 'owner' },
      { id: 'wrk_engineer', role: 'worker' },
    ]);
    const tokens = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tokens WHERE project_id = $1`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(Number(tokens[0]?.n)).toBe(0);

    const intent = await runtime.db.query<{ constraints: unknown; outcomes: unknown }>(
      `SELECT constraints, outcomes FROM intent_versions
       WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    const outcomes = parseJson(intent[0]?.outcomes) as Array<{ id: string }>;
    expect(outcomes.map((outcome) => outcome.id)).toEqual([
      'OUT-OCX-01',
      'OUT-OCX-02',
      'OUT-OCX-03',
      'OUT-OCX-04',
      'OUT-OCX-05',
    ]);
    const constraints = parseJson(intent[0]?.constraints) as Constraint[];
    expect(constraints.map((constraint) => constraint.id)).toEqual([
      'CON-OCX-01',
      'CON-OCX-02',
      'CON-OCX-03',
      'CON-OCX-04',
      'CON-OCX-05',
    ]);
    for (const constraint of constraints) {
      expect(constraint.status).toBe('active');
      expect(constraint.blocks_merge).toBe(true);
      expect(constraint.watch_paths.every((path) => path.github_repo_id === REPO_ID)).toBe(true);
    }
    expect(constraints[0]?.watch_paths.map((path) => path.prefix)).toEqual([
      'internal/encoder/shaders/',
      'internal/viewer/embed.go',
      'internal/viewer/web/',
      'internal/urlbridge/bridge.go',
      'internal/urlbridge/webxr_shim.js',
    ]);
    expect(constraints[1]?.watch_paths.map((path) => path.prefix)).toEqual([
      'internal/controller/feedback.go',
      'internal/controller/feedback_gaze.go',
      'internal/transport/wire.go',
      'internal/viewer/web/feedback.mjs',
      'internal/viewer/web/feedback_gaze.mjs',
      'internal/viewer/web/q72-wire.mjs',
    ]);
    expect(constraints[2]?.watch_paths.map((path) => path.prefix)).toEqual([
      'internal/encoder/shaders/foveated_bgra_nv12.metal',
      'internal/viewer/web/foveated-unwarp.mjs',
    ]);
    expect(constraints[3]?.watch_paths.map((path) => path.prefix)).toEqual([
      'internal/encoder/probe_darwin.m',
      'internal/encoder/probe_darwin.go',
    ]);
    expect(constraints[4]?.watch_paths.map((path) => path.prefix)).toEqual([
      'internal/encoder/dualvt.h',
      'internal/encoder/dualvt_darwin.m',
      'internal/encoder/encoder_darwin.go',
    ]);
    expect(
      constraints.some((constraint) =>
        constraint.watch_paths.some((path) => path.prefix === 'internal/transport/feedback.go'),
      ),
    ).toBe(false);

    const contexts = await runtime.db.query<{
      context_key: string;
      status: string;
      watch_paths: unknown;
    }>(
      `SELECT context_key, status, watch_paths FROM bounded_contexts
       WHERE project_id = $1 ORDER BY context_key ASC`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(contexts.map((context) => context.context_key)).toEqual([
      'clinical-exam-demo',
      'controller',
      'encoder',
      'transport',
      'viewer',
    ]);
    expect(contexts.every((context) => context.status === 'active')).toBe(true);
    const transport = contexts.find((context) => context.context_key === 'transport');
    expect(parseJson(transport?.watch_paths)).toEqual([
      'internal/transport/**',
      'internal/urlbridge/**',
    ]);

    const terms = await runtime.db.query<{ term_key: string }>(
      `SELECT term_key FROM glossary_terms WHERE project_id = $1 ORDER BY term_key ASC`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(terms.map((term) => term.term_key)).toEqual([
      'idr-fallback',
      'ltr-refresh',
      'mobius-foveation',
      'q72l-ack',
      'trunk-direct',
    ]);

    const decisions = await runtime.db.query<Decision>(
      `SELECT id, status, surface, verdict, provisional_contender_id, contenders
       FROM decisions WHERE project_id = $1 ORDER BY id ASC`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(decisions).toHaveLength(2);
    expect(decisions.map((decision) => decision.id)).toEqual(['D-1', 'D-2']);
    for (const decision of decisions) {
      expect(decision.status).toBe('awaiting_real_surface');
      expect(decision.verdict).toBeNull();
      expect(decision.provisional_contender_id).toBeNull();
    }
    const first = parseJson(decisions[0]?.contenders) as Contender[];
    expect(first.map((contender) => contender.label)).toEqual([
      '8-step Kimodo MLX live generation',
      'Prebuilt dynamic animation clips',
    ]);
    expect(first.map((contender) => contender.id)).toEqual(['D-1:opt-1', 'D-1:opt-2']);
    for (const contender of first) {
      expect(Number(contender.github_repo_id)).toBe(REPO_ID);
      expect(contender.ref).toBe('main');
      expect(contender.launch_handle).toBe('examples/clinical-exam-demo');
    }
    const second = parseJson(decisions[1]?.contenders) as Contender[];
    expect(second.map((contender) => contender.label)).toEqual([
      'HEVC LTR refresh with Q72L ACK loop',
      'IDR keyframe fallback',
    ]);
    for (const contender of second) {
      expect(Number(contender.github_repo_id)).toBe(REPO_ID);
      expect(contender.ref).toBe('main');
    }

    const evidence = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM evidence WHERE project_id = $1`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(Number(evidence[0]?.n)).toBe(0);
  });

  it('writes nothing on a second run and keeps owner edits', async () => {
    await seedOpenCloudXrModel(runtime);
    await runtime.db.query(`UPDATE projects SET name = $2 WHERE id = $1`, [
      OPENCLOUDXR_PROJECT_ID,
      'OpenCloudXR (owner edit)',
    ]);
    await runtime.db.query(
      `UPDATE bounded_contexts SET purpose = $3 WHERE project_id = $1 AND context_key = $2`,
      [OPENCLOUDXR_PROJECT_ID, 'encoder', 'Owner-edited encoder purpose'],
    );
    await runtime.db.query(
      `INSERT INTO evidence (
         project_id, id, target_type, target_id, tier, kind, uri, result, actor_id, summary,
         github_repo_id, head_sha, metrics, review_surface
       ) VALUES ($1, 'ev_owner_edit_1', 'outcome', 'OUT-OCX-01', 'agent_harness', 'unit_test',
         'owner-edit', 'pass', 'wrk_engineer', 'Owner edit recorded after seeding', $2, $3, '{}'::jsonb, 'automated')`,
      [OPENCLOUDXR_PROJECT_ID, REPO_ID, AFTER],
    );
    const before = await snapshotOpenCloudXr();

    const result = await seedOpenCloudXrModel(runtime);
    expect(result).toEqual({
      project_id: OPENCLOUDXR_PROJECT_ID,
      seeded: false,
      repo_registration: 'active',
    });
    expect(await snapshotOpenCloudXr()).toEqual(before);

    const projects = await runtime.db.query<{ name: string }>(
      `SELECT name FROM projects WHERE id = $1`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(projects[0]?.name).toBe('OpenCloudXR (owner edit)');
    const contexts = await runtime.db.query<{ purpose: string }>(
      `SELECT purpose FROM bounded_contexts WHERE project_id = $1 AND context_key = 'encoder'`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(contexts[0]?.purpose).toBe('Owner-edited encoder purpose');
    const intents = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM intent_versions WHERE project_id = $1`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(Number(intents[0]?.n)).toBe(1);
  });

  it('leaves prj_openclinxr untouched and reports held_by_other_project after seedDevConsole', async () => {
    await seedDevConsole(runtime);
    const before = await snapshotProject(OPENCLINXR_PROJECT_ID);

    const result = await seedOpenCloudXrModel(runtime);
    expect(result).toEqual({
      project_id: OPENCLOUDXR_PROJECT_ID,
      seeded: true,
      repo_registration: 'held_by_other_project',
    });
    expect(await snapshotProject(OPENCLINXR_PROJECT_ID)).toEqual(before);

    const repos = await runtime.db.query<{
      id: string;
      archived_at: unknown;
      workflow_mode: string;
    }>(
      `SELECT id, archived_at, workflow_mode FROM project_repos
       WHERE github_repo_id = $1 ORDER BY id ASC`,
      [REPO_ID],
    );
    expect(repos).toHaveLength(2);
    const ours = repos.find((repo) => repo.id === 'repo_prj_opencloudxr');
    expect(ours?.workflow_mode).toBe('trunk_direct');
    expect(ours?.archived_at).not.toBeNull();
    const theirs = repos.find((repo) => repo.id === 'repo_opencloudxr');
    expect(theirs?.archived_at).toBeNull();
  });

  it('seeds with no openclinxr project present and keeps the related id as plain text', async () => {
    const result = await seedOpenCloudXrModel(runtime);
    expect(result.repo_registration).toBe('active');
    const projects = await runtime.db.query<{ id: string; related_project_ids: unknown }>(
      `SELECT id, related_project_ids FROM projects ORDER BY id ASC`,
    );
    expect(projects.map((project) => project.id)).toEqual([OPENCLOUDXR_PROJECT_ID]);
    expect(parseJson(projects[0]?.related_project_ids)).toEqual(['prj_openclinxr']);
    const openclinxr = await runtime.db.query(`SELECT id FROM projects WHERE id = $1`, [
      OPENCLINXR_PROJECT_ID,
    ]);
    expect(openclinxr).toHaveLength(0);
  });

  it('records a trunk push touching wire.go against CON-OCX-02 with no direct-push fault', async () => {
    await seedOpenCloudXrModel(runtime);
    const payload = JSON.stringify({
      ref: 'refs/heads/main',
      before: BEFORE,
      after: AFTER,
      commits: [{ added: [], modified: ['internal/transport/wire.go'], removed: [] }],
      repository: { id: REPO_ID },
      installation: { id: 9001 },
      sender: { id: 1 },
    });
    const headers = new Headers({
      'x-hub-signature-256': signGithubPayload('webhook-secret', payload),
      'x-github-delivery': 'd-opencloudxr-trunk',
      'x-github-event': 'push',
    });
    const result = await handleWebhook(runtime, payload, headers);
    expect(result.status).toBe(202);

    const events = await runtime.db.query<{ kind: string; ref_id: string; payload: unknown }>(
      `SELECT kind, ref_id, payload FROM events WHERE project_id = $1 AND kind = 'trunk_push_evaluated' ORDER BY id ASC`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.ref_id).toBe(AFTER);
    expect(parseJson(events[0]?.payload)).toEqual({
      github_repo_id: REPO_ID,
      before: BEFORE,
      after: AFTER,
      changed_paths: ['internal/transport/wire.go'],
      matched_constraint_ids: ['CON-OCX-02'],
      hard_constraint_touched: true,
      evaluation_complete: true,
      path_source: 'payload',
    });
    const faults = await runtime.db.query(
      `SELECT id FROM events WHERE project_id = $1 AND kind = 'direct_push_fault'`,
      [OPENCLOUDXR_PROJECT_ID],
    );
    expect(faults).toHaveLength(0);
  });

  async function snapshotOpenCloudXr(): Promise<unknown> {
    return normalized({
      project: await runtime.db.query(`SELECT * FROM projects WHERE id = $1`, [
        OPENCLOUDXR_PROJECT_ID,
      ]),
      repos: await runtime.db.query(
        `SELECT * FROM project_repos WHERE project_id = $1 ORDER BY id ASC`,
        [OPENCLOUDXR_PROJECT_ID],
      ),
      principals: await runtime.db.query(
        `SELECT * FROM principals WHERE project_id = $1 ORDER BY id ASC`,
        [OPENCLOUDXR_PROJECT_ID],
      ),
      intents: await runtime.db.query(
        `SELECT * FROM intent_versions WHERE project_id = $1 ORDER BY version ASC`,
        [OPENCLOUDXR_PROJECT_ID],
      ),
      contexts: await runtime.db.query(
        `SELECT * FROM bounded_contexts WHERE project_id = $1 ORDER BY context_key ASC`,
        [OPENCLOUDXR_PROJECT_ID],
      ),
      terms: await runtime.db.query(
        `SELECT * FROM glossary_terms WHERE project_id = $1 ORDER BY term_key ASC`,
        [OPENCLOUDXR_PROJECT_ID],
      ),
      decisions: await runtime.db.query(
        `SELECT * FROM decisions WHERE project_id = $1 ORDER BY id ASC`,
        [OPENCLOUDXR_PROJECT_ID],
      ),
      evidence: await runtime.db.query(
        `SELECT * FROM evidence WHERE project_id = $1 ORDER BY id ASC`,
        [OPENCLOUDXR_PROJECT_ID],
      ),
      seed: await runtime.db.query(`SELECT * FROM self_model_seeds WHERE project_id = $1`, [
        OPENCLOUDXR_PROJECT_ID,
      ]),
      tokens: await runtime.db.query(`SELECT * FROM tokens WHERE project_id = $1 ORDER BY id ASC`, [
        OPENCLOUDXR_PROJECT_ID,
      ]),
    });
  }

  async function snapshotProject(projectId: string): Promise<unknown> {
    return normalized({
      project: await runtime.db.query(`SELECT * FROM projects WHERE id = $1`, [projectId]),
      repos: await runtime.db.query(
        `SELECT * FROM project_repos WHERE project_id = $1 ORDER BY id ASC`,
        [projectId],
      ),
      intents: await runtime.db.query(
        `SELECT * FROM intent_versions WHERE project_id = $1 ORDER BY version ASC`,
        [projectId],
      ),
      decisions: await runtime.db.query(
        `SELECT * FROM decisions WHERE project_id = $1 ORDER BY id ASC`,
        [projectId],
      ),
      contexts: await runtime.db.query(
        `SELECT * FROM bounded_contexts WHERE project_id = $1 ORDER BY context_key ASC`,
        [projectId],
      ),
      evidence: await runtime.db.query(
        `SELECT * FROM evidence WHERE project_id = $1 ORDER BY id ASC`,
        [projectId],
      ),
    });
  }
});
