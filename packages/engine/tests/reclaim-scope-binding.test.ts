import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type ToolBody = {
  status: number;
  body: Record<string, unknown>;
};

describe('re-claim keeps a branch scope bound to its original outcome and decision', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;
  let worker2Token: string;
  let workerId: string;
  let worker2Id: string;
  let projectId: string;

  async function call(
    tool: string,
    body: Record<string, unknown>,
    token: string,
  ): Promise<ToolBody> {
    const result = await handleHttpTool(runtime, tool, body, auth(token));
    return { status: result.status, body: result.body as Record<string, unknown> };
  }

  async function claim(token: string, body: Record<string, unknown>): Promise<ToolBody> {
    return call('claim_branch_scope', body, token);
  }

  async function openScope(branch: string): Promise<Record<string, unknown>> {
    const rows = await runtime.db.query(
      `SELECT * FROM branch_scopes WHERE branch = $1 AND closed_at IS NULL`,
      [branch],
    );
    expect(rows).toHaveLength(1);
    return rows[0] as Record<string, unknown>;
  }

  async function seedOpenPr(branch: string, prNumber = 7): Promise<void> {
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch,
         base_branch, pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation
       ) VALUES (11, $1, $2, 11, $3, $4, 'main', 42, 42, 'open', false, 7)`,
      [prNumber, projectId, 'a'.repeat(40), branch],
    );
  }

  async function prRow(prNumber = 7): Promise<Record<string, unknown>> {
    const rows = await runtime.db.query(`SELECT * FROM pr_evaluations WHERE pr_number = $1`, [
      prNumber,
    ]);
    return rows[0] as Record<string, unknown>;
  }

  function expectImmutable(res: ToolBody, field: string): void {
    expect(res.status).not.toBe(200);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    const message = String(res.body.message);
    expect(message).toContain(field);
    expect(message).toContain('immutable');
    expect(message).toContain('release the scope first');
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
    ownerToken = (created.body as { token: string }).token;
    const registered = await call(
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      ownerToken,
    );
    expect(registered.status).toBe(200);
    const intent = await call(
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'Demo purpose',
        end_state: 'Demo end state',
        outcomes: [
          {
            id: 'O-1',
            observable: 'Source works',
            proof: 'Source proof',
            status: 'active',
            watch_paths: [{ github_repo_id: 11, prefix: 'src/' }],
          },
          {
            id: 'O-2',
            observable: 'Library works',
            proof: 'Library proof',
            status: 'active',
            watch_paths: [{ github_repo_id: 11, prefix: 'lib/' }],
          },
        ],
        constraints: [],
        forbidden: ['Never break the demo'],
        unlocked: [],
      },
      ownerToken,
    );
    expect(intent.status).toBe(200);

    const projects = await runtime.db.query(`SELECT id FROM projects`);
    projectId = projects[0]?.id as string;
    for (const decisionId of ['D-1', 'D-2']) {
      await runtime.db.query(
        `INSERT INTO decisions (project_id, id, outcome_id, surface, status, question, contenders)
         VALUES ($1, $2, 'O-1', 'owner_review', 'open', 'Which contender?', $3::jsonb)`,
        [
          projectId,
          decisionId,
          JSON.stringify([
            {
              id: `${decisionId}:opt-1`,
              label: 'A',
              github_repo_id: 11,
              ref: 'opt-1',
              ref_verified: true,
            },
            {
              id: `${decisionId}:opt-2`,
              label: 'B',
              github_repo_id: 11,
              ref: 'opt-2',
              ref_verified: true,
            },
          ]),
        ],
      );
    }

    const worker = await call(
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      ownerToken,
    );
    workerToken = worker.body.token as string;
    workerId = worker.body.principal_id as string;
    const worker2 = await call(
      'create_principal',
      { role: 'worker', github_user_id: 43 },
      ownerToken,
    );
    worker2Token = worker2.body.token as string;
    worker2Id = worker2.body.principal_id as string;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('rejects a same-holder re-claim with a different outcome_id and leaves the row and PR unchanged', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/reclaim-outcome',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      advisory_paths: ['notes/plan.md'],
      expires_at: '2999-01-01T00:00:00.000Z',
      base_sha: 'a'.repeat(40),
      host: 'mac-1',
    });
    expect(first.status).toBe(200);
    await seedOpenPr('wt/reclaim-outcome');

    // lib/ is valid under O-2 but outside O-1: accepting this would validate
    // the new paths against O-2 while the scope stays bound to O-1.
    const refused = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/reclaim-outcome',
      outcome_id: 'O-2',
      paths: ['lib/b/'],
      advisory_paths: ['notes/other.md'],
      expires_at: '3000-01-01T00:00:00.000Z',
      base_sha: 'b'.repeat(40),
      host: 'mac-2',
    });
    expectImmutable(refused, 'outcome_id');

    const row = await openScope('wt/reclaim-outcome');
    expect(row.outcome_id).toBe('O-1');
    expect(row.decision_id).toBeNull();
    expect(row.contender_id).toBeNull();
    expect(row.paths).toEqual(['src/a/']);
    expect(row.advisory_paths).toEqual(['notes/plan.md']);
    expect(new Date(row.expires_at as string).toISOString()).toBe('2999-01-01T00:00:00.000Z');
    expect(row.base_sha).toBe('a'.repeat(40));
    expect(row.host).toBe('mac-1');

    const pr = await prRow();
    expect(pr.needs_eval).toBe(false);
    expect(Number(pr.eval_generation)).toBe(7);
  });

  it('rejects a supplied decision_id or contender_id when the stored value is null', async () => {
    const decisionFirst = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/null-decision',
      outcome_id: 'O-1',
      paths: ['src/a/'],
    });
    expect(decisionFirst.status).toBe(200);
    const decisionRefused = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/null-decision',
      outcome_id: 'O-1',
      paths: ['src/b/'],
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expectImmutable(decisionRefused, 'decision_id');
    let row = await openScope('wt/null-decision');
    expect(row.decision_id).toBeNull();
    expect(row.contender_id).toBeNull();
    expect(row.paths).toEqual(['src/a/']);

    const contenderFirst = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/null-contender',
      outcome_id: 'O-1',
      paths: ['src/a/'],
    });
    expect(contenderFirst.status).toBe(200);
    const contenderRefused = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/null-contender',
      outcome_id: 'O-1',
      paths: ['src/b/'],
      contender_id: 'D-1:opt-1',
    });
    expectImmutable(contenderRefused, 'contender_id');
    row = await openScope('wt/null-contender');
    expect(row.decision_id).toBeNull();
    expect(row.contender_id).toBeNull();
    expect(row.paths).toEqual(['src/a/']);
  });

  it('rejects a supplied decision_id that differs from the stored decision', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/decision-change',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expect(first.status).toBe(200);

    const refused = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/decision-change',
      outcome_id: 'O-1',
      paths: ['src/b/'],
      decision_id: 'D-2',
      contender_id: 'D-2:opt-1',
    });
    expectImmutable(refused, 'decision_id');

    const row = await openScope('wt/decision-change');
    expect(row.decision_id).toBe('D-1');
    expect(row.contender_id).toBe('D-1:opt-1');
    expect(row.paths).toEqual(['src/a/']);
  });

  it('rejects a supplied contender_id that differs from the stored contender', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/contender-change',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expect(first.status).toBe(200);

    const refused = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/contender-change',
      outcome_id: 'O-1',
      paths: ['src/b/'],
      decision_id: 'D-1',
      contender_id: 'D-1:opt-2',
    });
    expectImmutable(refused, 'contender_id');

    const row = await openScope('wt/contender-change');
    expect(row.decision_id).toBe('D-1');
    expect(row.contender_id).toBe('D-1:opt-1');
    expect(row.paths).toEqual(['src/a/']);
  });

  it('updates mutable fields on a same-binding re-claim and re-queues the PR', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/same-binding',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      advisory_paths: ['notes/plan.md'],
      expires_at: '2999-01-01T00:00:00.000Z',
      base_sha: 'a'.repeat(40),
      host: 'mac-1',
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expect(first.status).toBe(200);
    await seedOpenPr('wt/same-binding');

    const updated = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/same-binding',
      outcome_id: 'O-1',
      paths: ['src/b/'],
      advisory_paths: ['notes/other.md'],
      expires_at: '3000-01-01T00:00:00.000Z',
      base_sha: 'b'.repeat(40),
      host: 'mac-2',
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.updated).toBe(true);
    expect(updated.body.scope_id).toBe(first.body.scope_id);

    const row = await openScope('wt/same-binding');
    expect(row.outcome_id).toBe('O-1');
    expect(row.decision_id).toBe('D-1');
    expect(row.contender_id).toBe('D-1:opt-1');
    expect(row.paths).toEqual(['src/b/']);
    expect(row.advisory_paths).toEqual(['notes/other.md']);
    expect(new Date(row.expires_at as string).toISOString()).toBe('3000-01-01T00:00:00.000Z');
    expect(row.base_sha).toBe('b'.repeat(40));
    expect(row.host).toBe('mac-2');

    const pr = await prRow();
    expect(pr.needs_eval).toBe(true);
    expect(Number(pr.eval_generation)).toBe(8);
  });

  it('keeps the stored decision and contender when a re-claim omits them', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/omit-binding',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expect(first.status).toBe(200);

    const updated = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/omit-binding',
      outcome_id: 'O-1',
      paths: ['src/b/'],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.updated).toBe(true);

    const row = await openScope('wt/omit-binding');
    expect(row.decision_id).toBe('D-1');
    expect(row.contender_id).toBe('D-1:opt-1');
    expect(row.paths).toEqual(['src/b/']);
  });

  it('still returns SCOPE_HELD when another holder re-claims the branch', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/held',
      outcome_id: 'O-1',
      paths: ['src/a/'],
    });
    expect(first.status).toBe(200);

    const refused = await claim(worker2Token, {
      github_repo_id: 11,
      branch: 'wt/held',
      outcome_id: 'O-1',
      paths: ['src/b/'],
    });
    expect(refused.status).not.toBe(200);
    expect(refused.body.error).toBe('SCOPE_HELD');

    const row = await openScope('wt/held');
    expect(row.holder_id).toBe(workerId);
    expect(row.paths).toEqual(['src/a/']);
  });

  it('allows takeover of a revoked holder scope with a new outcome', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/revoked-takeover',
      outcome_id: 'O-1',
      paths: ['src/a/'],
    });
    expect(first.status).toBe(200);

    // revoke_principal closes scopes itself; setting revoked_at directly
    // exercises the claim path for an open scope whose holder was revoked.
    await runtime.db.query(`UPDATE principals SET revoked_at = now() WHERE id = $1`, [workerId]);

    const takeover = await claim(worker2Token, {
      github_repo_id: 11,
      branch: 'wt/revoked-takeover',
      outcome_id: 'O-2',
      paths: ['lib/b/'],
    });
    expect(takeover.status).toBe(200);
    expect(takeover.body.updated).toBe(false);
    expect(takeover.body.scope_id).toBeTruthy();
    expect(takeover.body.scope_id).not.toBe(first.body.scope_id);

    const rows = await runtime.db.query(`SELECT * FROM branch_scopes WHERE branch = $1`, [
      'wt/revoked-takeover',
    ]);
    expect(rows).toHaveLength(2);
    const open = rows.find((row) => (row as Record<string, unknown>).closed_at === null) as
      | Record<string, unknown>
      | undefined;
    const closed = rows.find((row) => (row as Record<string, unknown>).closed_at !== null) as
      | Record<string, unknown>
      | undefined;
    expect(open?.outcome_id).toBe('O-2');
    expect(open?.holder_id).toBe(worker2Id);
    expect(open?.paths).toEqual(['lib/b/']);
    expect(closed?.outcome_id).toBe('O-1');
    expect(closed?.holder_id).toBe(workerId);
  });

  it('stores external_ref on a same-holder re-claim and keeps it when omitted or null', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/external-ref',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      external_ref: 'PC-1',
    });
    expect(first.status).toBe(200);
    await seedOpenPr('wt/external-ref');

    // Update external_ref; this is informational and must not re-queue PR eval.
    const updated = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/external-ref',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      external_ref: 'PC-2',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.updated).toBe(true);

    const row = await openScope('wt/external-ref');
    expect(row.external_ref).toBe('PC-2');

    const pr = await prRow();
    expect(pr.needs_eval).toBe(false);
    expect(Number(pr.eval_generation)).toBe(7);

    // A peer sees the new ref in active_work.
    const capsule = await call(
      'get_intent_context',
      { github_repo_id: 11, paths: ['src/a/file.ts'] },
      worker2Token,
    );
    expect(capsule.status).toBe(200);
    const active = capsule.body.active_work as Array<Record<string, unknown>>;
    const peer = active.find((entry) => entry.branch === 'wt/external-ref');
    expect(peer?.external_ref).toBe('PC-2');
    expect(peer?.mine).toBe(false);

    // Omitting external_ref keeps the stored value.
    const omitted = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/external-ref',
      outcome_id: 'O-1',
      paths: ['src/a/'],
    });
    expect(omitted.status).toBe(200);
    expect((await openScope('wt/external-ref')).external_ref).toBe('PC-2');

    // Explicit null also keeps the stored value.
    const nulled = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/external-ref',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      external_ref: null,
    });
    expect(nulled.status).toBe(200);
    expect((await openScope('wt/external-ref')).external_ref).toBe('PC-2');
  });

  it('rejects a new claim with contender_id but no decision_id', async () => {
    await seedOpenPr('wt/contender-no-decision', 70);

    const refused = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/contender-no-decision',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      contender_id: 'D-1:opt-1',
    });
    expect(refused.status).not.toBe(200);
    expect(refused.body.error).toBe('VALIDATION_ERROR');
    expect(String(refused.body.message)).toContain(
      'decision_id is required when contender_id is set',
    );

    const rows = await runtime.db.query(`SELECT * FROM branch_scopes WHERE branch = $1`, [
      'wt/contender-no-decision',
    ]);
    expect(rows).toHaveLength(0);
    const events = await runtime.db.query(
      `SELECT * FROM events WHERE kind = 'scope_claimed' AND ref_id IN (
         SELECT id FROM branch_scopes WHERE branch = $1
       )`,
      ['wt/contender-no-decision'],
    );
    expect(events).toHaveLength(0);
    const pr = await prRow(70);
    expect(pr.needs_eval).toBe(false);
    expect(Number(pr.eval_generation)).toBe(7);
  });

  it('rejects a new claim with a nonexistent contender_id but no decision_id', async () => {
    await seedOpenPr('wt/bogus-contender-no-decision', 71);

    const refused = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/bogus-contender-no-decision',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      contender_id: 'D-999:nope',
    });
    expect(refused.status).not.toBe(200);
    expect(refused.body.error).toBe('VALIDATION_ERROR');
    expect(String(refused.body.message)).toContain(
      'decision_id is required when contender_id is set',
    );

    const rows = await runtime.db.query(`SELECT * FROM branch_scopes WHERE branch = $1`, [
      'wt/bogus-contender-no-decision',
    ]);
    expect(rows).toHaveLength(0);
    const pr = await prRow(71);
    expect(pr.needs_eval).toBe(false);
    expect(Number(pr.eval_generation)).toBe(7);
  });

  it('accepts a new claim with both ids and a new claim with neither', async () => {
    const both = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/both-ids',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expect(both.status).toBe(200);
    expect(both.body.updated).toBe(false);
    const bothRow = await openScope('wt/both-ids');
    expect(bothRow.decision_id).toBe('D-1');
    expect(bothRow.contender_id).toBe('D-1:opt-1');

    const neither = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/neither-id',
      outcome_id: 'O-1',
      paths: ['src/a/'],
    });
    expect(neither.status).toBe(200);
    expect(neither.body.updated).toBe(false);
    const neitherRow = await openScope('wt/neither-id');
    expect(neitherRow.decision_id).toBeNull();
    expect(neitherRow.contender_id).toBeNull();
  });

  it('allows a same-holder re-claim that omits decision_id but repeats the matching contender_id', async () => {
    const first = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/omit-decision-keep-contender',
      outcome_id: 'O-1',
      paths: ['src/a/'],
      decision_id: 'D-1',
      contender_id: 'D-1:opt-1',
    });
    expect(first.status).toBe(200);
    await seedOpenPr('wt/omit-decision-keep-contender', 72);

    const updated = await claim(workerToken, {
      github_repo_id: 11,
      branch: 'wt/omit-decision-keep-contender',
      outcome_id: 'O-1',
      paths: ['src/b/'],
      contender_id: 'D-1:opt-1',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.updated).toBe(true);

    const row = await openScope('wt/omit-decision-keep-contender');
    expect(row.decision_id).toBe('D-1');
    expect(row.contender_id).toBe('D-1:opt-1');
    expect(row.paths).toEqual(['src/b/']);

    const pr = await prRow(72);
    expect(pr.needs_eval).toBe(true);
    expect(Number(pr.eval_generation)).toBe(8);
  });
});
