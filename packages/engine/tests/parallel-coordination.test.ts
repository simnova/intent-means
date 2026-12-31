import type { QueryResultRow, SqlClient } from '@intentmeans/db';
import { createRuntime, handleHttpTool, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE, evaluateScopeGate, filesFingerprintSha256 } from '@intentmeans/kernel';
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

describe('parallel preparation coordination', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;
  let worker2Token: string;
  let workerId: string;
  let worker2Id: string;

  async function call(
    tool: string,
    body: Record<string, unknown>,
    token: string,
  ): Promise<ToolBody> {
    const result = await handleHttpTool(runtime, tool, body, auth(token));
    return { status: result.status, body: result.body as Record<string, unknown> };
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
    await call(
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      ownerToken,
    );
    const intent = await call(
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'Demo purpose',
        end_state: 'Demo end state',
        outcomes: [
          {
            id: 'O-1',
            observable: 'Demo works',
            proof: 'Demo proof',
            status: 'active',
            watch_paths: [{ github_repo_id: 11, prefix: 'src/' }],
          },
        ],
        constraints: [],
        forbidden: ['Never break the demo'],
        unlocked: [],
      },
      ownerToken,
    );
    expect(intent.status).toBe(200);
    const context = await call(
      'upsert_bounded_context',
      {
        context_key: 'src-context',
        name: 'Src',
        purpose: 'Source work',
        watch_paths: ['src/**'],
      },
      ownerToken,
    );
    expect(context.status).toBe(200);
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

  it('two workers see each other in capsules with shared paths and mine flags', async () => {
    const first = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/one',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        advisory_paths: ['shared/plan.md'],
        external_ref: 'PC-1',
        host: 'mac',
        base_sha: 'd6478bb0d65129802af1dc2a8374d44ead462a52',
        expires_at: '2999-01-01T00:00:00.000Z',
      },
      workerToken,
    );
    expect(first.status).toBe(200);

    const second = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/two',
        outcome_id: 'O-1',
        paths: ['src/a/file.ts'],
        external_ref: 'PC-2',
      },
      worker2Token,
    );
    expect(second.status).toBe(200);
    const overlaps = second.body.overlaps as Array<Record<string, unknown>>;
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]?.shared_paths).toContain('src/a/file.ts');

    const capsule = await call(
      'get_intent_context',
      { github_repo_id: 11, paths: ['src/a/file.ts'] },
      workerToken,
    );
    expect(capsule.status).toBe(200);
    const active = capsule.body.active_work as Array<Record<string, unknown>>;
    const mine = active.find((row) => row.branch === 'wt/one');
    const peer = active.find((row) => row.branch === 'wt/two');
    expect(mine?.mine).toBe(true);
    // The viewer's own entry is reduced to branch/mine/stale.
    expect(mine).toEqual({ branch: 'wt/one', mine: true });
    expect(peer?.mine).toBe(false);
    expect(peer?.shared).toContain('src/a/file.ts');
  });

  it('cannot spoof viewer_principal_id from the request body', async () => {
    await call(
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'wt/one', outcome_id: 'O-1', paths: ['src/a/'] },
      workerToken,
    );
    const capsule = await call(
      'get_intent_context',
      {
        github_repo_id: 11,
        paths: ['src/a/file.ts'],
        viewer_principal_id: worker2Id,
      },
      workerToken,
    );
    const active = capsule.body.active_work as Array<Record<string, unknown>>;
    expect(active.find((row) => row.branch === 'wt/one')?.mine).toBe(true);
    expect(workerId).not.toBe(worker2Id);
  });

  it('accepts advisory paths outside the outcome but still refuses paths outside it', async () => {
    const accepted = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/adv',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        advisory_paths: ['elsewhere/plan.md'],
      },
      workerToken,
    );
    expect(accepted.status).toBe(200);
    const refused = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/bad',
        outcome_id: 'O-1',
        paths: ['elsewhere/'],
      },
      worker2Token,
    );
    expect(refused.status).not.toBe(200);
    expect(refused.body.error).toBe('SCOPE_EXCEEDS_OUTCOME');

    // Advisory paths never enter the scope gate: reconcile loads only
    // `paths`, and a change outside them still faults.
    const rows = await runtime.db.query(
      `SELECT paths, advisory_paths FROM branch_scopes WHERE branch = 'wt/adv'`,
    );
    expect(rows[0]?.advisory_paths).toEqual(['elsewhere/plan.md']);
    const changedFiles = [{ path: 'elsewhere/plan.md', status: 'modified' as const }];
    const gate = evaluateScopeGate({
      enforcementStatus: 'notify_only',
      defaultBranch: 'main',
      baseBranch: 'main',
      githubRepoId: 11,
      headRepoId: 11,
      prNumber: 1,
      headSha: 'a'.repeat(40),
      headBranch: 'wt/adv',
      filesFingerprintSha256: filesFingerprintSha256(changedFiles),
      changedFiles,
      profile: PROFILE,
      scope: {
        holder_id: workerId,
        holder_github_user_id: 42,
        outcome_id: 'O-1',
        paths: rows[0]?.paths as string[],
      },
      principals: [
        {
          id: workerId,
          role: 'worker',
          github_user_id: 42,
          frozen_at: null,
          unfrozen_at: null,
          revoked_at: null,
        },
      ],
      prAuthorGhId: 42,
      lastSenderGhId: 42,
      exceptions: [],
      outcomes: [],
      constraints: [],
      evidence: [],
      watchTreeShaByConstraint: {},
      now: new Date(),
      headPushedAt: new Date(),
    });
    expect(gate.scopeStatus).not.toBe('ok');
  });

  it('rejects the repo root as an advisory path', async () => {
    const refused = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/root',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        advisory_paths: [''],
      },
      workerToken,
    );
    expect(refused.status).not.toBe(200);
  });

  it('only owners can record operating means or toggle branch claims', async () => {
    const workerMeans = await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'own-checkout',
        message: 'Work only in your own checkout.',
        source_ref: 'agents/rules/GUARD_WORKTREE_PER_LANE.md',
      },
      workerToken,
    );
    expect(workerMeans.status).not.toBe(200);

    const workerFlag = await call('upsert_profile', { branch_claims_enabled: false }, workerToken);
    expect(workerFlag.status).not.toBe(200);

    const ownerMeans = await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'own-checkout',
        message: 'Work only in your own checkout.',
        source_ref: 'agents/rules/GUARD_WORKTREE_PER_LANE.md',
        activities: ['setup', 'edit'],
      },
      ownerToken,
    );
    expect(ownerMeans.status).toBe(200);
    expect(ownerMeans.body.means_key).toBe('own-checkout');

    const tooLong = await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'own-checkout',
        message: 'x'.repeat(281),
        source_ref: 'agents/rules/GUARD_WORKTREE_PER_LANE.md',
      },
      ownerToken,
    );
    expect(tooLong.status).not.toBe(200);

    const capsule = await call(
      'get_intent_context',
      { github_repo_id: 11, paths: ['src/a/file.ts'], include_session: true },
      workerToken,
    );
    const session = capsule.body.session as { operating_means: Array<Record<string, unknown>> };
    expect(session.operating_means).toEqual([
      expect.objectContaining({
        means_key: 'own-checkout',
        standing: 'provisional',
        source_ref: 'agents/rules/GUARD_WORKTREE_PER_LANE.md',
      }),
    ]);
  });

  it('delivers only the latest active unexpired means entry per key', async () => {
    await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'heavy-jobs',
        message: 'First version.',
        source_ref: 'tools/heavy.md',
      },
      ownerToken,
    );
    await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'heavy-jobs',
        message: 'Second version wins.',
        source_ref: 'tools/heavy.md',
      },
      ownerToken,
    );
    await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'gone',
        message: 'Expired entry.',
        source_ref: 'tools/gone.md',
        expires_at: '2020-01-01T00:00:00.000Z',
      },
      ownerToken,
    );
    const capsule = await call(
      'get_intent_context',
      { github_repo_id: 11, paths: ['src/a/file.ts'], include_session: true },
      workerToken,
    );
    const session = capsule.body.session as { operating_means: Array<Record<string, unknown>> };
    expect(session.operating_means).toEqual([
      expect.objectContaining({ means_key: 'heavy-jobs', message: 'Second version wins.' }),
    ]);

    const listed = await call('list_notes', { kind: 'means' }, workerToken);
    expect(listed.status).toBe(200);
    const notes = listed.body.notes as Array<Record<string, unknown>>;
    expect(notes).toHaveLength(3);
    expect(notes[0]).toMatchObject({ means_key: 'gone', standing: 'provisional' });
  });

  it('owner can disable and re-enable branch claims via upsert_profile', async () => {
    const disabled = await call('upsert_profile', { branch_claims_enabled: false }, ownerToken);
    expect(disabled.status).toBe(200);
    expect(disabled.body.branch_claims_enabled).toBe(false);
    const refused = await call(
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'wt/one', outcome_id: 'O-1', paths: ['src/a/'] },
      workerToken,
    );
    expect(refused.body.branch_claims_enabled).toBe(false);
    expect(refused.body.claimed).toBe(false);

    const enabled = await call('upsert_profile', { branch_claims_enabled: true }, ownerToken);
    expect(enabled.body.branch_claims_enabled).toBe(true);
    const claimed = await call(
      'claim_branch_scope',
      { github_repo_id: 11, branch: 'wt/one', outcome_id: 'O-1', paths: ['src/a/'] },
      workerToken,
    );
    expect(claimed.status).toBe(200);
    expect(claimed.body.scope_id).toBeTruthy();
  });

  it('validates claim coordination fields', async () => {
    const badSha = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/bad-sha',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        base_sha: 'not hex at all!!',
      },
      workerToken,
    );
    expect(badSha.status).not.toBe(200);
    expect(badSha.body.error).toBe('VALIDATION_ERROR');

    const badHost = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/bad-host',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        host: 'my mac with spaces',
      },
      workerToken,
    );
    expect(badHost.status).not.toBe(200);
    expect(badHost.body.error).toBe('VALIDATION_ERROR');

    const longRef = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/long-ref',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        external_ref: 'x'.repeat(129),
      },
      workerToken,
    );
    expect(longRef.status).not.toBe(200);
    expect(longRef.body.error).toBe('VALIDATION_ERROR');
  });

  it('rejects overlong branch, paths and advisory_paths entries', async () => {
    const longBranch = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'b'.repeat(256),
        outcome_id: 'O-1',
        paths: ['src/a/'],
      },
      workerToken,
    );
    expect(longBranch.status).not.toBe(200);
    expect(longBranch.body.error).toBe('VALIDATION_ERROR');

    const longPath = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/long-path',
        outcome_id: 'O-1',
        paths: [`src/${'x'.repeat(509)}`],
      },
      workerToken,
    );
    expect(longPath.status).not.toBe(200);
    expect(longPath.body.error).toBe('VALIDATION_ERROR');

    const longAdvisory = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/long-advisory',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        advisory_paths: [`src/${'y'.repeat(509)}`],
      },
      workerToken,
    );
    expect(longAdvisory.status).not.toBe(200);
    expect(longAdvisory.body.error).toBe('VALIDATION_ERROR');

    const atLimits = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'b'.repeat(255),
        outcome_id: 'O-1',
        paths: [`src/${'x'.repeat(508)}`],
        advisory_paths: [`elsewhere/${'y'.repeat(502)}`],
      },
      workerToken,
    );
    expect(atLimits.status).toBe(200);
  });

  it('a re-claim can clear expires_at explicitly', async () => {
    const first = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/expires',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        expires_at: '2999-01-01T00:00:00.000Z',
      },
      workerToken,
    );
    expect(first.status).toBe(200);
    const cleared = await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'wt/expires',
        outcome_id: 'O-1',
        paths: ['src/a/'],
        expires_at: null,
      },
      workerToken,
    );
    expect(cleared.status).toBe(200);
    const rows = await runtime.db.query(
      `SELECT expires_at FROM branch_scopes WHERE branch = 'wt/expires'`,
    );
    expect(rows[0]?.expires_at).toBeNull();
  });

  it('returns SCOPE_HELD (not 500) when a competing scope appears between lookup and insert', async () => {
    // Simulate the race: worker2's scope exists in the DB (the "winner"),
    // but the loser's lookup does not see it. The insert then hits the
    // unique index. The engine must surface SCOPE_HELD and must not write
    // a scope, event, or PR re-queue for the loser.
    const branch = 'wt/race';
    const winnerScopeId = 'scp_winner_race';
    await runtime.db.query(
      `INSERT INTO branch_scopes (project_id, id, github_repo_id, branch, holder_id, outcome_id, decision_id, contender_id, external_ref, paths, advisory_paths, claimed_at, expires_at, base_sha, host)
       VALUES ((SELECT id FROM projects LIMIT 1), $1, $2, $3, $4, $5, NULL, NULL, $6, $7::jsonb, $8::jsonb, now(), NULL, NULL, NULL)`,
      [
        winnerScopeId,
        11,
        branch,
        worker2Id,
        'O-1',
        'PC-WINNER',
        JSON.stringify(['src/winner/']),
        JSON.stringify([]),
      ],
    );

    // Mark an open PR so we can detect an accidental re-queue.
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         project_id, github_repo_id, pr_number, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation, next_run_at
       )
       VALUES ((SELECT id FROM projects LIMIT 1), 11, 77, 11, 'deadbeef', $1, 'main', 1, 1, 'open', false, 0, now())`,
      [branch],
    );

    const wrap = (client: SqlClient): SqlClient => ({
      query: async <T extends QueryResultRow = QueryResultRow>(
        sql: string,
        params: unknown[] = [],
      ) => {
        // Hide the competing open scope from the existence lookup so the
        // claim falls through to the INSERT, which then conflicts on the
        // real unique index.
        if (
          sql.includes('FROM branch_scopes') &&
          sql.includes('github_repo_id = $2') &&
          sql.includes('branch = $3') &&
          sql.includes('closed_at IS NULL') &&
          !sql.includes('holder_id')
        ) {
          return [] as T[];
        }
        return client.query<T>(sql, params);
      },
      exec: (sql: string) => client.exec(sql),
      transaction: async <T>(fn: (tx: SqlClient) => Promise<T>) =>
        client.transaction((tx) => fn(wrap(tx))),
      close: () => client.close(),
    });

    const racingRuntime = createRuntime(wrap(runtime.db), runtime.github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
    });

    const result = await handleHttpTool(
      racingRuntime,
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch,
        outcome_id: 'O-1',
        paths: ['src/loser/'],
      },
      auth(workerToken),
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      error: 'SCOPE_HELD',
      message: 'Branch scope is held by another principal',
    });

    // Winner's scope unchanged.
    const scopes = await runtime.db.query(
      `SELECT id, holder_id, paths, closed_at FROM branch_scopes WHERE project_id = (SELECT id FROM projects LIMIT 1) AND github_repo_id = 11 AND branch = $1`,
      [branch],
    );
    expect(scopes).toHaveLength(1);
    expect(scopes[0]?.id).toBe(winnerScopeId);
    expect(scopes[0]?.holder_id).toBe(worker2Id);
    expect(scopes[0]?.closed_at).toBeNull();
    expect(scopes[0]?.paths).toEqual(['src/winner/']);

    // No scope_claimed event written for the loser.
    const events = await runtime.db.query(
      `SELECT kind, ref_id, principal_id FROM events WHERE project_id = (SELECT id FROM projects LIMIT 1) AND kind = 'scope_claimed'`,
    );
    expect(events).toHaveLength(0);

    // No PR re-queue.
    const pr = await runtime.db.query(
      `SELECT needs_eval, eval_generation FROM pr_evaluations WHERE project_id = (SELECT id FROM projects LIMIT 1) AND github_repo_id = 11 AND pr_number = 77`,
    );
    expect(pr[0]?.needs_eval).toBe(false);
    expect(Number(pr[0]?.eval_generation)).toBe(0);
  });

  it('rejects context_keys of the wrong type', async () => {
    const asString = await call(
      'get_intent_context',
      { github_repo_id: 11, paths: ['src/a/file.ts'], context_keys: 'src-context' },
      workerToken,
    );
    expect(asString.status).not.toBe(200);
    expect(asString.body.error).toBe('VALIDATION_ERROR');

    const badEntry = await call(
      'get_intent_context',
      { github_repo_id: 11, paths: ['src/a/file.ts'], context_keys: [123] },
      workerToken,
    );
    expect(badEntry.status).not.toBe(200);
    expect(badEntry.body.error).toBe('VALIDATION_ERROR');
  });

  it('limits source_ref and host length on means notes', async () => {
    const longSource = await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'long-source',
        message: 'Guidance.',
        source_ref: 'x'.repeat(513),
      },
      ownerToken,
    );
    expect(longSource.status).not.toBe(200);

    const longHost = await call(
      'record_note',
      {
        kind: 'means',
        means_key: 'long-host',
        message: 'Guidance.',
        source_ref: 'docs/x.md',
        host: 'h'.repeat(129),
      },
      ownerToken,
    );
    expect(longHost.status).not.toBe(200);
  });
});
