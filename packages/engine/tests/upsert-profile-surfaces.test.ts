import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [
    { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
    { id: 'runtime', accepted_kinds: ['demo'], metrics_schema: ['summary'] },
  ],
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type ToolBody = { status: number; body: Record<string, unknown> };

describe('upsert_profile surface removal guard', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let projectId: string;

  async function call(
    tool: string,
    body: Record<string, unknown>,
    token = ownerToken,
  ): Promise<ToolBody> {
    const result = await handleHttpTool(runtime, tool, body, auth(token));
    return { status: result.status, body: result.body as Record<string, unknown> };
  }

  async function upsertIntentWith(params: {
    outcomes?: Array<Record<string, unknown>>;
    constraints?: Array<Record<string, unknown>>;
  }) {
    const res = await call('upsert_intent', {
      expected_intent_version: 0,
      purpose: 'Demo',
      end_state: 'Done',
      outcomes: params.outcomes ?? [
        {
          id: 'O-1',
          observable: 'Works',
          proof: 'Proof',
          status: 'active',
          surface: 'owner_review',
        },
      ],
      constraints: params.constraints ?? [],
      forbidden: [],
      unlocked: [],
    });
    expect(res.status).toBe(200);
  }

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
    });
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    const body = created.body as { project_id: string; token: string };
    projectId = body.project_id;
    ownerToken = body.token;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('rejects removing a surface referenced by a constraint and leaves state unchanged', async () => {
    await upsertIntentWith({
      outcomes: [{ id: 'O-1', observable: 'Works', proof: 'Proof', status: 'active' }],
      constraints: [
        {
          id: 'C-1',
          invariant: 'Owner reviewed',
          surface: 'owner_review',
          status: 'active',
          watch_paths: [],
          blocks_merge: false,
        },
      ],
    });

    const beforeProfile = await runtime.db.query(
      'SELECT profile, branch_claims_enabled FROM projects WHERE id = $1',
      [projectId],
    );
    const beforeQueue = await runtime.db.query(
      'SELECT count(*)::int AS n FROM pr_evaluations WHERE project_id = $1',
      [projectId],
    );
    const beforeEvents = await runtime.db.query(
      'SELECT count(*)::int AS n FROM events WHERE project_id = $1',
      [projectId],
    );

    const res = await call('upsert_profile', {
      profile: {
        ...PROFILE,
        surfaces: [PROFILE.surfaces[1]],
      },
      branch_claims_enabled: false,
    });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(String(res.body.message)).toContain('owner_review');
    expect(String(res.body.message)).toContain('constraint C-1');

    const afterProfile = await runtime.db.query(
      'SELECT profile, branch_claims_enabled FROM projects WHERE id = $1',
      [projectId],
    );
    const afterQueue = await runtime.db.query(
      'SELECT count(*)::int AS n FROM pr_evaluations WHERE project_id = $1',
      [projectId],
    );
    const afterEvents = await runtime.db.query(
      'SELECT count(*)::int AS n FROM events WHERE project_id = $1',
      [projectId],
    );

    expect(afterProfile[0]?.profile).toEqual(beforeProfile[0]?.profile);
    expect(afterProfile[0]?.branch_claims_enabled).toBe(beforeProfile[0]?.branch_claims_enabled);
    expect(afterQueue[0]?.n).toBe(beforeQueue[0]?.n);
    expect(afterEvents[0]?.n).toBe(beforeEvents[0]?.n);
  });

  it('rejects removing a surface referenced by an outcome', async () => {
    await upsertIntentWith({
      outcomes: [
        {
          id: 'O-1',
          observable: 'Works',
          proof: 'Proof',
          status: 'active',
          surface: 'owner_review',
        },
      ],
    });

    const res = await call('upsert_profile', {
      profile: {
        ...PROFILE,
        surfaces: [PROFILE.surfaces[1]],
      },
    });

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(String(res.body.message)).toContain('owner_review');
    expect(String(res.body.message)).toContain('outcome O-1');
  });

  it('rejects removing a surface referenced by a blocking Decision (open/awaiting_real_surface/revisit_flagged)', async () => {
    // No intent reference needed; decision alone blocks.
    await upsertIntentWith({
      outcomes: [{ id: 'O-1', observable: 'Works', proof: 'Proof', status: 'active' }],
    });

    await runtime.db.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,NULL,$8::jsonb,NULL,NULL,'[]'::jsonb,NULL,NULL,1)`,
      [
        projectId,
        'D-1',
        'O-1',
        'owner_review',
        JSON.stringify([]),
        'open',
        'Which?',
        JSON.stringify([]),
      ],
    );

    const resOpen = await call('upsert_profile', {
      profile: { ...PROFILE, surfaces: [PROFILE.surfaces[1]] },
    });
    expect(resOpen.status).toBe(422);
    expect(String(resOpen.body.message)).toContain('owner_review');
    expect(String(resOpen.body.message)).toContain('decision D-1');

    await runtime.db.query(
      `UPDATE decisions SET status = 'awaiting_real_surface' WHERE project_id = $1 AND id = $2`,
      [projectId, 'D-1'],
    );
    const resAwaiting = await call('upsert_profile', {
      profile: { ...PROFILE, surfaces: [PROFILE.surfaces[1]] },
    });
    expect(resAwaiting.status).toBe(422);
    expect(String(resAwaiting.body.message)).toContain('decision D-1');

    await runtime.db.query(
      `UPDATE decisions SET status = 'revisit_flagged' WHERE project_id = $1 AND id = $2`,
      [projectId, 'D-1'],
    );
    const resRevisit = await call('upsert_profile', {
      profile: { ...PROFILE, surfaces: [PROFILE.surfaces[1]] },
    });
    expect(resRevisit.status).toBe(422);
    expect(String(resRevisit.body.message)).toContain('decision D-1');
  });

  it('allows removal when Decisions are certified or retired', async () => {
    await upsertIntentWith({
      outcomes: [{ id: 'O-1', observable: 'Works', proof: 'Proof', status: 'active' }],
    });

    await runtime.db.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,NULL,$8::jsonb,NULL,NULL,'[]'::jsonb,NULL,NULL,1)`,
      [
        projectId,
        'D-cert',
        'O-1',
        'owner_review',
        JSON.stringify([]),
        'certified',
        'Which?',
        JSON.stringify([]),
      ],
    );
    await runtime.db.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,NULL,$8::jsonb,NULL,NULL,'[]'::jsonb,NULL,NULL,1)`,
      [
        projectId,
        'D-ret',
        'O-1',
        'owner_review',
        JSON.stringify([]),
        'retired',
        'Which?',
        JSON.stringify([]),
      ],
    );

    const res = await call('upsert_profile', {
      profile: { ...PROFILE, surfaces: [PROFILE.surfaces[1]] },
    });
    expect(res.status).toBe(200);
  });

  it('accepts adding surfaces, changing budgets, removing an unused surface, intent_version 0, and flag-only calls', async () => {
    // intent_version 0: no intent yet, remove a surface freely
    const atZero = await call('upsert_profile', {
      profile: { ...PROFILE, surfaces: [PROFILE.surfaces[1]] },
    });
    expect(atZero.status).toBe(200);

    // restore full profile
    const restored = await call('upsert_profile', { profile: PROFILE });
    expect(restored.status).toBe(200);

    // add a surface + change budgets
    const changed = await call('upsert_profile', {
      profile: {
        ...PROFILE,
        surfaces: [
          ...PROFILE.surfaces,
          { id: 'extra', accepted_kinds: ['demo'], metrics_schema: ['summary'] },
        ],
        attention_budget: { ...PROFILE.attention_budget, max_open_real_surface: 7 },
      },
    });
    expect(changed.status).toBe(200);
    const changedProfile = changed.body.profile as {
      attention_budget: { max_open_real_surface: number };
    };
    expect(changedProfile.attention_budget.max_open_real_surface).toBe(7);

    // remove unused surface (extra) while an intent exists referencing owner_review
    await upsertIntentWith({
      outcomes: [
        {
          id: 'O-1',
          observable: 'Works',
          proof: 'Proof',
          status: 'active',
          surface: 'owner_review',
        },
      ],
      constraints: [
        {
          id: 'C-1',
          invariant: 'Owner reviewed',
          surface: 'owner_review',
          status: 'active',
          watch_paths: [],
          blocks_merge: false,
        },
      ],
    });
    const removedUnused = await call('upsert_profile', {
      profile: PROFILE, // drops 'extra', keeps owner_review
    });
    expect(removedUnused.status).toBe(200);

    // flag-only call
    const flagOnly = await call('upsert_profile', { branch_claims_enabled: false });
    expect(flagOnly.status).toBe(200);
    expect(flagOnly.body.branch_claims_enabled).toBe(false);
    expect(flagOnly.body.profile).toBeUndefined();
  });
});
