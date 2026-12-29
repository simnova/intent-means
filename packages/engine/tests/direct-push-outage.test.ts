import { createHmac, generateKeyPairSync } from 'node:crypto';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient, LiveGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO = 'simnova/demo';
const TIP = 'a'.repeat(40);
const PARENT = 'b'.repeat(40);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('direct push classification during a GitHub outage', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let outage: boolean;

  beforeEach(async () => {
    outage = false;
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: 11,
      full_name: REPO,
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    runtime = createRuntime(await openTestDb(), github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });

    await registerRepo();

    // Swap in a live client whose fetch answers the installation-token
    // request but, while `outage` is set, returns 503 for the merged-PR
    // and commit-parent lookups. After recovery it reports TIP as the
    // merge commit of a merged PR.
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    runtime.github = new LiveGithubClient('99', pem);
    vi.stubGlobal('fetch', async (input: string | URL | Request): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/access_tokens')) {
        return jsonResponse({ token: 'installation-token' });
      }
      if (outage) {
        return jsonResponse({}, 503);
      }
      if (url.endsWith(`/commits/${TIP}/pulls`)) {
        return jsonResponse([{ merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: TIP }]);
      }
      if (url.endsWith(`/commits/${TIP}`)) {
        return jsonResponse({ parents: [{ sha: PARENT }] });
      }
      return jsonResponse({}, 404);
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await runtime.db.close();
  });

  it('logs no direct_push_fault during a 503 outage, marks the delivery failed, and classifies correctly on redelivery', async () => {
    outage = true;
    await expect(push()).rejects.toThrow('503');
    await expectFaults([]);
    expect(await unverified()).toEqual([
      { ref_id: TIP, payload: { github_repo_id: 11, after: TIP } },
    ]);
    expect(await deliveryStatus()).toBe('failed');

    // GitHub recovers and the same delivery is redelivered: the pending-claim
    // logic reclaims the failed row, the tip is recognised as a merged PR,
    // and the delivery completes with no fault logged.
    outage = false;
    await push();
    await expectFaults([]);
    expect(await deliveryStatus()).toBe('completed');
  });

  async function registerRepo(): Promise<void> {
    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: DEFAULT_PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    const { token } = created.body as { token: string };
    const registered = await handleHttpTool(
      runtime,
      'register_repo',
      {
        github_repo_id: 11,
        installation_id: 22,
        github_oauth_token: 'oauth-owner',
      },
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(registered.status).toBe(200);
  }

  async function push(): Promise<void> {
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      before: PARENT,
      after: TIP,
      commits: [{ added: [], modified: ['src/a.ts'], removed: [] }],
      repository: { id: 11, default_branch: 'main' },
      installation: { id: 22 },
      sender: { id: 1 },
    });
    const signature = createHmac('sha256', 'webhook-secret').update(body).digest('hex');
    const result = await handleWebhook(
      runtime,
      body,
      new Headers({
        'x-hub-signature-256': `sha256=${signature}`,
        'x-github-delivery': 'd-push-outage',
        'x-github-event': 'push',
      }),
    );
    expect(result).toMatchObject({ status: 202 });
    expect(result.body).not.toHaveProperty('duplicate');
  }

  async function expectFaults(refIds: string[]): Promise<void> {
    const faults = await runtime.db.query(
      `SELECT ref_id FROM events WHERE kind = 'direct_push_fault'`,
    );
    expect(faults.map((fault) => fault.ref_id)).toEqual(refIds);
  }

  async function unverified(): Promise<unknown[]> {
    return runtime.db.query(
      `SELECT ref_id, payload FROM events WHERE kind = 'direct_push_unverified'`,
    );
  }

  async function deliveryStatus(): Promise<string> {
    const rows = await runtime.db.query(
      `SELECT status FROM webhook_deliveries WHERE delivery_id = 'd-push-outage'`,
    );
    expect(rows).toHaveLength(1);
    return String(rows[0]?.status);
  }
});
