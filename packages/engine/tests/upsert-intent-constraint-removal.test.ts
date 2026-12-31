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

describe('upsert_intent validation and removal guards', () => {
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
    expected?: number;
    outcomes?: Array<Record<string, unknown>>;
    constraints?: Array<Record<string, unknown>>;
  }) {
    return call('upsert_intent', {
      expected_intent_version: params.expected ?? 0,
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
  }

  async function insertDecision(params: { id: string; status: string; constraintIds: string[] }) {
    await runtime.db.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,NULL,$8::jsonb,NULL,NULL,'[]'::jsonb,NULL,NULL,1)`,
      [
        projectId,
        params.id,
        'O-1',
        'owner_review',
        JSON.stringify(params.constraintIds),
        params.status,
        'Which?',
        JSON.stringify([]),
      ],
    );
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
    github.refs.set('simnova/demo:opt-1', 'a'.repeat(40));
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

  it.each(['removing', 'retiring'])(
    'rejects %s an Outcome when a Decision opens just before the write transaction',
    async (action) => {
      const repo = await call('register_repo', {
        github_repo_id: 11,
        installation_id: 22,
        github_oauth_token: 'oauth-owner',
      });
      expect(repo.status).toBe(200);
      expect((await upsertIntentWith({})).status).toBe(200);

      const transaction = runtime.db.transaction.bind(runtime.db);
      runtime.db.transaction = async (fn) => {
        runtime.db.transaction = transaction;
        const opened = await call('decision', {
          action: 'open',
          outcome_id: 'O-1',
          surface: 'owner_review',
          question: 'Which option?',
          contenders: [{ label: 'Option 1', github_repo_id: 11, ref: 'opt-1' }],
        });
        expect(opened.status).toBe(200);
        return transaction(fn);
      };

      const retired = {
        id: 'O-1',
        observable: 'Works',
        proof: 'Proof',
        status: 'retired',
        surface: 'owner_review',
      };
      const res = await upsertIntentWith({
        expected: 1,
        outcomes: action === 'removing' ? [] : [retired],
      });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: 'VERSION_CONFLICT',
        message: 'Cannot retire outcome O-1 referenced by Decisions',
      });
      const projects = await runtime.db.query('SELECT intent_version FROM projects WHERE id = $1', [
        projectId,
      ]);
      expect(projects).toEqual([{ intent_version: 1 }]);
      const versions = await runtime.db.query(
        'SELECT count(*)::int AS n FROM intent_versions WHERE project_id = $1',
        [projectId],
      );
      expect(versions).toEqual([{ n: 1 }]);
    },
  );

  it('allows removing an Outcome referenced only by retired Decisions', async () => {
    expect((await upsertIntentWith({})).status).toBe(200);
    await insertDecision({ id: 'D-1', status: 'retired', constraintIds: [] });

    const res = await upsertIntentWith({ expected: 1, outcomes: [] });
    expect(res.status).toBe(200);
    expect(res.body.intent_version).toBe(2);
  });

  it('rejects automated review without advancing intent_version', async () => {
    expect((await upsertIntentWith({})).status).toBe(200);
    const constraint = {
      id: 'C-1',
      invariant: 'Owner reviewed',
      surface: 'owner_review',
      watch_paths: [],
      blocks_merge: true,
    };
    const rejected = await upsertIntentWith({
      expected: 1,
      constraints: [{ ...constraint, requires_review_surface: 'automated' }],
    });
    expect(rejected.status).toBe(422);
    expect(rejected.body).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(rejected.body.message).toContain('constraints[0].requires_review_surface');

    const retry = await upsertIntentWith({
      expected: 1,
      constraints: [{ ...constraint, requires_review_surface: 'web_reviewed' }],
    });
    expect(retry.status).toBe(200);
  });

  it('rejects removing a constraint referenced by an awaiting_real_surface Decision and writes nothing', async () => {
    const first = await upsertIntentWith({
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
    expect(first.status).toBe(200);

    await insertDecision({
      id: 'D-1',
      status: 'awaiting_real_surface',
      constraintIds: ['C-1'],
    });

    const beforeIntent = await runtime.db.query(
      'SELECT intent_version FROM projects WHERE id = $1',
      [projectId],
    );
    const beforeVersions = await runtime.db.query(
      'SELECT count(*)::int AS n FROM intent_versions WHERE project_id = $1',
      [projectId],
    );
    const beforeEvents = await runtime.db.query(
      `SELECT count(*)::int AS n FROM events WHERE project_id = $1 AND kind = 'intent_updated'`,
      [projectId],
    );
    const beforeQueue = await runtime.db.query(
      'SELECT count(*)::int AS n, coalesce(sum(eval_generation), 0)::int AS gen FROM pr_evaluations WHERE project_id = $1',
      [projectId],
    );

    const res = await upsertIntentWith({
      expected: 1,
      constraints: [],
    });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'VERSION_CONFLICT' });
    expect(String(res.body.message)).toContain('C-1');
    expect(String(res.body.message)).toContain('D-1');

    const afterIntent = await runtime.db.query(
      'SELECT intent_version FROM projects WHERE id = $1',
      [projectId],
    );
    const afterVersions = await runtime.db.query(
      'SELECT count(*)::int AS n FROM intent_versions WHERE project_id = $1',
      [projectId],
    );
    const afterEvents = await runtime.db.query(
      `SELECT count(*)::int AS n FROM events WHERE project_id = $1 AND kind = 'intent_updated'`,
      [projectId],
    );
    const afterQueue = await runtime.db.query(
      'SELECT count(*)::int AS n, coalesce(sum(eval_generation), 0)::int AS gen FROM pr_evaluations WHERE project_id = $1',
      [projectId],
    );

    expect(afterIntent[0]?.intent_version).toBe(beforeIntent[0]?.intent_version);
    expect(afterVersions[0]?.n).toBe(beforeVersions[0]?.n);
    expect(afterEvents[0]?.n).toBe(beforeEvents[0]?.n);
    expect(afterQueue[0]).toEqual(beforeQueue[0]);
  });

  it('rejects removing a constraint referenced by a certified Decision', async () => {
    const first = await upsertIntentWith({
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
    expect(first.status).toBe(200);

    await insertDecision({
      id: 'D-2',
      status: 'certified',
      constraintIds: ['C-1'],
    });

    const res = await upsertIntentWith({
      expected: 1,
      constraints: [],
    });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'VERSION_CONFLICT' });
    expect(String(res.body.message)).toContain('C-1');
    expect(String(res.body.message)).toContain('D-2');
  });

  it('allows removing a constraint that no Decision uses', async () => {
    const first = await upsertIntentWith({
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
    expect(first.status).toBe(200);

    // Decision exists but does not reference C-1.
    await insertDecision({
      id: 'D-3',
      status: 'awaiting_real_surface',
      constraintIds: ['C-OTHER'],
    });

    const res = await upsertIntentWith({ expected: 1, constraints: [] });
    expect(res.status).toBe(200);
    expect(res.body.intent_version).toBe(2);
  });

  it('allows removing a constraint referenced only by retired Decisions', async () => {
    const first = await upsertIntentWith({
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
    expect(first.status).toBe(200);

    await insertDecision({ id: 'D-4', status: 'retired', constraintIds: ['C-1'] });

    const res = await upsertIntentWith({ expected: 1, constraints: [] });
    expect(res.status).toBe(200);
    expect(res.body.intent_version).toBe(2);
  });

  it('allows keeping a constraint with status retired even when a live Decision references it', async () => {
    const first = await upsertIntentWith({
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
    expect(first.status).toBe(200);

    await insertDecision({ id: 'D-5', status: 'awaiting_real_surface', constraintIds: ['C-1'] });

    const res = await upsertIntentWith({
      expected: 1,
      constraints: [
        {
          id: 'C-1',
          invariant: 'Owner reviewed',
          surface: 'owner_review',
          status: 'retired',
          watch_paths: [],
          blocks_merge: false,
        },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.intent_version).toBe(2);
  });

  it('allows editing a referenced constraint text or watch paths', async () => {
    const first = await upsertIntentWith({
      constraints: [
        {
          id: 'C-1',
          invariant: 'Owner reviewed',
          surface: 'owner_review',
          status: 'active',
          watch_paths: [{ github_repo_id: 11, prefix: 'apps/admin/' }],
          blocks_merge: false,
        },
      ],
    });
    expect(first.status).toBe(200);

    await insertDecision({ id: 'D-6', status: 'certified', constraintIds: ['C-1'] });

    const res = await upsertIntentWith({
      expected: 1,
      constraints: [
        {
          id: 'C-1',
          invariant: 'Owner reviewed v2',
          surface: 'owner_review',
          status: 'active',
          watch_paths: [{ github_repo_id: 11, prefix: 'apps/admin/src/' }],
          blocks_merge: false,
        },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.intent_version).toBe(2);
  });
});
