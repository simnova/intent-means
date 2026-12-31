import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [
    { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
    {
      id: 'clinical_review',
      accepted_kinds: ['clinical_signoff'],
      metrics_schema: ['rubric_score'],
    },
  ],
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

async function countRows(runtime: Runtime, table: 'principals' | 'tokens'): Promise<number> {
  const rows = await runtime.db.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
  return (rows[0] as { count: number }).count;
}

describe('create_principal delegated_closer scope validation', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let projectId: string;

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
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    ownerToken = (created.body as { token: string }).token;
    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = projects[0]?.id as string;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function upsertIntentWithActiveAndRetired(): Promise<void> {
    const res = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'Ship auth',
        end_state: 'Users sign in',
        outcomes: [
          {
            id: 'O-1',
            status: 'active',
            observable: 'Clinicians approve',
            proof: 'Signoff recorded',
            watch_paths: [],
          },
        ],
        constraints: [
          {
            id: 'C-CLIN-1',
            status: 'active',
            invariant: 'Clinical review required',
            watch_paths: [],
            surface: 'clinical_review',
            blocks_merge: true,
          },
          {
            id: 'C-OLD-1',
            status: 'retired',
            invariant: 'Old rule',
            watch_paths: [],
            surface: 'clinical_review',
            blocks_merge: true,
          },
        ],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(res.status).toBe(200);
  }

  it('rejects unknown and retired constraint IDs when an Intent is present and writes nothing', async () => {
    await upsertIntentWithActiveAndRetired();
    const principalsBefore = await countRows(runtime, 'principals');
    const tokensBefore = await countRows(runtime, 'tokens');

    const res = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: {
          constraint_ids: ['C-UX-ANTISLOP', 'C-OLD-1', 'C-UX-ANTISLOP'],
          surfaces: ['clinical_review'],
        },
      },
      auth(ownerToken),
    );

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message: 'closer_scope references unknown or inactive constraints: C-UX-ANTISLOP, C-OLD-1',
    });
    expect(await countRows(runtime, 'principals')).toBe(principalsBefore);
    expect(await countRows(runtime, 'tokens')).toBe(tokensBefore);
  });

  it('rejects an unknown surface when an Intent is present and writes nothing', async () => {
    await upsertIntentWithActiveAndRetired();
    const principalsBefore = await countRows(runtime, 'principals');
    const tokensBefore = await countRows(runtime, 'tokens');

    const res = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-CLIN-1'], surfaces: ['nope_surface'] },
      },
      auth(ownerToken),
    );

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message: 'closer_scope references unknown surfaces: nope_surface',
    });
    expect(await countRows(runtime, 'principals')).toBe(principalsBefore);
    expect(await countRows(runtime, 'tokens')).toBe(tokensBefore);
  });

  it('rejects an unknown surface when intent_version is 0', async () => {
    const principalsBefore = await countRows(runtime, 'principals');
    const tokensBefore = await countRows(runtime, 'tokens');

    const res = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: [], surfaces: ['nope_surface'] },
      },
      auth(ownerToken),
    );

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message: 'closer_scope references unknown surfaces: nope_surface',
    });
    expect(await countRows(runtime, 'principals')).toBe(principalsBefore);
    expect(await countRows(runtime, 'tokens')).toBe(tokensBefore);
  });

  it('allows a closer naming not-yet-existing constraints while intent_version is 0', async () => {
    const res = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-FUTURE-1'], surfaces: ['clinical_review'] },
      },
      auth(ownerToken),
    );

    expect(res.status).toBe(200);
    const body = res.body as { principal_id: string; token: string };
    expect(body.principal_id).toMatch(/^cls_/);
    expect(typeof body.token).toBe('string');

    const rows = await runtime.db.query(
      `SELECT closer_scope FROM principals WHERE project_id = $1 AND id = $2`,
      [projectId, body.principal_id],
    );
    expect(rows[0]?.closer_scope).toEqual({
      constraint_ids: ['C-FUTURE-1'],
      surfaces: ['clinical_review'],
    });
  });

  it('accepts a valid scope and empty constraint_ids/surfaces arrays', async () => {
    await upsertIntentWithActiveAndRetired();

    const valid = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-CLIN-1'], surfaces: ['clinical_review'] },
      },
      auth(ownerToken),
    );
    expect(valid.status).toBe(200);

    const empty = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 78,
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      auth(ownerToken),
    );
    expect(empty.status).toBe(200);
    const body = empty.body as { principal_id: string };
    const rows = await runtime.db.query(
      `SELECT closer_scope FROM principals WHERE project_id = $1 AND id = $2`,
      [projectId, body.principal_id],
    );
    expect(rows[0]?.closer_scope).toEqual({ constraint_ids: [], surfaces: [] });
  });

  it('keeps owner and worker creation and the duplicate owner/closer error unchanged', async () => {
    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);
    expect((worker.body as { principal_id: string }).principal_id).toMatch(/^wrk_/);

    const owner = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 99 },
      auth(ownerToken),
    );
    expect(owner.status).toBe(200);
    expect((owner.body as { principal_id: string }).principal_id).toMatch(/^own_/);

    const duplicateOwner = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'owner', github_user_id: 99 },
      auth(ownerToken),
    );
    expect(duplicateOwner.status).toBe(422);
    expect(duplicateOwner.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message:
        'GitHub user already has an active owner or delegated_closer principal in this project',
    });

    // duplicate closer is also unchanged
    await upsertIntentWithActiveAndRetired();
    const firstCloser = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-CLIN-1'], surfaces: ['clinical_review'] },
      },
      auth(ownerToken),
    );
    expect(firstCloser.status).toBe(200);
    const dupCloser = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-CLIN-1'], surfaces: ['clinical_review'] },
      },
      auth(ownerToken),
    );
    expect(dupCloser.status).toBe(422);
    expect(dupCloser.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message:
        'GitHub user already has an active owner or delegated_closer principal in this project',
    });
  });
});
