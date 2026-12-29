import type { QueryResultRow, SqlClient } from '@intentmeans/db';
import {
  acceptInvite,
  createInvite,
  createRuntime,
  handleHttpTool,
  issueTokenForPrincipal,
  listTokens,
  type Runtime,
  requireProjectOwner,
  revokeMember,
  revokeToken,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

/**
 * Wrap a client so INSERTs into `events` for `kind` fail, including the
 * client handed to the transaction callback. This forces recordEvent to
 * throw after the token INSERT/UPDATE has run inside the transaction;
 * only a real transaction rollback can leave the TOKENS table untouched.
 */
function withFailingEvent(db: SqlClient, kind: string): SqlClient {
  const wrap = (client: SqlClient): SqlClient => ({
    query: async <T extends QueryResultRow = QueryResultRow>(
      sql: string,
      params: unknown[] = [],
    ) => {
      if (sql.includes('INSERT INTO events') && params[1] === kind) {
        throw new Error('forced event-insert failure');
      }
      return client.query<T>(sql, params);
    },
    exec: (sql: string) => client.exec(sql),
    transaction: async <T>(fn: (tx: SqlClient) => Promise<T>) =>
      client.transaction((tx) => fn(wrap(tx))),
    close: () => client.close(),
  });
  return wrap(db);
}

describe('admin token issue/revoke atomicity', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let projectId: string;
  let ownerSession: { githubUserId: number; login: string; oauthToken: string };
  let workerSession: { githubUserId: number; login: string; oauthToken: string };

  beforeEach(async () => {
    const db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedUser('oauth-worker', { id: 2, login: 'worker' });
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
      { name: 'Demo', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    projectId = (created.body as { project_id: string }).project_id;

    ownerSession = { githubUserId: 1, login: 'owner', oauthToken: 'oauth-owner' };
    workerSession = { githubUserId: 2, login: 'worker', oauthToken: 'oauth-worker' };
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function tokenCount(): Promise<number> {
    const rows = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tokens WHERE project_id = $1`,
      [projectId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async function eventCount(kind: string, refId?: string): Promise<number> {
    const rows = refId
      ? await runtime.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM events WHERE project_id = $1 AND kind = $2 AND ref_id = $3`,
          [projectId, kind, refId],
        )
      : await runtime.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM events WHERE project_id = $1 AND kind = $2`,
          [projectId, kind],
        );
    return Number(rows[0]?.n ?? 0);
  }

  it('forced event-insert failure on issue leaves no new token row and no audit event', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const before = await tokenCount();

    await expect(
      issueTokenForPrincipal(
        withFailingEvent(runtime.db, 'admin_token_issued'),
        projectId,
        owner.principalId,
        owner.principalId,
      ),
    ).rejects.toThrow('forced event-insert failure');

    expect(await tokenCount()).toBe(before);
    expect(await eventCount('admin_token_issued')).toBe(0);
  });

  it('forced event-insert failure on revoke leaves the token active and writes no audit event', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const issued = await issueTokenForPrincipal(
      runtime.db,
      projectId,
      owner.principalId,
      owner.principalId,
    );

    await expect(
      revokeToken(
        withFailingEvent(runtime.db, 'admin_token_revoked'),
        projectId,
        issued.token_record.id,
        owner.principalId,
      ),
    ).rejects.toThrow('forced event-insert failure');

    const rows = await runtime.db.query<{ revoked_at: string | null }>(
      `SELECT revoked_at FROM tokens WHERE project_id = $1 AND id = $2`,
      [projectId, issued.token_record.id],
    );
    expect(rows[0]?.revoked_at).toBeNull();
    const listed = await listTokens(runtime.db, projectId);
    expect(listed.find((t) => t.id === issued.token_record.id)?.status).toBe('active');
    expect(await eventCount('admin_token_revoked', issued.token_record.id)).toBe(0);

    // The token is genuinely still active: a normal revoke now succeeds.
    const revoked = await revokeToken(
      runtime.db,
      projectId,
      issued.token_record.id,
      owner.principalId,
    );
    expect(revoked.status).toBe('revoked');
    expect(await eventCount('admin_token_revoked', issued.token_record.id)).toBe(1);
  });

  it('two concurrent revokes give exactly one success, one VALIDATION_ERROR, and one audit event', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const issued = await issueTokenForPrincipal(
      runtime.db,
      projectId,
      owner.principalId,
      owner.principalId,
    );

    const results = await Promise.allSettled([
      revokeToken(runtime.db, projectId, issued.token_record.id, owner.principalId),
      revokeToken(runtime.db, projectId, issued.token_record.id, owner.principalId),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as {
      code?: string;
      message?: string;
    };
    expect(reason.code).toBe('VALIDATION_ERROR');
    expect(reason.message).toBe('Token is already revoked');

    expect(await eventCount('admin_token_revoked', issued.token_record.id)).toBe(1);
    const rows = await runtime.db.query<{ revoked_at: string | null }>(
      `SELECT revoked_at FROM tokens WHERE project_id = $1 AND id = $2`,
      [projectId, issued.token_record.id],
    );
    expect(rows[0]?.revoked_at).not.toBeNull();
  });

  it('issuing for a revoked member still fails and creates no token row', async () => {
    const owner = await requireProjectOwner(runtime.db, ownerSession, projectId);
    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role: 'worker',
      githubLogin: 'worker',
      resolver: github,
      oauthToken: ownerSession.oauthToken,
    });
    const accepted = await acceptInvite(runtime.db, workerSession, invite.id);
    await revokeMember(runtime.db, projectId, accepted.principal.principal_id, owner.principalId);

    const before = await tokenCount();
    await expect(
      issueTokenForPrincipal(
        runtime.db,
        projectId,
        accepted.principal.principal_id,
        owner.principalId,
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Cannot issue a token for a revoked member',
    });
    expect(await tokenCount()).toBe(before);
    expect(await eventCount('admin_token_issued')).toBe(0);
  });
});
