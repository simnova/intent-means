import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  handleMcp,
  handleWebhook,
  OPENCLINXR_PROJECT_ID,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ID = 1230462619;
const PINNED_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

type EvidenceRow = {
  id: string;
  tier: string;
  target_type: string;
  target_id: string;
  summary: string | null;
  review_surface: string | null;
  environment_tier: string | null;
  uri?: string;
};

async function listEvidence(
  runtime: Runtime,
  token: string,
  body: Record<string, unknown>,
): Promise<EvidenceRow[]> {
  const res = await handleHttpTool(runtime, 'list_evidence', { limit: 200, ...body }, auth(token));
  expect(res.status).toBe(200);
  return (res.body as { evidence: EvidenceRow[] }).evidence;
}

describe('environment_tier on evidence (descriptive only)', () => {
  let runtime: Runtime;
  let ownerToken: string;
  let workerToken: string;
  let decisionId: string;
  let awaitingVersion: number;

  beforeAll(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    // H1: seeded owner uses a negative placeholder GitHub ID. Bind a real (test) positive
    // ID so webhook-authenticated /im verdict commands resolve to the owner principal.
    await runtime.db.query(
      `UPDATE principals SET github_user_id = 1 WHERE project_id = $1 AND id = 'own_patrick'`,
      [OPENCLINXR_PROJECT_ID],
    );
    ownerToken = tokens.owner;
    workerToken = tokens.agents.claude!;
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  it('capsule has no evidence_by_environment before any tiered evidence exists', async () => {
    const res = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: REPO_ID, paths: ['apps/ui-xr/src/main.ts'] },
      auth(workerToken),
    );
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.evidence_by_environment).toBeUndefined();
    expect(Object.hasOwn(body, 'evidence_by_environment')).toBe(false);
  });

  it('stores each valid tier, stores omission as null, and filters lists by tier', async () => {
    for (const tier of ['offline_ci', 'local_gpu', 'headset_live'] as const) {
      const res = await handleHttpTool(
        runtime,
        'record_evidence',
        {
          target_type: 'outcome',
          target_id: 'OUT-XR-07',
          kind: 'unit_test',
          uri: `https://example.test/env-${tier}`,
          result: 'pass',
          environment_tier: tier,
          summary: `env valid ${tier}`,
        },
        auth(workerToken),
      );
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ environment_tier: tier, review_surface: 'automated' });
    }

    const omitted = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'unit_test',
        uri: 'https://example.test/env-omitted',
        result: 'info',
        summary: 'env omitted',
      },
      auth(workerToken),
    );
    expect(omitted.status).toBe(200);
    expect(omitted.body).toMatchObject({ environment_tier: null });

    const gpuRows = await listEvidence(runtime, workerToken, { environment_tier: 'local_gpu' });
    expect(gpuRows.length).toBeGreaterThan(0);
    expect(gpuRows.every((row) => row.environment_tier === 'local_gpu')).toBe(true);
    expect(gpuRows.some((row) => row.summary === 'env valid local_gpu')).toBe(true);

    const all = await listEvidence(runtime, workerToken, { target_id: 'OUT-XR-07' });
    const omittedRow = all.find((row) => row.summary === 'env omitted');
    expect(omittedRow).toMatchObject({ environment_tier: null, tier: 'agent_harness' });
  });

  it('rejects invalid tiers over HTTP and MCP, and accepts valid ones over MCP', async () => {
    const badHttp = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'unit_test',
        uri: 'https://example.test/env-bad',
        result: 'pass',
        environment_tier: 'on_a_quest',
      },
      auth(workerToken),
    );
    expect(badHttp.status).toBe(422);
    expect((badHttp.body as { error: string }).error).toBe('VALIDATION_ERROR');

    const badList = await handleHttpTool(
      runtime,
      'list_evidence',
      { environment_tier: 'mars' },
      auth(workerToken),
    );
    expect(badList.status).toBe(422);

    const mcpCall = async (name: string, args: Record<string, unknown>, token: string) =>
      handleMcp(
        runtime,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: `intentmeans_${name}`, arguments: args },
        },
        auth(token),
      );

    const goodMcp = await mcpCall(
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'unit_test',
        uri: 'https://example.test/env-mcp',
        result: 'pass',
        environment_tier: 'offline_ci',
        summary: 'env mcp valid',
      },
      workerToken,
    );
    expect(goodMcp.status).toBe(200);
    const goodBody = goodMcp.body as {
      result: { structuredContent: { environment_tier: string } };
    };
    expect(goodBody.result.structuredContent.environment_tier).toBe('offline_ci');

    const badMcp = await mcpCall(
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'OUT-XR-07',
        kind: 'unit_test',
        uri: 'https://example.test/env-mcp-bad',
        result: 'pass',
        environment_tier: 'headset',
      },
      workerToken,
    );
    expect(badMcp.status).toBe(200);
    const badBody = badMcp.body as {
      error: { message: string; data: { code: string } };
    };
    expect(badBody.error.data.code).toBe('VALIDATION_ERROR');
    expect(badBody.error.message).toContain('environment_tier');

    const listedMcp = await mcpCall(
      'list_evidence',
      { environment_tier: 'local_gpu' },
      workerToken,
    );
    const listedBody = listedMcp.body as {
      result: { structuredContent: { evidence: EvidenceRow[] } };
    };
    expect(listedBody.result.structuredContent.evidence.length).toBeGreaterThan(0);
    expect(
      listedBody.result.structuredContent.evidence.every(
        (row) => row.environment_tier === 'local_gpu',
      ),
    ).toBe(true);
  });

  it('describes the tier in MCP tool descriptions', async () => {
    const res = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      auth(ownerToken),
    );
    const tools = (res.body as { result: { tools: Array<{ name: string; description: string }> } })
      .result.tools;
    const byName = new Map(tools.map((tool) => [tool.name, tool.description]));
    expect(byName.get('intentmeans_record_evidence')).toContain('environment_tier');
    expect(byName.get('intentmeans_list_evidence')).toContain('environment_tier');
    expect(byName.get('intentmeans_select_winner')).toContain('environment_tier');
    expect(byName.get('intentmeans_get_intent_context')).toContain('evidence_by_environment');
  });

  async function openAwaitingDecision(question: string) {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question,
        constraint_ids: ['CON-CLIN-03'],
        contenders: [{ label: 'Approved build', github_repo_id: REPO_ID, ref: 'main' }],
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    const decision = (opened.body as { decision: { id: string; version: number } }).decision;
    const finished = await handleHttpTool(
      runtime,
      'decision',
      { action: 'finish', decision_id: decision.id, expected_version: decision.version },
      auth(ownerToken),
    );
    expect(finished.status).toBe(200);
    return (finished.body as { decision: { id: string; version: number } }).decision;
  }

  async function consoleDecision(id: string) {
    const res = await handleHttpTool(runtime, 'get_console_state', {}, auth(ownerToken));
    expect(res.status).toBe(200);
    const decisions = (
      res.body as {
        decisions: Array<{
          id: string;
          proof_attached: boolean;
          settle_unlocked: boolean;
          contenders: Array<{
            proof_attached: boolean;
            human_verdict: { summary: string | null; environment_tier?: string | null } | null;
            automated_runs: Array<{ summary: string | null; environment_tier?: string | null }>;
          }>;
        }>;
        receipts: Array<{ summary: string | null; environment_tier?: string | null }>;
      }
    ).decisions;
    const found = decisions.find((item) => item.id === id);
    expect(found, `console decision ${id}`).toBeDefined();
    return {
      decision: found!,
      body: res.body as {
        receipts: Array<{ summary: string | null; environment_tier?: string | null }>;
      },
    };
  }

  it('a worker tier of headset_live stays agent_harness and satisfies nothing', async () => {
    const awaiting = await openAwaitingDecision('Does the approved build play on Quest (env)?');
    decisionId = awaiting.id;
    awaitingVersion = awaiting.version;

    // Worker evidence on the merge-gating constraint, stamped headset_live:
    // the tier stays agent_harness and attaches no proof.
    const workerConstraint = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/env-worker-constraint',
        result: 'pass',
        environment_tier: 'headset_live',
        summary: 'worker headset_live constraint',
      },
      auth(workerToken),
    );
    expect(workerConstraint.status).toBe(200);
    expect(workerConstraint.body).toMatchObject({ environment_tier: 'headset_live' });

    const rows = await listEvidence(runtime, ownerToken, { target_id: 'CON-CLIN-03' });
    expect(rows.find((row) => row.summary === 'worker headset_live constraint')).toMatchObject({
      tier: 'agent_harness',
      environment_tier: 'headset_live',
      review_surface: 'automated',
    });

    const { decision } = await consoleDecision(decisionId);
    expect(decision.proof_attached).toBe(false);
    expect(decision.settle_unlocked).toBe(false);
    expect(decision.contenders[0]?.proof_attached).toBe(false);

    // Contender runs carry the tier through console automated_runs.
    const workerContender = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'contender',
        target_id: `${decisionId}:opt-1`,
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/env-worker-contender',
        result: 'pass',
        environment_tier: 'offline_ci',
        summary: 'worker contender offline_ci',
      },
      auth(workerToken),
    );
    expect(workerContender.status).toBe(200);
    const afterWorker = await consoleDecision(decisionId);
    expect(
      afterWorker.decision.contenders[0]?.automated_runs.find(
        (run) => run.summary === 'worker contender offline_ci',
      )?.environment_tier,
    ).toBe('offline_ci');
    expect(afterWorker.decision.settle_unlocked).toBe(false);
  });

  it('headset_live without review_surface satisfies neither select_winner nor the constraint', async () => {
    // Invalid tier on select_winner is rejected before anything changes.
    const invalid = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: awaitingVersion,
        result: 'pass',
        head_sha: PINNED_SHA,
        kind: 'trace',
        rationale: 'Bad tier.',
        environment_tier: 'orbit',
      },
      auth(ownerToken),
    );
    expect(invalid.status).toBe(422);
    expect(JSON.stringify(invalid.body)).toContain('environment_tier');

    // headset_live alone is not a headset_worn review surface.
    const envOnly = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: awaitingVersion,
        result: 'pass',
        head_sha: PINNED_SHA,
        kind: 'trace',
        rationale: 'Claimed headset but stated no review surface.',
        environment_tier: 'headset_live',
      },
      auth(ownerToken),
    );
    expect(envOnly.status).toBe(422);
    expect(JSON.stringify(envOnly.body)).toContain('unspecified');

    const ownerConstraint = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/env-owner-constraint',
        tier: 'real_surface_verdict',
        result: 'pass',
        environment_tier: 'headset_live',
        summary: 'owner constraint env only',
      },
      auth(ownerToken),
    );
    expect(ownerConstraint.status).toBe(200);
    expect(ownerConstraint.body).toMatchObject({
      environment_tier: 'headset_live',
      review_surface: null,
    });

    const before = await consoleDecision(decisionId);
    expect(before.decision.settle_unlocked).toBe(false);
    expect(
      before.body.receipts.find((row) => row.summary === 'owner constraint env only'),
    ).toMatchObject({
      environment_tier: 'headset_live',
    });

    // A real contender verdict carries the tier into the console human verdict.
    const ownerContender = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'contender',
        target_id: `${decisionId}:opt-1`,
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/env-owner-contender',
        tier: 'real_surface_verdict',
        review_surface: 'headset_worn',
        result: 'pass',
        environment_tier: 'headset_live',
        summary: 'owner contender headset_live',
      },
      auth(ownerToken),
    );
    expect(ownerContender.status).toBe(200);
    const withHuman = await consoleDecision(decisionId);
    expect(withHuman.decision.contenders[0]?.human_verdict).toMatchObject({
      summary: 'owner contender headset_live',
      environment_tier: 'headset_live',
    });

    // A web-reviewed receipt records its tier too, without satisfying worn.
    const webReceipt = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: REPO_ID,
        head_sha: PINNED_SHA,
        kind: 'trace',
        uri: 'https://example.test/env-owner-web',
        tier: 'real_surface_verdict',
        review_surface: 'web_reviewed',
        result: 'pass',
        environment_tier: 'local_gpu',
        summary: 'owner receipt local_gpu',
      },
      auth(ownerToken),
    );
    expect(webReceipt.status).toBe(200);

    // select_winner with both stated carries the tier into the verdict
    // and onto the decision evidence row.
    const certified = await handleHttpTool(
      runtime,
      'select_winner',
      {
        decision_id: decisionId,
        expected_version: awaitingVersion,
        result: 'pass',
        head_sha: PINNED_SHA,
        kind: 'trace',
        rationale: 'Worn streamed session of the same case.',
        review_surface: 'headset_worn',
        environment_tier: 'headset_live',
      },
      auth(ownerToken),
    );
    expect(certified.status).toBe(200);
    const certifiedDecision = (
      certified.body as {
        decision: {
          status: string;
          verdict: { review_surface?: string; environment_tier?: string };
        };
      }
    ).decision;
    expect(certifiedDecision.status).toBe('certified');
    expect(certifiedDecision.verdict).toMatchObject({
      review_surface: 'headset_worn',
      environment_tier: 'headset_live',
    });

    const decisionRows = await listEvidence(runtime, ownerToken, {
      target_type: 'decision',
      target_id: decisionId,
    });
    expect(decisionRows.find((row) => row.environment_tier === 'headset_live')).toMatchObject({
      tier: 'real_surface_verdict',
      review_surface: 'headset_worn',
    });

    const after = await consoleDecision(decisionId);
    expect(
      after.body.receipts.find((row) => row.summary === 'owner receipt local_gpu'),
    ).toMatchObject({ environment_tier: 'local_gpu' });
  });

  it('capsule summarizes tiered evidence in evidence_by_environment', async () => {
    const res = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: REPO_ID, paths: ['apps/ui-xr/src/main.ts'] },
      auth(workerToken),
    );
    expect(res.status).toBe(200);
    const byEnvironment = (
      res.body as {
        evidence_by_environment?: Record<
          string,
          { pass: number; fail: number; partial: number; info: number }
        >;
      }
    ).evidence_by_environment;
    expect(byEnvironment).toBeDefined();
    expect(byEnvironment?.offline_ci?.pass).toBeGreaterThanOrEqual(3);
    expect(byEnvironment?.local_gpu?.pass).toBeGreaterThanOrEqual(2);
    expect(byEnvironment?.headset_live?.pass).toBeGreaterThanOrEqual(4);

    // Null-tier evidence is excluded: the summed counts match the rows
    // that actually carry a tier.
    const counted = await runtime.db.query(
      `SELECT COUNT(*)::int AS total FROM evidence
       WHERE project_id = $1 AND environment_tier IS NOT NULL`,
      [OPENCLINXR_PROJECT_ID],
    );
    const summed = Object.values(byEnvironment ?? {}).reduce(
      (total, counts) => total + counts.pass + counts.fail + counts.partial + counts.info,
      0,
    );
    expect(summed).toBe((counted[0]?.total as number) ?? 0);
  });

  it('/im verdict carries env: through both the constraint and decision branches', async () => {
    const deliverComment = async (body: string, delivery: string) => {
      const payload = JSON.stringify({
        action: 'created',
        issue: { number: 13, pull_request: { url: 'https://example.test/pr/13' } },
        comment: {
          body,
          html_url: `https://github.com/simnova/OpenClinXR/pull/13#issuecomment-${delivery}`,
          user: { id: 1, type: 'User' },
        },
        repository: { id: REPO_ID },
        installation: { id: 22 },
        sender: { id: 1 },
      });
      const result = await handleWebhook(
        runtime,
        payload,
        new Headers({
          'x-hub-signature-256': signGithubPayload('webhook-secret', payload),
          'x-github-delivery': delivery,
          'x-github-event': 'issue_comment',
        }),
      );
      expect(result.status).toBe(202);
    };

    // Constraint branch: maps to record_evidence.
    await deliverComment(
      "/im verdict CON-CLIN-03 pass sha:2a5c992 kind:trace surface:web_reviewed env:offline_ci 'browser check via comment'",
      'd-env-im-constraint',
    );
    const constraintRows = await listEvidence(runtime, ownerToken, {
      environment_tier: 'offline_ci',
      target_id: 'CON-CLIN-03',
    });
    expect(
      constraintRows.some(
        (row) => row.review_surface === 'web_reviewed' && row.tier === 'real_surface_verdict',
      ),
    ).toBe(true);

    // Decision branch: maps to select_winner.
    const awaiting = await openAwaitingDecision('Does the approved build play on Quest (im env)?');
    await deliverComment(
      `/im verdict ${awaiting.id} pass sha:2a5c992 kind:trace surface:headset_worn env:local_gpu 'worn via comment'`,
      'd-env-im-decision',
    );
    const fetched = await handleHttpTool(
      runtime,
      'get_decision',
      { decision_id: awaiting.id },
      auth(ownerToken),
    );
    expect(fetched.status).toBe(200);
    const decision = (
      fetched.body as {
        decision: { status: string; verdict: { environment_tier?: string } | null };
      }
    ).decision;
    expect(decision.status).toBe('certified');
    expect(decision.verdict?.environment_tier).toBe('local_gpu');
  });
});
