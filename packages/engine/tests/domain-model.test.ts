import {
  createRuntime,
  handleHttpTool,
  handleMcp,
  type Runtime,
  reconcileOnce,
  SELF_MODEL_PROJECT_ID,
  SELF_MODEL_SEED_VERSION,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('bounded contexts, glossary, capsule, and self-model seed', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await openTestDb();
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('lets owners upsert and archive contexts while workers stay read-only', async () => {
    const tokens = await seedDevConsole(runtime);
    const denied = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'scratch',
        name: 'Scratch',
        purpose: 'Should fail',
        watch_paths: ['tmp/**'],
      },
      auth(tokens.engineer),
    );
    expect(denied.status).toBe(403);

    const created = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'scratch',
        name: 'Scratch',
        purpose: 'Temporary context',
        watch_paths: ['tmp/**'],
        owned_concepts: ['Scratch'],
      },
      auth(tokens.owner),
    );
    expect(created.status).toBe(200);

    const listed = await handleHttpTool(
      runtime,
      'list_bounded_contexts',
      {},
      auth(tokens.engineer),
    );
    expect(listed.status).toBe(200);
    const contexts = (listed.body as { bounded_contexts: Array<{ context_key: string }> })
      .bounded_contexts;
    expect(contexts.some((entry) => entry.context_key === 'scratch')).toBe(true);

    const archived = await handleHttpTool(
      runtime,
      'archive_bounded_context',
      { context_key: 'scratch' },
      auth(tokens.owner),
    );
    expect(archived.status).toBe(200);
    const active = await handleHttpTool(runtime, 'list_bounded_contexts', {}, auth(tokens.owner));
    expect(
      (active.body as { bounded_contexts: Array<{ context_key: string }> }).bounded_contexts.some(
        (entry) => entry.context_key === 'scratch',
      ),
    ).toBe(false);
  });

  it('includes path-matched bounded contexts and glossary terms in get_intent_context', async () => {
    const tokens = await seedDevConsole(runtime);
    const capsule = await handleHttpTool(
      runtime,
      'get_intent_context',
      { paths: ['apps/ui-xr/src/main.ts'] },
      auth(tokens.owner),
    );
    expect(capsule.status).toBe(200);
    const body = capsule.body as {
      bounded_contexts: Array<{ context_key: string }>;
      ubiquitous_language: Array<{ term_key: string; forbidden_aliases: string[] }>;
    };
    expect(body.bounded_contexts[0]?.context_key).toBe('learner-xr-runtime');
    // Path-filtered capsules keep matched-context terms first (with their
    // forbidden_aliases); shared null-context terms (e.g.
    // sealed-human-verdict) are included only while they fit the budget.
    expect(body.ubiquitous_language.some((term) => term.term_key === 'learner-path')).toBe(true);
    expect(
      body.ubiquitous_language.find((term) => term.term_key === 'learner-path')?.forbidden_aliases,
    ).toEqual(['parity harness', 'test scene']);

    const mcp = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'intentmeans_get_intent_context',
          arguments: { paths: ['packages/engine/src/console.ts'] },
        },
      },
      auth(tokens.self_model.owner),
    );
    expect(mcp.status).toBe(200);
    const structured = (
      mcp.body as {
        result: {
          structuredContent: {
            bounded_contexts: Array<{ context_key: string }>;
            ubiquitous_language: Array<{ canonical_term: string; forbidden_aliases: string[] }>;
          };
        };
      }
    ).result.structuredContent;
    expect(structured.bounded_contexts[0]?.context_key).toBe('evidence-attestation');
    expect(
      structured.ubiquitous_language.some((term) =>
        term.forbidden_aliases.includes('sealed verdict'),
      ),
    ).toBe(true);
  });

  it('backfills a missing self-model closer and preserves edited scope and charter', async () => {
    const first = await seedDevConsole(runtime);
    const consoleFor = async (credential: string) => {
      const response = await handleHttpTool(runtime, 'get_console_state', {}, auth(credential));
      expect(response.status).toBe(200);
      return response.body as { viewer: { principal_id: string }; intent: unknown };
    };
    const initial = await consoleFor(first.self_model.closer);
    expect(initial.viewer).toMatchObject({
      role: 'delegated_closer',
      closer_scope: { constraint_ids: ['C-UX-ANTI-SLOP'], surfaces: ['owner_review'] },
    });
    const key = [SELF_MODEL_PROJECT_ID, initial.viewer.principal_id];
    await runtime.db.query('DELETE FROM tokens WHERE project_id = $1 AND principal_id = $2', key);
    await runtime.db.query('DELETE FROM principals WHERE project_id = $1 AND id = $2', key);
    await runtime.db.query(
      "UPDATE intent_versions SET purpose = 'Local charter' WHERE project_id = $1",
      [SELF_MODEL_PROJECT_ID],
    );
    const second = await seedDevConsole(runtime);
    const restored = await consoleFor(second.self_model.closer);
    expect(restored.viewer).toEqual(initial.viewer);
    expect(restored.intent).toMatchObject({ purpose: 'Local charter' });
    const scope = { constraint_ids: ['C-UX-EVIDENCE-SCARCITY'], surfaces: ['owner_review'] };
    await runtime.db.query(
      'UPDATE principals SET closer_scope = $3::jsonb WHERE project_id = $1 AND id = $2',
      [...key, JSON.stringify(scope)],
    );
    const third = await seedDevConsole(runtime);
    expect(third.self_model.closer !== second.self_model.closer).toBe(true);
    const refreshed = await consoleFor(third.self_model.closer);
    expect(refreshed.viewer).toEqual({ ...initial.viewer, closer_scope: scope });
    expect(refreshed.intent).toEqual(restored.intent);
  });

  it('seeds the IntentMeans self-model idempotently and records blast radius contexts', async () => {
    const first = await seedDevConsole(runtime);
    const second = await seedDevConsole(runtime);
    expect(second.self_model.owner).not.toBe(first.self_model.owner);
    expect(second.self_model.owner).toMatch(/^im_[0-9a-f]{64}$/);

    const seed = await runtime.db.query<{ version: number; n: number }>(
      `SELECT version, (SELECT count(*)::int FROM bounded_contexts WHERE project_id = $1) AS n
       FROM self_model_seeds WHERE project_id = $1`,
      [SELF_MODEL_PROJECT_ID],
    );
    expect(Number(seed[0]?.version)).toBe(SELF_MODEL_SEED_VERSION);
    expect(Number(seed[0]?.n)).toBe(6);

    const glossary = await handleHttpTool(
      runtime,
      'list_glossary_terms',
      {},
      auth(second.self_model.owner),
    );
    const terms = (
      glossary.body as {
        glossary_terms: Array<{ canonical_term: string; forbidden_aliases: string[] }>;
      }
    ).glossary_terms;
    expect(terms.map((term) => term.canonical_term)).toEqual(
      expect.arrayContaining([
        'Intent',
        'Means',
        'Contender',
        'Cage Match',
        'Unsealed Automated Evidence',
        'Sealed Human Verdict',
        'Delegated Closer',
        'Project Owner',
        'Stale-Head Guard',
        'Scope Gate',
        'Bounded Context',
        'Agent Persona',
      ]),
    );

    const consoleState = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(second.self_model.engineer),
    );
    const state = consoleState.body as {
      project: { id: string };
      bounded_contexts: Array<{ context_key: string }>;
      ubiquitous_language: unknown[];
      intent: { constraints: Array<{ id: string }> };
    };
    expect(state.project.id).toBe(SELF_MODEL_PROJECT_ID);
    expect(state.bounded_contexts).toHaveLength(6);
    expect(state.intent.constraints.map((constraint) => constraint.id)).toEqual(
      expect.arrayContaining([
        'C-UX-ANTI-SLOP',
        'C-UX-EVIDENCE-SCARCITY',
        'C-UX-NO-BORROWED-LEGITIMACY',
        'C-UX-ENFORCEMENT-FLOOR',
      ]),
    );

    const demoConsole = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(second.engineer),
    );
    const demo = demoConsole.body as {
      pull_requests: Array<{
        blast_radius: { crossed_bounded_contexts: Array<{ context_key: string }> };
      }>;
    };
    expect(
      demo.pull_requests[0]?.blast_radius.crossed_bounded_contexts.map(
        (entry) => entry.context_key,
      ),
    ).toEqual(expect.arrayContaining(['learner-xr-runtime', 'clinical-review-evidence']));
  });

  it('refreshes crossed contexts on open PRs when a bounded context changes', async () => {
    const github = runtime.github as unknown as FakeGithubClient;
    const REPO_ID = 77;
    const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: REPO_ID,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.trees.set(`${REPO_ID}:${HEAD_SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.objects.set(`${REPO_ID}:${HEAD_SHA}:packages/auth`, {
      oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
      typename: 'Tree',
    });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      {
        name: 'Ctx refresh',
        profile: {
          ...DEFAULT_PROFILE,
          surfaces: [
            { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
          ],
          scope_gate: {
            ...DEFAULT_PROFILE.scope_gate,
            path_groups: ['packages/**', 'apps/**'],
            amber_max_files: 2,
            amber_max_path_groups: 2,
            red_max_files: 5,
            protected_deletions: [],
          },
        },
        github_oauth_token: 'oauth-owner',
      },
      new Headers(),
    );
    expect(created.status).toBe(200);
    const { project_id: projectId, token: ownerToken } = created.body as {
      project_id: string;
      token: string;
    };

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    const workerToken = (worker.body as { token: string }).token;

    expect(
      (
        await handleHttpTool(
          runtime,
          'register_repo',
          { github_repo_id: REPO_ID, installation_id: 22, github_oauth_token: 'oauth-owner' },
          auth(ownerToken),
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await handleHttpTool(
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
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await handleHttpTool(
          runtime,
          'claim_branch_scope',
          {
            github_repo_id: REPO_ID,
            branch: 'feat-auth',
            outcome_id: 'O-1',
            paths: ['packages/auth/'],
          },
          auth(workerToken),
        )
      ).status,
    ).toBe(200);

    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation,
         scope_status, proof_status, touched_constraints, details
       ) VALUES ($1,$2,$3,$1,$4,'feat-auth','main',42,42,'open',true,1,null,null,$5::jsonb,$6::jsonb)`,
      [REPO_ID, 7, projectId, HEAD_SHA, JSON.stringify([]), JSON.stringify({})],
    );
    // Closed PR in same project and open PR in another project must not be queued.
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation,
         scope_status, proof_status, touched_constraints, details
       ) VALUES ($1,$2,$3,$1,$4,'feat-closed','main',42,42,'closed',false,5,'ok','verified',$5::jsonb,$6::jsonb)`,
      [
        REPO_ID,
        8,
        projectId,
        HEAD_SHA,
        JSON.stringify([]),
        JSON.stringify({ blast_radius: { crossed_bounded_contexts: [] } }),
      ],
    );
    const other = await handleHttpTool(
      runtime,
      'create_project',
      {
        name: 'Other',
        profile: {
          ...DEFAULT_PROFILE,
          surfaces: [
            { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
          ],
          scope_gate: {
            ...DEFAULT_PROFILE.scope_gate,
            path_groups: ['packages/**'],
            amber_max_files: 2,
            amber_max_path_groups: 2,
            red_max_files: 5,
            protected_deletions: [],
          },
        },
        github_oauth_token: 'oauth-owner',
      },
      new Headers(),
    );
    const otherProjectId = (other.body as { project_id: string }).project_id;
    const otherOwnerToken = (other.body as { token: string }).token;
    const REPO_ID_2 = 78;
    github.seedRepo({
      id: REPO_ID_2,
      full_name: 'simnova/other',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    expect(
      (
        await handleHttpTool(
          runtime,
          'register_repo',
          { github_repo_id: REPO_ID_2, installation_id: 22, github_oauth_token: 'oauth-owner' },
          auth(otherOwnerToken),
        )
      ).status,
    ).toBe(200);
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, needs_eval, eval_generation,
         scope_status, proof_status, touched_constraints, details
       ) VALUES ($1,$2,$3,$1,$4,'feat-other','main',42,42,'open',false,3,'ok','verified',$5::jsonb,$6::jsonb)`,
      [
        REPO_ID_2,
        9,
        otherProjectId,
        HEAD_SHA,
        JSON.stringify([]),
        JSON.stringify({ blast_radius: { crossed_bounded_contexts: [] } }),
      ],
    );
    // A merge group must not be re-queued by context changes.
    await runtime.db.query(
      `INSERT INTO merge_group_evaluations (
         github_repo_id, head_sha, project_id, base_branch, base_sha,
         needs_eval, eval_generation, next_run_at
       ) VALUES ($1,$2,$3,'main','base',false,2,now() + interval '1 hour')`,
      [REPO_ID, HEAD_SHA, projectId],
    );

    github.seedPr('simnova/demo', 7, {
      head_sha: HEAD_SHA,
      head_branch: 'feat-auth',
      base_branch: 'main',
      state: 'open',
    });
    github.files.set('simnova/demo#7', [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);

    await reconcileOnce(runtime, 'eval-initial');

    const consoleBefore = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(consoleBefore.status).toBe(200);
    const before = consoleBefore.body as {
      pull_requests: Array<{
        pr_number: number;
        blast_radius: { crossed_bounded_contexts: Array<{ context_key: string; name: string }> };
      }>;
    };
    const prBefore = before.pull_requests.find((pr) => pr.pr_number === 7);
    expect(prBefore).toBeDefined();
    expect(
      prBefore!.blast_radius.crossed_bounded_contexts.map((ctx) => ctx.context_key),
    ).not.toContain('auth-core');

    // 1. Upsert a context covering a changed file, reconcile: console lists it.
    const upserted = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'auth-core',
        name: 'Auth Core',
        purpose: 'Authentication logic',
        watch_paths: ['packages/auth/**'],
      },
      auth(ownerToken),
    );
    expect(upserted.status).toBe(200);
    const queuedAfterUpsert = await runtime.db.query<{
      needs_eval: boolean;
      eval_generation: number;
    }>(
      `SELECT needs_eval, eval_generation FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [REPO_ID, 7],
    );
    expect(queuedAfterUpsert[0]?.needs_eval).toBe(true);
    expect(Number(queuedAfterUpsert[0]?.eval_generation)).toBeGreaterThan(1);

    await reconcileOnce(runtime, 'eval-after-upsert');
    const consoleAfterUpsert = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(ownerToken),
    );
    const afterUpsert = consoleAfterUpsert.body as {
      pull_requests: Array<{
        pr_number: number;
        blast_radius: { crossed_bounded_contexts: Array<{ context_key: string; name: string }> };
      }>;
    };
    const prAfterUpsert = afterUpsert.pull_requests.find((pr) => pr.pr_number === 7);
    expect(
      prAfterUpsert!.blast_radius.crossed_bounded_contexts.map((ctx) => ctx.context_key),
    ).toContain('auth-core');

    // 2. Rename/change watch_paths of the context, reconcile: console shows new values.
    expect(
      (
        await handleHttpTool(
          runtime,
          'upsert_bounded_context',
          {
            context_key: 'auth-core',
            name: 'Auth Core Renamed',
            purpose: 'Authentication logic',
            watch_paths: ['packages/auth/**'],
          },
          auth(ownerToken),
        )
      ).status,
    ).toBe(200);
    await reconcileOnce(runtime, 'eval-after-rename');
    const consoleAfterRename = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(ownerToken),
    );
    const afterRename = consoleAfterRename.body as {
      pull_requests: Array<{
        pr_number: number;
        blast_radius: { crossed_bounded_contexts: Array<{ context_key: string; name: string }> };
      }>;
    };
    const prAfterRename = afterRename.pull_requests.find((pr) => pr.pr_number === 7);
    const renamedCtx = prAfterRename!.blast_radius.crossed_bounded_contexts.find(
      (ctx) => ctx.context_key === 'auth-core',
    );
    expect(renamedCtx?.name).toBe('Auth Core Renamed');

    // 3. Archive the context, reconcile: it is gone from the PR.
    expect(
      (
        await handleHttpTool(
          runtime,
          'archive_bounded_context',
          { context_key: 'auth-core' },
          auth(ownerToken),
        )
      ).status,
    ).toBe(200);
    await reconcileOnce(runtime, 'eval-after-archive');
    const consoleAfterArchive = await handleHttpTool(
      runtime,
      'get_console_state',
      {},
      auth(ownerToken),
    );
    const afterArchive = consoleAfterArchive.body as {
      pull_requests: Array<{
        pr_number: number;
        blast_radius: { crossed_bounded_contexts: Array<{ context_key: string }> };
      }>;
    };
    const prAfterArchive = afterArchive.pull_requests.find((pr) => pr.pr_number === 7);
    expect(
      prAfterArchive!.blast_radius.crossed_bounded_contexts.map((ctx) => ctx.context_key),
    ).not.toContain('auth-core');

    // 4. Closed PRs, PRs of other projects and merge groups were not queued.
    const closed = await runtime.db.query<{ needs_eval: boolean; eval_generation: number }>(
      `SELECT needs_eval, eval_generation FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [REPO_ID, 8],
    );
    expect(closed[0]?.needs_eval).toBe(false);
    expect(Number(closed[0]?.eval_generation)).toBe(5);

    const otherProject = await runtime.db.query<{ needs_eval: boolean; eval_generation: number }>(
      `SELECT needs_eval, eval_generation FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [REPO_ID_2, 9],
    );
    expect(otherProject[0]?.needs_eval).toBe(false);
    expect(Number(otherProject[0]?.eval_generation)).toBe(3);

    const mg = await runtime.db.query<{ needs_eval: boolean; eval_generation: number }>(
      `SELECT needs_eval, eval_generation FROM merge_group_evaluations WHERE github_repo_id = $1 AND head_sha = $2`,
      [REPO_ID, HEAD_SHA],
    );
    expect(mg[0]?.needs_eval).toBe(false);
    expect(Number(mg[0]?.eval_generation)).toBe(2);
  });
});
