import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import { createRuntime, handleHttpTool, handleWebhook, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO = 'simnova/demo';
const TIP = 'a'.repeat(40);
const PARENT = 'b'.repeat(40);
const GRANDPARENT = 'c'.repeat(40);
const SECOND_PARENT = 'd'.repeat(40);

describe('direct push classification', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;

  beforeEach(async () => {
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
    runtime = createRuntime(await createDb({ usePglite: true }), github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it.each([
    ['parent', PARENT],
    ['grandparent', GRANDPARENT],
  ])('logs one fault for a one-parent push whose %s is a merged PR', async (_label, mergedSha) => {
    await registerRepo();
    setParents(TIP, [PARENT]);
    setParents(PARENT, [GRANDPARENT]);
    github.mergedShas.add(mergedSha);

    await push();

    await expectFaults([TIP]);
  });

  it.each([
    ['squash', [PARENT]],
    ['rebase', [PARENT]],
    ['merge-commit', [PARENT, SECOND_PARENT]],
  ])('logs no fault for a %s tip that is the merged PR SHA', async (_label, parents) => {
    await registerRepo();
    setParents(TIP, parents);
    github.mergedShas.add(TIP);

    await push();

    await expectFaults([]);
  });

  it.each([
    ['squash', [PARENT]],
    ['rebase', [PARENT]],
    ['merge-commit', [PARENT, SECOND_PARENT]],
  ])('logs no fault when a %s association appears only on retry', async (_label, parents) => {
    await registerRepo();
    setParents(TIP, parents);
    const lookup = github.findMergedPullBySha.bind(github);
    let tipLookups = 0;
    github.findMergedPullBySha = async (installationId, repoFullName, sha) => {
      const found = await lookup(installationId, repoFullName, sha);
      if (sha === TIP) {
        tipLookups += 1;
        github.mergedShas.add(TIP);
      }
      return found;
    };

    await push();

    expect(tipLookups).toBe(2);
    await expectFaults([]);
  });

  it('logs a fault for a two-parent commit whose only merged PR parent is the first', async () => {
    await registerRepo();
    setParents(TIP, [PARENT, SECOND_PARENT]);
    github.mergedShas.add(PARENT);

    await push();

    await expectFaults([TIP]);
  });

  it('logs no fault for a two-parent commit whose second parent is a merged PR', async () => {
    await registerRepo();
    setParents(TIP, [PARENT, SECOND_PARENT]);
    github.mergedShas.add(SECOND_PARENT);

    await push(GRANDPARENT);

    await expectFaults([]);
  });

  it('logs one fault for a two-parent commit whose second parent is payload.before', async () => {
    await registerRepo();
    setParents(TIP, [PARENT, SECOND_PARENT]);
    github.mergedShas.add(SECOND_PARENT);

    await push(SECOND_PARENT);

    await expectFaults([TIP]);
  });

  it('logs no fault for a merged second parent when payload.before is missing', async () => {
    await registerRepo();
    setParents(TIP, [PARENT, SECOND_PARENT]);
    github.mergedShas.add(SECOND_PARENT);

    await push(null);

    await expectFaults([]);
  });

  it('does not consult the ancestors of a merged-in parent', async () => {
    await registerRepo();
    setParents(TIP, [PARENT, SECOND_PARENT]);
    setParents(SECOND_PARENT, [GRANDPARENT]);
    github.mergedShas.add(GRANDPARENT);

    await push();

    await expectFaults([TIP]);
  });

  it('logs one fault when a delivery that failed on lookup is redelivered', async () => {
    await registerRepo();
    setParents(TIP, [PARENT]);
    github.mergedShas.add(PARENT);
    const lookup = github.findMergedPullBySha.bind(github);
    github.findMergedPullBySha = async () => {
      throw new Error('502');
    };
    await expect(push()).rejects.toThrow('502');
    await expectFaults([]);

    github.findMergedPullBySha = lookup;
    await push();

    await expectFaults([TIP]);
  });

  it('never classifies trunk_direct pushes against merged PRs', async () => {
    await registerRepo('trunk_direct');
    setParents(TIP, [PARENT]);
    github.mergedShas.add(PARENT);
    github.findMergedPullBySha = async () => {
      throw new Error('trunk_direct must not look up merged PRs');
    };

    await push();

    await expectFaults([]);
    const trunk = await runtime.db.query(
      `SELECT ref_id FROM events WHERE kind = 'trunk_push_evaluated'`,
    );
    expect(trunk).toHaveLength(1);
  });

  function setParents(sha: string, parents: string[]): void {
    github.parents.set(`${REPO}:${sha}`, parents);
  }

  async function registerRepo(workflowMode = 'pr_gated'): Promise<void> {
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
        workflow_mode: workflowMode,
      },
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(registered.status).toBe(200);
  }

  async function push(before: string | null = PARENT): Promise<void> {
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      ...(before === null ? {} : { before }),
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
        'x-github-delivery': 'd-push',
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
});
