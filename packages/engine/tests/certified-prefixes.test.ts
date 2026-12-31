import { createHmac } from 'node:crypto';
import {
  createRuntime,
  handleHttpTool,
  handleWebhook,
  type Runtime,
  reconcileOnce,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const LOSER_SHA = 'a'.repeat(40);
const WINNER_SHA = 'b'.repeat(40);
const EDITED_SHA = 'c'.repeat(40);
const GROUP_SHA = 'd'.repeat(40);
const LOSER_PATH = 'packages/alpha/';
const WINNER_PATH = 'packages/beta/';

type Verdict = {
  winner_id: string;
  certified_tree_sha: string;
  certified_prefixes?: string[];
  certified_prefixes_from?: string;
};

describe('certified Decision paths', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let delivery = 0;
  let intentVersion = 0;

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
    for (const sha of [LOSER_SHA, WINNER_SHA, EDITED_SHA, GROUP_SHA]) {
      github.refs.set(`simnova/demo:${sha}`, sha);
      // Each contender only changes its own directory; other commits carry the
      // winner's content unless a test says otherwise.
      setTree(sha, 'packages/alpha', sha === LOSER_SHA ? '1' : '2');
      setTree(sha, 'packages/beta', sha === LOSER_SHA ? '3' : '4');
    }
    // The queue commit also contains someone else's change to alpha.
    setTree(GROUP_SHA, 'packages/alpha', '5');
    github.refs.set('simnova/demo:opt-1', LOSER_SHA);
    github.refs.set('simnova/demo:opt-2', WINNER_SHA);
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });
    const created = await handleHttpTool(
      runtime,
      'create_project',
      {
        name: 'Demo',
        profile: {
          ...DEFAULT_PROFILE,
          surfaces: [
            { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
          ],
        },
        github_oauth_token: 'oauth-owner',
      },
      new Headers(),
    );
    ownerToken = (created.body as { token: string }).token;
    const worker = await call('create_principal', { role: 'worker', github_user_id: 42 });
    workerToken = (worker as { token: string }).token;
    await call('register_repo', {
      github_repo_id: 11,
      installation_id: 22,
      github_oauth_token: 'oauth-owner',
    });
    await upsertIntent(0, WINNER_PATH);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  it.each([
    ['loser first', 'scp_a', 'scp_b'],
    ['winner first', 'scp_b', 'scp_a'],
  ])(
    'verifies the unchanged winner PR with scope ids ordered %s',
    async (_label, loser, winner) => {
      const id = await openDecision();
      await claim(id, 1, LOSER_PATH, loser);
      await claim(id, 2, WINNER_PATH, winner);
      const verdict = await certify(id);
      expect(verdict.certified_prefixes).toEqual([WINNER_PATH]);

      const pr = await evaluatePr(2, 'opt-2', WINNER_SHA, 'packages/beta/x.ts');
      expect(pr.diagnosis).not.toContain('CONTENDER_DRIFTED');
      expect(pr).toMatchObject({ scope_status: 'ok', proof_status: 'verified' });
    },
  );

  it('verifies the merge group while the winning scope is open and after it closes', async () => {
    const id = await openDecision();
    await claimBoth(id);
    await certify(id);
    expect(await evaluateGroup()).toMatchObject({ proof_status: 'verified' });

    await closeScopes(id);
    expect(await evaluateGroup()).toMatchObject({ proof_status: 'verified' });
  });

  it('still reports drift when a certified file is edited', async () => {
    const id = await openDecision();
    await claimBoth(id);
    await certify(id);
    setTree(EDITED_SHA, 'packages/beta', '9');
    setTree(GROUP_SHA, 'packages/beta', '9');

    const pr = await evaluatePr(2, 'opt-2', EDITED_SHA, 'packages/beta/x.ts');
    expect(pr.proof_status).toBe('pending');
    expect(pr.diagnosis).toContain(`CONTENDER_DRIFTED ${id}`);
    const group = await evaluateGroup();
    expect(group.proof_status).toBe('pending');
    expect(group.diagnosis).toContain(`CONTENDER_DRIFTED ${id}`);
  });

  it('keeps comparing the certified paths after the winner re-claims a different scope', async () => {
    const id = await openDecision();
    await claimBoth(id);
    await certify(id);
    await claim(id, 2, 'packages/');
    setTree(EDITED_SHA, 'packages/beta', '9');

    const same = await evaluatePr(2, 'opt-2', WINNER_SHA, 'packages/beta/x.ts');
    expect(same.proof_status).toBe('verified');
    const edited = await evaluatePr(3, 'opt-2', EDITED_SHA, 'packages/beta/x.ts');
    expect(edited.diagnosis).toContain(`CONTENDER_DRIFTED ${id}`);
  });

  it('still faults the losing contender', async () => {
    const id = await openDecision();
    await claimBoth(id);
    await certify(id);
    const pr = await evaluatePr(1, 'opt-1', LOSER_SHA, 'packages/alpha/x.ts');
    expect(pr.scope_status).toBe('fault');
    expect(pr.diagnosis).toContain(`FAULT Decision ${id} winner is ${id}:opt-2`);
  });

  it.each([
    ['recorded', false],
    ['older', true],
  ])('compares constraint paths over scope paths for %s verdicts', async (_label, legacy) => {
    const id = await openDecision(['C-1']);
    await claim(id, 1, LOSER_PATH);
    await claim(id, 2, 'packages/');
    const verdict = await certify(id);
    expect(verdict.certified_prefixes).toEqual([WINNER_PATH]);
    if (legacy) {
      await forgetPrefixes(id);
    }
    const pr = await evaluatePr(2, 'opt-2', WINNER_SHA, 'packages/beta/x.ts');
    expect(pr.proof_status).toBe('verified');
    expect(await evaluateGroup()).toMatchObject({ proof_status: 'verified' });

    setTree(GROUP_SHA, 'packages/beta', '9');
    expect((await evaluateGroup()).diagnosis).toContain(`CONTENDER_DRIFTED ${id}`);
  });

  it('asks for certification again while the watched paths differ from the certified ones', async () => {
    const id = await openDecision(['C-1']);
    await claim(id, 2, 'packages/');
    expect(await certify(id)).toMatchObject({
      certified_prefixes: [WINNER_PATH],
      certified_prefixes_from: 'constraints',
    });
    // No certified file changes in any of these; only the watched list does.
    for (const watched of [[WINNER_PATH, LOSER_PATH], ['packages/'], []]) {
      await setWatchPaths(watched);
      const pr = await evaluatePr(2, 'opt-2', WINNER_SHA, 'packages/beta/x.ts');
      for (const row of [pr, await evaluateGroup()]) {
        expect(row.proof_status).toBe('pending');
        expect(row.diagnosis).toContain(`CERTIFIED_PATHS_CHANGED ${id}`);
      }
    }
    await setWatchPaths([WINNER_PATH]);
    expect(await evaluateGroup()).toMatchObject({ proof_status: 'verified' });
  });

  it('stays pending with its own diagnosis when certified with no paths', async () => {
    const id = await openDecision();
    const verdict = await certify(id);
    expect(verdict.certified_prefixes).toEqual([]);
    // A scope claimed later says nothing about what was certified.
    await claim(id, 2, WINNER_PATH);

    const pr = await evaluatePr(2, 'opt-2', WINNER_SHA, 'packages/beta/x.ts');
    const group = await evaluateGroup();
    for (const row of [pr, group]) {
      expect(row.proof_status).toBe('pending');
      expect(row.diagnosis).toContain(`CERTIFIED_PATHS_MISSING ${id}`);
      expect(row.diagnosis).not.toContain('CONTENDER_DRIFTED');
    }
  });

  it('certifies the winner scope in the winner repo when scopes exist in two repos (lower wrong repo id)', async () => {
    // Wrong repo has the LOWER id so row order does not hide the bug.
    github.seedRepo({
      id: 5,
      full_name: 'simnova/other',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    await call('register_repo', {
      github_repo_id: 5,
      installation_id: 22,
      github_oauth_token: 'oauth-owner',
    });
    // Outcome must allow the wrong-repo prefix so claim_branch_scope accepts it.
    await call('upsert_intent', {
      expected_intent_version: intentVersion,
      purpose: 'Ship',
      end_state: 'Shipped',
      outcomes: [
        {
          id: 'O-1',
          observable: 'Works',
          proof: 'Seen working',
          watch_paths: [
            { github_repo_id: 5, prefix: 'services/api/' },
            { github_repo_id: 11, prefix: 'packages/' },
          ],
          status: 'active',
        },
      ],
      constraints: [],
      forbidden: [],
      unlocked: [],
    });
    intentVersion += 1;

    const id = await openDecision();
    // Claim the wrong-repo scope first (lower repo id) so buggy row order picks it up.
    await call(
      'claim_branch_scope',
      {
        github_repo_id: 5,
        branch: 'opt-2',
        outcome_id: 'O-1',
        decision_id: id,
        contender_id: `${id}:opt-2`,
        paths: ['services/api/'],
      },
      workerToken,
    );
    await claim(id, 2, WINNER_PATH);

    const verdict = await certify(id);
    expect(verdict.certified_prefixes).toEqual([WINNER_PATH]);

    setTree(EDITED_SHA, 'packages/beta', '9');
    const pr = await evaluatePr(2, 'opt-2', EDITED_SHA, 'packages/beta/x.ts');
    expect(pr.diagnosis).toContain('CONTENDER_DRIFTED');
    expect(pr.proof_status).toBe('pending');
  });

  it('returns no certified prefixes when the only scope is in another repo', async () => {
    github.seedRepo({
      id: 5,
      full_name: 'simnova/other',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    await call('register_repo', {
      github_repo_id: 5,
      installation_id: 22,
      github_oauth_token: 'oauth-owner',
    });
    await call('upsert_intent', {
      expected_intent_version: intentVersion,
      purpose: 'Ship',
      end_state: 'Shipped',
      outcomes: [
        {
          id: 'O-1',
          observable: 'Works',
          proof: 'Seen working',
          watch_paths: [
            { github_repo_id: 5, prefix: 'services/api/' },
            { github_repo_id: 11, prefix: 'packages/' },
          ],
          status: 'active',
        },
      ],
      constraints: [],
      forbidden: [],
      unlocked: [],
    });
    intentVersion += 1;

    const id = await openDecision();
    await call(
      'claim_branch_scope',
      {
        github_repo_id: 5,
        branch: 'opt-2',
        outcome_id: 'O-1',
        decision_id: id,
        contender_id: `${id}:opt-2`,
        paths: ['services/api/'],
      },
      workerToken,
    );

    const verdict = await certify(id);
    expect(verdict.certified_prefixes).toEqual([]);
  });

  it('prefers the scope on winner.ref when two open scopes exist in the winner repo', async () => {
    const id = await openDecision();
    // Wrong-branch scope first/lower id so buggy selection would pick it.
    const wrong = (await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'other-branch',
        outcome_id: 'O-1',
        decision_id: id,
        contender_id: `${id}:opt-2`,
        paths: ['packages/alpha/'],
      },
      workerToken,
    )) as { scope_id: string };
    await runtime.db.query(`UPDATE branch_scopes SET id = $2 WHERE id = $1`, [
      wrong.scope_id,
      'scp_a',
    ]);
    const right = (await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: 'opt-2',
        outcome_id: 'O-1',
        decision_id: id,
        contender_id: `${id}:opt-2`,
        paths: [WINNER_PATH],
      },
      workerToken,
    )) as { scope_id: string };
    await runtime.db.query(`UPDATE branch_scopes SET id = $2 WHERE id = $1`, [
      right.scope_id,
      'scp_b',
    ]);

    const verdict = await certify(id);
    expect(verdict.certified_prefixes).toEqual([WINNER_PATH]);
  });

  describe('older verdicts without certified_prefixes', () => {
    it("resolves the winner's scope, open or closed", async () => {
      const id = await openDecision();
      await claim(id, 1, LOSER_PATH, 'scp_a');
      await claim(id, 2, WINNER_PATH, 'scp_b');
      await certify(id);
      await forgetPrefixes(id);
      const pr = await evaluatePr(2, 'opt-2', WINNER_SHA, 'packages/beta/x.ts');
      expect(pr.proof_status).toBe('verified');
      expect(await evaluateGroup()).toMatchObject({ proof_status: 'verified' });

      await closeScopes(id);
      expect(await evaluateGroup()).toMatchObject({ proof_status: 'verified' });
      setTree(GROUP_SHA, 'packages/beta', '9');
      expect((await evaluateGroup()).diagnosis).toContain(`CONTENDER_DRIFTED ${id}`);
    });

    it('finds the certified scope among several held by the winner', async () => {
      const id = await openDecision();
      await claimBoth(id);
      await certify(id);
      await forgetPrefixes(id);
      await closeScopes(id);
      await claim(id, 2, 'packages/alpha/');
      expect(await evaluateGroup()).toMatchObject({ proof_status: 'verified' });
    });

    it.each([
      ['the winner has no scope', false],
      ['the verdict names no winner', true],
    ])('stays pending when %s', async (_label, dropWinner) => {
      const id = await openDecision();
      await claimBoth(id);
      await certify(id);
      await forgetPrefixes(id);
      await runtime.db.query(
        dropWinner
          ? `UPDATE decisions SET verdict = verdict - 'winner_id' WHERE id = $1`
          : `DELETE FROM branch_scopes WHERE decision_id = $1 AND contender_id LIKE '%:opt-2'`,
        [id],
      );
      const group = await evaluateGroup();
      expect(group.proof_status).toBe('pending');
      expect(group.diagnosis).toContain(`CONTENDER_DRIFTED ${id}`);
    });
  });

  function setTree(sha: string, path: string, digit: string) {
    github.objects.set(`11:${sha}:${path}`, { oid: digit.repeat(40), typename: 'Tree' });
  }

  async function call(tool: string, body: Record<string, unknown>, token = ownerToken) {
    const result = await handleHttpTool(
      runtime,
      tool,
      body,
      new Headers({ authorization: `Bearer ${token}` }),
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body;
  }

  // The constraint has no surface, so only the Decision can hold proof back.
  async function upsertIntent(version: number, ...constraintPrefixes: string[]) {
    intentVersion = version + 1;
    await call('upsert_intent', {
      expected_intent_version: version,
      purpose: 'Ship',
      end_state: 'Shipped',
      outcomes: [
        {
          id: 'O-1',
          observable: 'Works',
          proof: 'Seen working',
          watch_paths: [{ github_repo_id: 11, prefix: 'packages/' }],
          status: 'active',
        },
      ],
      constraints: [
        {
          id: 'C-1',
          invariant: 'Beta stays reviewed',
          watch_paths: constraintPrefixes.map((prefix) => ({ github_repo_id: 11, prefix })),
          surface: null,
          blocks_merge: false,
          status: 'active',
        },
      ],
      forbidden: [],
      unlocked: [],
    });
  }

  async function setWatchPaths(prefixes: string[]) {
    await upsertIntent(intentVersion, ...prefixes);
  }

  async function openDecision(constraintIds: string[] = []): Promise<string> {
    const opened = (await call(
      'decision',
      {
        action: 'open',
        outcome_id: 'O-1',
        surface: 'owner_review',
        question: 'Which one?',
        constraint_ids: constraintIds,
        budget: { max_rounds: 2 },
        contenders: [
          { label: 'A', github_repo_id: 11, ref: 'opt-1' },
          { label: 'B', github_repo_id: 11, ref: 'opt-2' },
        ],
      },
      // Only owners may choose constraint_ids.
    )) as { decision: { id: string } };
    return opened.decision.id;
  }

  async function claim(id: string, option: number, path: string, scopeId?: string) {
    const claimed = (await call(
      'claim_branch_scope',
      {
        github_repo_id: 11,
        branch: `opt-${option}`,
        outcome_id: 'O-1',
        decision_id: id,
        contender_id: `${id}:opt-${option}`,
        paths: [path],
      },
      workerToken,
    )) as { scope_id: string };
    if (scopeId) {
      await runtime.db.query(`UPDATE branch_scopes SET id = $2 WHERE id = $1`, [
        claimed.scope_id,
        scopeId,
      ]);
    }
  }

  async function claimBoth(id: string) {
    await claim(id, 1, LOSER_PATH);
    await claim(id, 2, WINNER_PATH);
  }

  async function closeScopes(id: string) {
    await runtime.db.query(`UPDATE branch_scopes SET closed_at = now() WHERE decision_id = $1`, [
      id,
    ]);
  }

  async function certify(id: string): Promise<Verdict> {
    await call('decision', { action: 'finish', decision_id: id, expected_version: 1 }, workerToken);
    const certified = (await call('select_winner', {
      decision_id: id,
      expected_version: 2,
      result: 'pass',
      winner_id: `${id}:opt-2`,
      head_sha: WINNER_SHA,
      rationale: 'better',
      assumptions: [],
    })) as { decision: { verdict: Verdict } };
    return certified.decision.verdict;
  }

  async function forgetPrefixes(id: string) {
    await runtime.db.query(
      `UPDATE decisions SET verdict = verdict - 'certified_prefixes' - 'certified_prefixes_from' WHERE id = $1`,
      [id],
    );
  }

  async function hook(event: string, body: Record<string, unknown>) {
    delivery += 1;
    const payload = JSON.stringify({
      ...body,
      repository: { id: 11 },
      installation: { id: 22 },
      sender: { id: 42 },
    });
    const signature = createHmac('sha256', 'webhook-secret').update(payload).digest('hex');
    const result = await handleWebhook(
      runtime,
      payload,
      new Headers({
        'x-hub-signature-256': `sha256=${signature}`,
        'x-github-delivery': `d-${delivery}`,
        'x-github-event': event,
      }),
    );
    expect(result.status).toBe(202);
  }

  async function evaluatePr(number: number, branch: string, sha: string, file: string) {
    github.files.set(`simnova/demo#${number}`, [{ filename: file, status: 'modified' }]);
    github.pulls.set(`simnova/demo#${number}`, {
      number,
      head_sha: sha,
      head_branch: branch,
      html_url: `https://github.com/simnova/demo/pull/${number}`,
    });
    await hook('pull_request', {
      action: 'opened',
      number,
      pull_request: {
        number,
        state: 'open',
        merged: false,
        user: { id: 42 },
        head: { sha, ref: branch, repo: { id: 11 } },
        base: { ref: 'main' },
      },
    });
    await reconcileOnce(runtime, 'pr');
    return summarize(
      await runtime.db.query(`SELECT * FROM pr_evaluations WHERE pr_number = $1`, [number]),
    );
  }

  async function evaluateGroup() {
    github.commitFiles.set(`simnova/demo:${GROUP_SHA}`, [
      { filename: 'packages/beta/x.ts', status: 'modified' },
    ]);
    await hook('merge_group', {
      action: 'checks_requested',
      merge_group: { head_sha: GROUP_SHA, base_ref: 'refs/heads/main' },
    });
    await runtime.db.query(
      `UPDATE merge_group_evaluations SET needs_eval = true, next_run_at = now()`,
    );
    await reconcileOnce(runtime, 'group');
    return summarize(await runtime.db.query(`SELECT * FROM merge_group_evaluations`));
  }

  function summarize(rows: Record<string, unknown>[]) {
    expect(rows).toHaveLength(1);
    const row = rows[0] ?? {};
    expect(row.evaluated_at).toBeTruthy();
    return {
      scope_status: row.scope_status,
      proof_status: row.proof_status,
      diagnosis: JSON.stringify(row.details),
    };
  }
});
