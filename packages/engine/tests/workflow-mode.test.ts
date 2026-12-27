import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  runEnforcementAudit,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const BEFORE = '1111111111111111111111111111111111111111';
const AFTER = '2222222222222222222222222222222222222222';
const ZERO = '0000000000000000000000000000000000000000';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
};

type TrunkPayload = {
  github_repo_id: number;
  before: string;
  after: string;
  changed_paths: string[];
  matched_constraint_ids: string[];
  hard_constraint_touched: boolean;
  evaluation_complete: boolean;
  path_source: string;
};

describe('workflow_mode with PGLite', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let ownerId: string;
  let workerToken: string;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.seedRepo({
      id: 12,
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
    ownerToken = (created.body as { token: string }).token;
    ownerId = (created.body as { owner_principal_id: string }).owner_principal_id;
    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    workerToken = (worker.body as { token: string }).token;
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
            id: 'C-1',
            invariant: 'Auth remains reviewed',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'active',
          },
          {
            id: 'C-2',
            invariant: 'Docs stay plain',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/docs/' }],
            surface: 'owner_review',
            blocks_merge: false,
            status: 'active',
          },
          {
            id: 'C-RET',
            invariant: 'Retired auth rule',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'retired',
          },
          {
            id: 'C-OTHER',
            invariant: 'Other repo rule',
            watch_paths: [{ github_repo_id: 999, prefix: 'packages/other/' }],
            surface: 'owner_review',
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

  it('defaults to pr_gated on register and returns workflow_mode', async () => {
    const registered = await registerRepo();
    expect(registered.status).toBe(200);
    expect((registered.body as { workflow_mode: string }).workflow_mode).toBe('pr_gated');
    const rows = await runtime.db.query(
      `SELECT workflow_mode FROM project_repos WHERE github_repo_id = 11`,
    );
    expect(rows[0]?.workflow_mode).toBe('pr_gated');
  });

  it('registers explicit trunk_direct', async () => {
    const registered = await registerRepo({ workflow_mode: 'trunk_direct' });
    expect(registered.status).toBe(200);
    expect((registered.body as { workflow_mode: string }).workflow_mode).toBe('trunk_direct');
  });

  it('rejects invalid workflow_mode before any write', async () => {
    const registered = await registerRepo({ workflow_mode: 'direct' });
    expect(registered.status).toBe(422);
    expect((registered.body as { error: string }).error).toBe('VALIDATION_ERROR');
    const rows = await runtime.db.query(`SELECT id FROM project_repos WHERE github_repo_id = 11`);
    expect(rows).toHaveLength(0);
  });

  it('forbids workers from registering a repo', async () => {
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      {
        github_repo_id: 11,
        installation_id: 22,
        github_oauth_token: 'oauth-owner',
        workflow_mode: 'trunk_direct',
      },
      auth(workerToken),
    );
    expect(registered.status).toBe(403);
    const rows = await runtime.db.query(`SELECT id FROM project_repos WHERE github_repo_id = 11`);
    expect(rows).toHaveLength(0);
  });

  it('preserves workflow_mode when re-registering with it omitted', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    const again = await registerRepo();
    expect(again.status).toBe(200);
    expect((again.body as { workflow_mode: string }).workflow_mode).toBe('trunk_direct');
  });

  it('records workflow_mode_changed when an active repo changes mode', async () => {
    await registerRepo();
    const changed = await registerRepo({ workflow_mode: 'trunk_direct' });
    expect((changed.body as { workflow_mode: string }).workflow_mode).toBe('trunk_direct');
    const events = await runtime.db.query(
      `SELECT kind, principal_id, payload FROM events WHERE kind = 'workflow_mode_changed'`,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.principal_id).toBe(ownerId);
    expect(parsePayload(events[0]?.payload)).toEqual({
      github_repo_id: 11,
      from: 'pr_gated',
      to: 'trunk_direct',
    });
  });

  it('refuses moving an enforced repo to trunk_direct until notify_only', async () => {
    await registerRepo();
    github.setDefaultBranchProtection('protected');
    github.protection = { ok: true, reasons: [] };
    const enforced = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(enforced.status).toBe(200);

    const refused = await registerRepo({ workflow_mode: 'trunk_direct' });
    expect(refused.status).toBe(422);
    expect((refused.body as { error: string }).error).toBe('VALIDATION_ERROR');
    expect((refused.body as { message: string }).message).toMatch(/notify_only/);
    const rows = await runtime.db.query(
      `SELECT workflow_mode, enforcement_status FROM project_repos WHERE github_repo_id = 11`,
    );
    expect(rows[0]?.workflow_mode).toBe('pr_gated');
    expect(rows[0]?.enforcement_status).toBe('enforced');
    const events = await runtime.db.query(
      `SELECT id FROM events WHERE kind = 'workflow_mode_changed'`,
    );
    expect(events).toHaveLength(0);
  });

  it('refuses enforced enforcement for trunk_direct repos naming them, but allows notify_only', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    const enforced = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'enforced' },
      auth(ownerToken),
    );
    expect(enforced.status).toBe(422);
    expect((enforced.body as { error: string }).error).toBe('VALIDATION_ERROR');
    expect((enforced.body as { message: string }).message).toContain('simnova/demo');
    const rows = await runtime.db.query(
      `SELECT enforcement_status FROM project_repos WHERE github_repo_id = 11`,
    );
    expect(rows[0]?.enforcement_status).toBe('notify_only');

    const notify = await handleHttpTool(
      runtime,
      'set_enforcement_status',
      { enforcement_status: 'notify_only' },
      auth(ownerToken),
    );
    expect(notify.status).toBe(200);
  });

  it('resets an archived repo to pr_gated when re-activated with workflow_mode omitted', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    const archived = await handleHttpTool(
      runtime,
      'unregister_repo',
      { github_repo_id: 11 },
      auth(ownerToken),
    );
    expect(archived.status).toBe(200);
    const again = await registerRepo();
    expect((again.body as { workflow_mode: string }).workflow_mode).toBe('pr_gated');
    expect((again.body as { enforcement_status: string }).enforcement_status).toBe('notify_only');
  });

  it('marks unprotected pr_gated as degraded and trunk_direct as not degraded', async () => {
    github.setDefaultBranchProtection('unprotected', ['direct pushes allowed']);
    await registerRepo();
    let status = await handleHttpTool(
      runtime,
      'get_repo_status',
      { github_repo_id: 11 },
      auth(ownerToken),
    );
    let repo = (
      status.body as {
        repos: Array<{
          workflow_mode: string;
          default_branch_protection: { status: string; degraded: boolean };
        }>;
      }
    ).repos[0];
    expect(repo?.workflow_mode).toBe('pr_gated');
    expect(repo?.default_branch_protection.status).toBe('unprotected');
    expect(repo?.default_branch_protection.degraded).toBe(true);

    const changed = await registerRepo({ workflow_mode: 'trunk_direct' });
    expect(changed.status).toBe(200);
    status = await handleHttpTool(
      runtime,
      'get_repo_status',
      { github_repo_id: 11 },
      auth(ownerToken),
    );
    repo = (
      status.body as {
        repos: Array<{
          workflow_mode: string;
          default_branch_protection: { status: string; degraded: boolean };
        }>;
      }
    ).repos[0];
    expect(repo?.workflow_mode).toBe('trunk_direct');
    expect(repo?.default_branch_protection.status).toBe('unprotected');
    expect(repo?.default_branch_protection.degraded).toBe(false);

    const capsule = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11 },
      auth(workerToken),
    );
    const capsuleRepo = (
      capsule.body as {
        repos: Array<{ workflow_mode: string; default_branch_protection: { degraded: boolean } }>;
      }
    ).repos[0];
    expect(capsuleRepo?.workflow_mode).toBe('trunk_direct');
    expect(capsuleRepo?.default_branch_protection.degraded).toBe(false);
  });

  it('audit flags pr_gated repos and leaves trunk_direct repos alone', async () => {
    await registerRepo();
    await registerRepo({ github_repo_id: 12, workflow_mode: 'trunk_direct' });
    await runtime.db.query(
      `UPDATE project_repos SET enforcement_status = 'enforced' WHERE github_repo_id IN (11, 12)`,
    );
    github.setDefaultBranchProtection('unprotected', ['direct pushes allowed']);
    github.protection = { ok: false, reasons: ['protection missing'] };

    await runEnforcementAudit(runtime);

    const rows = await runtime.db.query(
      `SELECT github_repo_id, enforcement_status, workflow_mode FROM project_repos ORDER BY github_repo_id ASC`,
    );
    expect(rows.map((r) => [r.github_repo_id, r.enforcement_status, r.workflow_mode])).toEqual([
      [11, 'unprotected', 'pr_gated'],
      [12, 'enforced', 'trunk_direct'],
    ]);
    const events = await runtime.db.query(
      `SELECT ref_id FROM events WHERE kind = 'enforcement_changed'`,
    );
    expect(events.map((e) => e.ref_id)).toEqual(['simnova/demo']);
  });

  it('evaluates a trunk push from the payload with a matching blocking constraint', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await deliverPush({
      commits: [{ added: [], modified: ['packages/auth/login.ts'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      github_repo_id: 11,
      before: BEFORE,
      after: AFTER,
      changed_paths: ['packages/auth/login.ts'],
      matched_constraint_ids: ['C-1'],
      hard_constraint_touched: true,
      evaluation_complete: true,
      path_source: 'payload',
    });
    expect(await loadEvents('direct_push_fault')).toHaveLength(0);
  });

  it('evaluates a trunk push with no matching constraint', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await deliverPush({
      commits: [{ added: [], modified: ['README.md'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.matched_constraint_ids).toEqual([]);
    expect(events[0]?.hard_constraint_touched).toBe(false);
    expect(events[0]?.evaluation_complete).toBe(true);
  });

  it('does not match retired constraints or another repo watch paths', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await deliverPush(
      {
        commits: [{ added: ['packages/other/thing.ts'], modified: [], removed: [] }],
      },
      'd-other',
    );
    let events = await loadTrunkEvents();
    expect(events[0]?.matched_constraint_ids).toEqual([]);
    expect(events[0]?.hard_constraint_touched).toBe(false);

    await deliverPush(
      {
        after: '3333333333333333333333333333333333333333',
        commits: [{ added: [], modified: ['packages/auth/login.ts'], removed: [] }],
      },
      'd-auth-retired-check',
    );
    events = await loadTrunkEvents();
    expect(events[1]?.matched_constraint_ids).toEqual(['C-1']);
  });

  it('treats a pathless blocking constraint as always touched on a trunk push', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await replaceIntentConstraints([
      {
        id: 'C-GLOBAL',
        invariant: 'Global owner review',
        watch_paths: [],
        surface: 'owner_review',
        blocks_merge: true,
        status: 'active',
      },
      {
        id: 'C-NOTE',
        invariant: 'Global note',
        watch_paths: [],
        surface: 'owner_review',
        blocks_merge: false,
        status: 'active',
      },
    ]);
    await deliverPush({
      commits: [{ added: [], modified: ['README.md'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.matched_constraint_ids).toEqual(['C-GLOBAL', 'C-NOTE']);
    expect(events[0]?.hard_constraint_touched).toBe(true);
    expect(events[0]?.evaluation_complete).toBe(true);
  });

  it('does not treat a constraint scoped only to another repo as pathless', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await replaceIntentConstraints([
      {
        id: 'C-OTHER',
        invariant: 'Other repo rule',
        watch_paths: [{ github_repo_id: 999, prefix: 'packages/other/' }],
        surface: 'owner_review',
        blocks_merge: true,
        status: 'active',
      },
    ]);
    await deliverPush({
      commits: [{ added: [], modified: ['README.md'], removed: [] }],
    });
    let events = await loadTrunkEvents();
    expect(events[0]?.matched_constraint_ids).toEqual([]);
    expect(events[0]?.hard_constraint_touched).toBe(false);

    // Incomplete evaluation must not fail closed for this repo either:
    // the blocking constraint watches only the other repo.
    github.failCompareCommits = true;
    await deliverPush(
      {
        after: '4444444444444444444444444444444444444444',
        commits: undefined,
      },
      'd-other-incomplete',
    );
    events = await loadTrunkEvents();
    expect(events[1]?.matched_constraint_ids).toEqual([]);
    expect(events[1]?.hard_constraint_touched).toBe(false);
    expect(events[1]?.evaluation_complete).toBe(false);
  });

  it('matches a blocks_merge false constraint without hard touch', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await deliverPush({
      commits: [{ added: [], modified: ['packages/docs/guide.md'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.matched_constraint_ids).toEqual(['C-2']);
    expect(events[0]?.hard_constraint_touched).toBe(false);
  });

  it('counts removed files as changed paths', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await deliverPush({
      commits: [{ added: [], modified: [], removed: ['packages/auth/old.ts'] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.changed_paths).toEqual(['packages/auth/old.ts']);
    expect(events[0]?.matched_constraint_ids).toEqual(['C-1']);
  });

  it('unions both compares for a forced push and counts rename sources', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    github.compares.set(`simnova/demo:${BEFORE}...${AFTER}`, [
      { filename: 'packages/auth/forward.ts', status: 'modified' },
    ]);
    github.compares.set(`simnova/demo:${AFTER}...${BEFORE}`, [
      { filename: 'packages/auth/dropped.ts', status: 'modified' },
      { filename: 'src/new.ts', status: 'renamed', previous_filename: 'src/old.ts' },
    ]);
    await deliverPush({
      forced: true,
      commits: [{ added: [], modified: ['packages/auth/from-payload.ts'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.changed_paths).toEqual([
      'packages/auth/dropped.ts',
      'packages/auth/forward.ts',
      'src/new.ts',
      'src/old.ts',
    ]);
    expect(events[0]?.path_source).toBe('compare');
    expect(events[0]?.evaluation_complete).toBe(true);
    expect(events[0]?.matched_constraint_ids).toEqual(['C-1']);
  });

  it('falls back to compare when payload commits are missing', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    github.compares.set(`simnova/demo:${BEFORE}...${AFTER}`, [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPush({ commits: undefined });
    const events = await loadTrunkEvents();
    expect(events[0]?.path_source).toBe('compare');
    expect(events[0]?.changed_paths).toEqual(['packages/auth/login.ts']);
    expect(events[0]?.matched_constraint_ids).toEqual(['C-1']);
  });

  it('uses commit files and marks incomplete when before is all zeros', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    github.commitFiles.set(`simnova/demo:${AFTER}`, [
      { filename: 'packages/auth/from-commit.ts', status: 'modified' },
    ]);
    await deliverPush({
      before: ZERO,
      commits: [{ added: [], modified: ['packages/auth/from-payload.ts'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.path_source).toBe('commit');
    expect(events[0]?.evaluation_complete).toBe(false);
    expect(events[0]?.changed_paths).toEqual(['packages/auth/from-commit.ts']);
    expect(events[0]?.hard_constraint_touched).toBe(true);
  });

  it('falls back to compare when the payload commits array is empty', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    github.compares.set(`simnova/demo:${BEFORE}...${AFTER}`, [
      { filename: 'packages/auth/login.ts', status: 'modified' },
    ]);
    await deliverPush({ commits: [] });
    const events = await loadTrunkEvents();
    expect(events[0]?.path_source).toBe('compare');
    expect(events[0]?.evaluation_complete).toBe(true);
    expect(events[0]?.changed_paths).toEqual(['packages/auth/login.ts']);
    expect(events[0]?.matched_constraint_ids).toEqual(['C-1']);
    expect(events[0]?.hard_constraint_touched).toBe(true);
  });

  it('treats an empty commit (no paths in any commit) as a complete no-touch evaluation', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    // No compares are seeded: falling back to compare would throw in the
    // fake and fail closed, so a complete payload-sourced event proves the
    // empty-but-wellformed payload was trusted.
    await deliverPush({ commits: [{ added: [], modified: [], removed: [] }] });
    const events = await loadTrunkEvents();
    expect(events[0]?.path_source).toBe('payload');
    expect(events[0]?.evaluation_complete).toBe(true);
    expect(events[0]?.changed_paths).toEqual([]);
    expect(events[0]?.matched_constraint_ids).toEqual([]);
    expect(events[0]?.hard_constraint_touched).toBe(false);
  });

  it('evaluates a SHA-256 (64-hex) trunk push from the payload', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    const before256 = 'a'.repeat(64);
    const after256 = 'b'.repeat(64);
    await deliverPush({
      before: before256,
      after: after256,
      commits: [{ added: [], modified: ['packages/auth/login.ts'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.before).toBe(before256);
    expect(events[0]?.after).toBe(after256);
    expect(events[0]?.path_source).toBe('payload');
    expect(events[0]?.evaluation_complete).toBe(true);
    expect(events[0]?.matched_constraint_ids).toEqual(['C-1']);
    expect(events[0]?.hard_constraint_touched).toBe(true);
  });

  it('fails closed when the reverse compare of a forced push is unavailable', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    github.compares.set(`simnova/demo:${BEFORE}...${AFTER}`, [
      { filename: 'packages/auth/forward.ts', status: 'modified' },
    ]);
    // No reverse compare seeded: the fake throws for AFTER...BEFORE, so the
    // dropped-by-rewrite paths cannot be fully determined.
    await deliverPush({
      forced: true,
      commits: [{ added: [], modified: ['packages/auth/from-payload.ts'], removed: [] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.path_source).toBe('partial');
    expect(events[0]?.evaluation_complete).toBe(false);
    expect(events[0]?.changed_paths).toEqual([
      'packages/auth/forward.ts',
      'packages/auth/from-payload.ts',
    ]);
    expect(events[0]?.matched_constraint_ids).toEqual(['C-1']);
    expect(events[0]?.hard_constraint_touched).toBe(true);
  });

  it('fails closed when compare fails', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    github.failCompareCommits = true;
    await deliverPush({ commits: undefined });
    const events = await loadTrunkEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.path_source).toBe('partial');
    expect(events[0]?.evaluation_complete).toBe(false);
    expect(events[0]?.changed_paths).toEqual([]);
    expect(events[0]?.matched_constraint_ids).toEqual([]);
    // Fail closed: an active blocking constraint watches this repo.
    expect(events[0]?.hard_constraint_touched).toBe(true);
    expect(await loadEvents('direct_push_fault')).toHaveLength(0);
  });

  it('fails closed when compare is truncated, keeping payload paths', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    github.compares.set(
      `simnova/demo:${BEFORE}...${AFTER}`,
      Array.from({ length: 300 }, (_, i) => ({
        filename: `src/file-${i}.ts`,
        status: 'modified' as const,
      })),
    );
    await deliverPush({
      commits: [{ added: [], modified: ['packages/auth/login.ts'] }],
    });
    const events = await loadTrunkEvents();
    expect(events[0]?.path_source).toBe('partial');
    expect(events[0]?.evaluation_complete).toBe(false);
    expect(events[0]?.changed_paths).toContain('packages/auth/login.ts');
    expect(events[0]?.changed_paths).toContain('src/file-0.ts');
    expect(events[0]?.changed_paths).toHaveLength(301);
    expect(events[0]?.matched_constraint_ids).toEqual(['C-1']);
    expect(events[0]?.hard_constraint_touched).toBe(true);
  });

  it('records nothing for pushes to other branches', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await deliverPush({
      ref: 'refs/heads/feature',
      commits: [{ added: [], modified: ['packages/auth/login.ts'], removed: [] }],
    });
    expect(await loadTrunkEvents()).toHaveLength(0);
    expect(await loadEvents('direct_push_fault')).toHaveLength(0);
  });

  it('records one trunk event for a duplicate delivery', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    const payload = {
      commits: [{ added: [], modified: ['packages/auth/login.ts'], removed: [] }],
    };
    await deliverPush(payload, 'd-duplicate');
    await deliverPush(payload, 'd-duplicate');
    expect(await loadTrunkEvents()).toHaveLength(1);
  });

  it('records nothing for a zero after sha in trunk mode', async () => {
    await registerRepo({ workflow_mode: 'trunk_direct' });
    await deliverPush({ after: ZERO });
    expect(await loadTrunkEvents()).toHaveLength(0);
  });

  it('keeps pr_gated pushes emitting direct_push_fault and no trunk event', async () => {
    await registerRepo();
    await deliverPush({
      commits: [{ added: [], modified: ['packages/auth/login.ts'], removed: [] }],
    });
    expect(await loadTrunkEvents()).toHaveLength(0);
    const faults = await loadEvents('direct_push_fault');
    expect(faults).toHaveLength(1);
    expect(faults[0]?.ref_id).toBe(AFTER);
  });

  async function replaceIntentConstraints(constraints: Record<string, unknown>[]) {
    const result = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 1,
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
        constraints,
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(result.status).toBe(200);
  }

  async function registerRepo(extra: Record<string, unknown> = {}) {
    const { github_repo_id: repoId = 11, ...rest } = extra;
    return handleHttpTool(
      runtime,
      'register_repo',
      {
        github_repo_id: repoId,
        installation_id: 22,
        github_oauth_token: 'oauth-owner',
        ...rest,
      },
      auth(ownerToken),
    );
  }

  async function deliverPush(overrides: Record<string, unknown> = {}, delivery = 'd-push') {
    const payload = JSON.stringify({
      ref: 'refs/heads/main',
      before: BEFORE,
      after: AFTER,
      commits: [{ added: [], modified: ['packages/auth/login.ts'], removed: [] }],
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 1 },
      ...overrides,
    });
    const result = await handleWebhook(runtime, payload, signedHeaders(payload, delivery, 'push'));
    expect(result.status).toBe(202);
    return result;
  }

  async function loadTrunkEvents(): Promise<TrunkPayload[]> {
    const rows = await runtime.db.query(
      `SELECT ref_id, payload FROM events WHERE kind = 'trunk_push_evaluated' ORDER BY id ASC`,
    );
    return rows.map((row) => {
      expect(row.ref_id).toBeTruthy();
      return parsePayload(row.payload) as TrunkPayload;
    });
  }

  async function loadEvents(kind: string) {
    return runtime.db.query(`SELECT ref_id, payload FROM events WHERE kind = $1 ORDER BY id ASC`, [
      kind,
    ]);
  }

  function parsePayload(value: unknown): Record<string, unknown> {
    if (typeof value === 'string') {
      return JSON.parse(value) as Record<string, unknown>;
    }
    return (value ?? {}) as Record<string, unknown>;
  }
});

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

function signedHeaders(payload: string, delivery: string, event: string): Headers {
  return new Headers({
    'x-hub-signature-256': signGithubPayload('webhook-secret', payload),
    'x-github-delivery': delivery,
    'x-github-event': event,
  });
}
