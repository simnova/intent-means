import { createPgliteClient, migrate } from '@intentmeans/db';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleHttpTool } from './http';
import { handleMcp } from './mcp';
import { createRuntime, type Runtime } from './runtime';
import { handleWebhook } from './webhook';

describe('production auth gates', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;

  beforeEach(async () => {
    const db = await createPgliteClient();
    await migrate(db);
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      operatorSecret: 'operator-secret',
      requireOperatorSecret: true,
      cronSecret: 'cron-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it('rejects create_project without the operator secret', async () => {
    const missing = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(missing.status).toBe(401);

    const wrong = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', github_oauth_token: 'oauth-owner' },
      new Headers({ 'x-operator-secret': 'nope' }),
    );
    expect(wrong.status).toBe(401);
  });

  it('refuses create_project when production requires an unset operator secret', async () => {
    const locked = createRuntime(runtime.db, github, {
      webhookSecret: 'webhook-secret',
      requireOperatorSecret: true,
      autoReconcile: false,
    });
    const result = await handleHttpTool(
      locked,
      'create_project',
      { name: 'Demo', github_oauth_token: 'oauth-owner' },
      new Headers({ 'x-operator-secret': 'anything' }),
    );
    expect(result.status).toBe(401);
    expect((result.body as { message: string }).message).toMatch(/INTENTMEANS_OPERATOR_SECRET/);
  });

  it('creates a project when the operator secret and GitHub OAuth token are valid', async () => {
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', github_oauth_token: 'oauth-owner' },
      new Headers({ 'x-operator-secret': 'operator-secret' }),
    );
    expect(created.status).toBe(200);
    const token = (created.body as { token: string }).token;
    const capsule = await handleHttpTool(
      runtime,
      'get_intent_context',
      {},
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(capsule.status).toBe(200);
  });

  it('rejects unauthenticated tool calls', async () => {
    const http = await handleHttpTool(runtime, 'get_intent_context', {}, new Headers());
    expect(http.status).toBe(401);

    const mcp = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'intentmeans_get_intent_context', arguments: {} },
      },
      new Headers(),
    );
    expect(mcp.status).toBe(401);
  });

  it('rejects webhooks with an invalid HMAC signature', async () => {
    await expect(
      handleWebhook(
        runtime,
        '{"zen":"keep it logically awesome"}',
        new Headers({
          'x-hub-signature-256': 'sha256=00',
          'x-github-delivery': 'd-bad',
          'x-github-event': 'ping',
        }),
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
