import { createHmac } from 'node:crypto';
import { asIsoOrNull, asJson, asString } from '@intentmeans/db';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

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
    max_pending_prs_per_surface: 10,
  },
};

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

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

describe('exception grant validation and honest revokes', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let workerPrincipalId: string;
  let otherProjectOwnerToken: string;
  let deliverySeq = 0;

  beforeEach(async () => {
    const db = await openTestDb();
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
    github.trees.set(`11:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.refs.set('simnova/demo:feat-auth', SHA);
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

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    expect(worker.status).toBe(200);
    workerToken = (worker.body as { token: string }).token;
    workerPrincipalId = (worker.body as { principal_id: string }).principal_id;

    const other = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Other', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(other.status).toBe(200);
    otherProjectOwnerToken = (other.body as { token: string }).token;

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
          {
            id: 'O-RETIRED',
            observable: 'Retired thing',
            proof: 'No longer relevant',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            status: 'retired',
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

  async function exceptionCount(): Promise<number> {
    const rows = await runtime.db.query(`SELECT COUNT(*)::int AS n FROM exceptions`);
    return Number(rows[0]?.n ?? 0);
  }

  async function exceptionChangedEvents(refId?: string): Promise<number> {
    const rows =
      refId === undefined
        ? await runtime.db.query(
            `SELECT COUNT(*)::int AS n FROM events WHERE kind = 'exception_changed'`,
          )
        : await runtime.db.query(
            `SELECT COUNT(*)::int AS n FROM events WHERE kind = 'exception_changed' AND ref_id = $1`,
            [refId],
          );
    return Number(rows[0]?.n ?? 0);
  }

  async function grant(body: Record<string, unknown>) {
    return handleHttpTool(
      runtime,
      'grant_exception',
      { github_repo_id: 11, ttl_hours: 1, reason: 'because', ...body },
      auth(ownerToken),
    );
  }

  it('rejects malformed paths grants without writing a row or event', async () => {
    const malformed: Array<{ name: string; body: Record<string, unknown> }> = [
      { name: 'missing scope_value', body: { scope_type: 'paths' } },
      { name: 'empty scope_value', body: { scope_type: 'paths', scope_value: {} } },
      {
        name: 'misspelled paths key',
        body: { scope_type: 'paths', scope_value: { path: ['packages/auth/'] } },
      },
      {
        name: 'null scope_value',
        body: { scope_type: 'paths', scope_value: null },
      },
      {
        name: 'array scope_value',
        body: { scope_type: 'paths', scope_value: ['packages/auth/'] },
      },
      {
        name: 'empty paths',
        body: { scope_type: 'paths', scope_value: { paths: [] } },
      },
      {
        name: 'paths is not an array',
        body: { scope_type: 'paths', scope_value: { paths: 'packages/auth/' } },
      },
      {
        name: 'non-string path entry',
        body: { scope_type: 'paths', scope_value: { paths: [42] } },
      },
      {
        name: 'glob path',
        body: { scope_type: 'paths', scope_value: { paths: ['packages/**'] } },
      },
      {
        name: 'parent-traversal path',
        body: { scope_type: 'paths', scope_value: { paths: ['../evil'] } },
      },
      {
        name: 'absolute path',
        body: { scope_type: 'paths', scope_value: { paths: ['/packages/auth/'] } },
      },
      {
        name: 'one valid and one invalid path',
        body: { scope_type: 'paths', scope_value: { paths: ['packages/auth/', 'packages/*'] } },
      },
    ];

    for (const { name, body } of malformed) {
      const before = await exceptionCount();
      const eventsBefore = await exceptionChangedEvents();
      const result = await grant(body);
      expect(result.status, name).toBe(422);
      expect((result.body as { error: string }).error, name).toBe('VALIDATION_ERROR');
      expect(await exceptionCount(), name).toBe(before);
      expect(await exceptionChangedEvents(), name).toBe(eventsBefore);
    }
  });

  it('rejects malformed, unknown, and retired outcome grants without writing anything', async () => {
    const malformed: Array<{
      name: string;
      body: Record<string, unknown>;
      status: number;
      error: string;
    }> = [
      {
        name: 'missing outcome_id',
        body: { scope_type: 'outcome', scope_value: {} },
        status: 422,
        error: 'VALIDATION_ERROR',
      },
      {
        name: 'misspelled outcome key',
        body: { scope_type: 'outcome', scope_value: { outcome: 'O-1' } },
        status: 422,
        error: 'VALIDATION_ERROR',
      },
      {
        name: 'non-string outcome_id',
        body: { scope_type: 'outcome', scope_value: { outcome_id: 42 } },
        status: 422,
        error: 'VALIDATION_ERROR',
      },
      {
        name: 'empty outcome_id',
        body: { scope_type: 'outcome', scope_value: { outcome_id: '' } },
        status: 422,
        error: 'VALIDATION_ERROR',
      },
      {
        name: 'unknown outcome_id',
        body: { scope_type: 'outcome', scope_value: { outcome_id: 'O-NOPE' } },
        status: 404,
        error: 'NOT_FOUND',
      },
      {
        name: 'retired outcome_id',
        body: { scope_type: 'outcome', scope_value: { outcome_id: 'O-RETIRED' } },
        status: 404,
        error: 'NOT_FOUND',
      },
    ];

    for (const { name, body, status, error } of malformed) {
      const before = await exceptionCount();
      const eventsBefore = await exceptionChangedEvents();
      const result = await grant(body);
      expect(result.status, name).toBe(status);
      expect((result.body as { error: string }).error, name).toBe(error);
      expect(await exceptionCount(), name).toBe(before);
      expect(await exceptionChangedEvents(), name).toBe(eventsBefore);
    }
  });

  it('accepts valid paths, repo-wide paths, and a valid outcome', async () => {
    const pathsGrant = await grant({
      scope_type: 'paths',
      scope_value: { paths: ['packages/auth/'] },
    });
    expect(pathsGrant.status).toBe(200);
    const pathsId = (pathsGrant.body as { exception_id: string }).exception_id;
    expect(pathsId).toBeTruthy();

    const wideGrant = await grant({ scope_type: 'paths', scope_value: { paths: [''] } });
    expect(wideGrant.status).toBe(200);

    const outcomeGrant = await grant({
      scope_type: 'outcome',
      scope_value: { outcome_id: 'O-1' },
    });
    expect(outcomeGrant.status).toBe(200);
    const outcomeId = (outcomeGrant.body as { exception_id: string }).exception_id;

    expect(await exceptionCount()).toBe(3);

    const rows = await runtime.db.query(
      `SELECT id, scope_type, scope_value FROM exceptions ORDER BY id`,
    );
    const byId = new Map(rows.map((row) => [asString(row.id), row]));
    expect(asString(byId.get(pathsId)?.scope_type)).toBe('paths');
    expect(asJson<{ paths: string[] }>(byId.get(pathsId)?.scope_value)).toEqual({
      paths: ['packages/auth/'],
    });
    expect(asJson<{ outcome_id: string }>(byId.get(outcomeId)?.scope_value)).toEqual({
      outcome_id: 'O-1',
    });
    const wide = rows.find(
      (row) =>
        asString(row.scope_type) === 'paths' &&
        asJson<{ paths: string[] }>(row.scope_value).paths.includes(''),
    );
    expect(wide).toBeTruthy();
    expect(await exceptionChangedEvents()).toBe(3);
  });

  it('revoke_exception 404s for unknown, already-revoked, and cross-project ids, and events a real revoke', async () => {
    const granted = await grant({
      scope_type: 'paths',
      scope_value: { paths: ['packages/auth/'] },
    });
    expect(granted.status).toBe(200);
    const exceptionId = (granted.body as { exception_id: string }).exception_id;
    expect(await exceptionChangedEvents(exceptionId)).toBe(1);

    const unknown = await handleHttpTool(
      runtime,
      'revoke_exception',
      { exception_id: 'exc_does_not_exist' },
      auth(ownerToken),
    );
    expect(unknown.status).toBe(404);
    expect((unknown.body as { error: string }).error).toBe('NOT_FOUND');

    const crossProject = await handleHttpTool(
      runtime,
      'revoke_exception',
      { exception_id: exceptionId },
      auth(otherProjectOwnerToken),
    );
    expect(crossProject.status).toBe(404);
    expect((crossProject.body as { error: string }).error).toBe('NOT_FOUND');
    const stillActive = await runtime.db.query(`SELECT revoked_at FROM exceptions WHERE id = $1`, [
      exceptionId,
    ]);
    expect(asIsoOrNull(stillActive[0]?.revoked_at)).toBeNull();
    expect(await exceptionChangedEvents(exceptionId)).toBe(1);

    const revoked = await handleHttpTool(
      runtime,
      'revoke_exception',
      { exception_id: exceptionId },
      auth(ownerToken),
    );
    expect(revoked.status).toBe(200);
    expect((revoked.body as { revoked: boolean }).revoked).toBe(true);
    const afterRevoke = await runtime.db.query(`SELECT revoked_at FROM exceptions WHERE id = $1`, [
      exceptionId,
    ]);
    expect(asIsoOrNull(afterRevoke[0]?.revoked_at)).toBeTruthy();
    expect(await exceptionChangedEvents(exceptionId)).toBe(2);

    const second = await handleHttpTool(
      runtime,
      'revoke_exception',
      { exception_id: exceptionId },
      auth(ownerToken),
    );
    expect(second.status).toBe(404);
    expect((second.body as { error: string }).error).toBe('NOT_FOUND');
    expect(await exceptionChangedEvents(exceptionId)).toBe(2);
  });

  it('revoke_token 404s for unknown, already-revoked, and cross-project ids, keeping the original revoked_at', async () => {
    const rows = await runtime.db.query(
      `SELECT id FROM tokens WHERE principal_id = $1 ORDER BY id LIMIT 1`,
      [workerPrincipalId],
    );
    const tokenId = asString(rows[0]?.id);
    expect(tokenId).toBeTruthy();

    const unknown = await handleHttpTool(
      runtime,
      'revoke_token',
      { token_id: 'tok_does_not_exist' },
      auth(ownerToken),
    );
    expect(unknown.status).toBe(404);
    expect((unknown.body as { error: string }).error).toBe('NOT_FOUND');

    const crossProject = await handleHttpTool(
      runtime,
      'revoke_token',
      { token_id: tokenId },
      auth(otherProjectOwnerToken),
    );
    expect(crossProject.status).toBe(404);
    const stillActive = await runtime.db.query(`SELECT revoked_at FROM tokens WHERE id = $1`, [
      tokenId,
    ]);
    expect(asIsoOrNull(stillActive[0]?.revoked_at)).toBeNull();

    // Pin a known revoked_at so a second revoke overwriting it is detectable.
    await runtime.db.query(`UPDATE tokens SET revoked_at = $2 WHERE id = $1`, [
      tokenId,
      '2024-01-02T03:04:05.000Z',
    ]);
    const alreadyRevoked = await handleHttpTool(
      runtime,
      'revoke_token',
      { token_id: tokenId },
      auth(ownerToken),
    );
    expect(alreadyRevoked.status).toBe(404);
    expect((alreadyRevoked.body as { error: string }).error).toBe('NOT_FOUND');
    const afterSecond = await runtime.db.query(`SELECT revoked_at FROM tokens WHERE id = $1`, [
      tokenId,
    ]);
    expect(asIsoOrNull(afterSecond[0]?.revoked_at)).toBe('2024-01-02T03:04:05.000Z');

    // A fresh token in this project revokes cleanly (success path).
    const issued = await handleHttpTool(
      runtime,
      'issue_token',
      { principal_id: workerPrincipalId },
      auth(ownerToken),
    );
    expect(issued.status).toBe(200);
    const freshRows = await runtime.db.query(
      `SELECT id FROM tokens WHERE principal_id = $1 AND revoked_at IS NULL ORDER BY id LIMIT 1`,
      [workerPrincipalId],
    );
    const freshId = asString(freshRows[0]?.id);
    const revoked = await handleHttpTool(
      runtime,
      'revoke_token',
      { token_id: freshId },
      auth(ownerToken),
    );
    expect(revoked.status).toBe(200);
    expect((revoked.body as { revoked: boolean }).revoked).toBe(true);
    const freshAfter = await runtime.db.query(`SELECT revoked_at FROM tokens WHERE id = $1`, [
      freshId,
    ]);
    expect(asIsoOrNull(freshAfter[0]?.revoked_at)).toBeTruthy();
    void workerToken;
  });

  it('/im except still works for valid paths, repo-wide paths, and a valid outcome, and fails loudly otherwise', async () => {
    await deliverPr(8, 'feat-auth', SHA, 42);

    await deliverComment(8, 1, "/im except 2h paths:packages/auth/ 'wide prototype'");
    expect(await exceptionCount()).toBe(1);

    await deliverComment(8, 1, "/im except 2h paths:'' 'repo wide'");
    expect(await exceptionCount()).toBe(2);

    await deliverComment(8, 1, "/im except 2h outcome:O-1 'outcome exception'");
    expect(await exceptionCount()).toBe(3);

    await deliverComment(8, 1, "/im except 2h outcome:O-NOPE 'bad outcome'");
    expect(await exceptionCount()).toBe(3);
    expect(github.comments.at(-1)?.body).toContain('NOT_FOUND');
  });

  async function deliverPr(prNumber: number, branch: string, sha: string, actor: number) {
    github.pulls.set(`simnova/demo#${prNumber}`, {
      number: prNumber,
      head_sha: sha,
      head_branch: branch,
      html_url: `https://github.com/simnova/demo/pull/${prNumber}`,
    });
    const payload = JSON.stringify({
      action: 'opened',
      number: prNumber,
      pull_request: {
        number: prNumber,
        state: 'open',
        merged: false,
        user: { id: actor },
        head: { sha, ref: branch, repo: { id: 11 } },
        base: { ref: 'main' },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: actor },
    });
    deliverySeq += 1;
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-pr-${deliverySeq}`, 'pull_request'),
    );
    expect(result.status).toBe(202);
  }

  async function deliverComment(prNumber: number, actor: number, body: string) {
    const payload = JSON.stringify({
      action: 'created',
      issue: { number: prNumber, pull_request: { url: 'https://example.test' } },
      comment: {
        body,
        html_url: `https://github.com/simnova/demo/pull/${prNumber}#issuecomment-1`,
        user: { id: actor, type: 'User' },
      },
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: actor },
    });
    deliverySeq += 1;
    const result = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-cmt-${deliverySeq}`, 'issue_comment'),
    );
    expect(result.status).toBe(202);
  }
});
