import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 1230462619;
const REPO = 'simnova/OpenClinXR';
const REF_ONE = 'feat/api-friction-fixes-v2';
const REF_TWO = 'feat/contender-two';
const SHA_ONE = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_TWO = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

type ConsoleDecision = {
  id: string;
  contenders: Array<{
    id: string;
    human_verdict: { result: string; head_sha: string | null; actor_id: string } | null;
    automated_runs: Array<{ summary: string | null }>;
  }>;
};

describe('contender evidence budget applies to agent rounds only', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let owner: Headers;
  let worker: Headers;

  beforeEach(async () => {
    github = new FakeGithubClient();
    runtime = createRuntime(await openTestDb(), github, {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    owner = new Headers({ authorization: `Bearer ${tokens.owner}` });
    worker = new Headers({ authorization: `Bearer ${tokens.agents.claude}` });
    github.refs.set(`${REPO}:${REF_TWO}`, SHA_TWO);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function call(
    name: string,
    body: Record<string, unknown>,
    headers: Headers = owner,
  ): Promise<unknown> {
    const res = await handleHttpTool(runtime, name, body, headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  async function openDecision(maxRounds: number): Promise<string> {
    const opened = (await call('decision', {
      action: 'open',
      outcome_id: 'OUT-XR-07',
      surface: 'quest3-webxr-runtime',
      question: 'Which build ships?',
      constraint_ids: ['CON-CLIN-03'],
      budget: { max_rounds: maxRounds },
      contenders: [
        { label: 'Build 1', github_repo_id: REPO_ID, ref: REF_ONE },
        { label: 'Build 2', github_repo_id: REPO_ID, ref: REF_TWO },
      ],
    })) as { decision: { id: string; version: number } };
    await call('decision', {
      action: 'finish',
      decision_id: opened.decision.id,
      expected_version: opened.decision.version,
    });
    return opened.decision.id;
  }

  const agentRun = (contenderId: string, summary: string, headers: Headers = worker) =>
    handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'contender',
        target_id: contenderId,
        github_repo_id: REPO_ID,
        head_sha: SHA_ONE,
        kind: 'trace',
        uri: `https://example.test/run/${encodeURIComponent(summary)}`,
        result: 'pass',
        summary,
      },
      headers,
    );

  const ownerVerdict = (contenderId: string, summary: string) =>
    handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'contender',
        target_id: contenderId,
        github_repo_id: REPO_ID,
        head_sha: SHA_ONE,
        kind: 'trace',
        uri: `https://example.test/verdict/${encodeURIComponent(summary)}`,
        tier: 'real_surface_verdict',
        review_surface: 'headset_worn',
        result: 'pass',
        summary,
      },
      owner,
    );

  async function view(id: string): Promise<ConsoleDecision> {
    const body = (await call('get_console_state', {})) as { decisions: ConsoleDecision[] };
    const found = body.decisions.find((item) => item.id === id);
    if (!found) throw new Error(`missing ${id}`);
    return found;
  }

  it('lets the owner stamp a human verdict once the agent budget is spent', async () => {
    const id = await openDecision(2);
    const contenderId = `${id}:opt-1`;
    expect((await agentRun(contenderId, 'round 1')).status).toBe(200);
    expect((await agentRun(contenderId, 'round 2')).status).toBe(200);

    // The agent budget is spent.
    const overBudget = await agentRun(contenderId, 'round 3');
    expect(overBudget.status).toBe(409);
    expect(overBudget.body).toMatchObject({ error: 'BUDGET_EXCEEDED' });

    // The owner verdict still lands and shows up as the human verdict.
    const verdict = await ownerVerdict(contenderId, 'owner verdict after budget spent');
    expect(verdict.status, JSON.stringify(verdict.body)).toBe(200);
    const decision = await view(id);
    expect(decision.contenders[0]).toMatchObject({
      human_verdict: {
        result: 'pass',
        head_sha: SHA_ONE,
        actor_id: 'own_patrick',
      },
    });
    expect(decision.contenders[0]?.automated_runs.map((run) => run.summary)).toEqual([
      'round 2',
      'round 1',
    ]);
  });

  it.each(['a worker', 'the owner'])(
    'still refuses another agent_harness row from %s at the cap',
    async (who) => {
      const headers = who === 'the owner' ? owner : worker;
      const id = await openDecision(2);
      const contenderId = `${id}:opt-1`;
      expect((await agentRun(contenderId, 'round 1')).status).toBe(200);
      expect((await agentRun(contenderId, 'round 2')).status).toBe(200);

      const overBudget = await agentRun(contenderId, 'round 3 over', headers);
      expect(overBudget.status).toBe(409);
      expect(overBudget.body).toMatchObject({ error: 'BUDGET_EXCEEDED' });
    },
  );

  it('does not let a human verdict consume an agent round', async () => {
    const id = await openDecision(2);
    const contenderId = `${id}:opt-1`;
    expect((await agentRun(contenderId, 'round 1')).status).toBe(200);

    // Human verdicts on both contenders land without touching the cap.
    expect((await ownerVerdict(contenderId, 'owner verdict opt-1')).status).toBe(200);
    expect((await ownerVerdict(`${id}:opt-2`, 'owner verdict opt-2')).status).toBe(200);

    // The second agent round still fits: neither verdict used one.
    expect((await agentRun(contenderId, 'round 2')).status).toBe(200);
    const overBudget = await agentRun(contenderId, 'round 3');
    expect(overBudget.status).toBe(409);
    expect(overBudget.body).toMatchObject({ error: 'BUDGET_EXCEEDED' });
  });

  it('still refuses a worker real_surface_verdict with FORBIDDEN_ROLE', async () => {
    const id = await openDecision(2);
    const res = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'contender',
        target_id: `${id}:opt-1`,
        github_repo_id: REPO_ID,
        head_sha: SHA_ONE,
        kind: 'trace',
        uri: 'https://example.test/worker-verdict',
        tier: 'real_surface_verdict',
        review_surface: 'headset_worn',
        result: 'pass',
        summary: 'worker tries a verdict',
      },
      worker,
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'FORBIDDEN_ROLE' });
  });
});
