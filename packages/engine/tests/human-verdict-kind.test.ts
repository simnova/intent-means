import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 1230462619;
const REF = 'feat/api-friction-fixes-v2';
const SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const UNLISTED_KIND = 'soak_test';

describe('human verdict kind on decisions and contenders', () => {
  let runtime: Runtime;
  let owner: Headers;
  let worker: Headers;
  let decisionId: string;

  beforeEach(async () => {
    runtime = createRuntime(await openTestDb(), new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    owner = new Headers({ authorization: `Bearer ${tokens.owner}` });
    worker = new Headers({ authorization: `Bearer ${tokens.agents.claude}` });
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: 'OUT-XR-07',
        surface: 'quest3-webxr-runtime',
        question: 'Which build ships?',
        constraint_ids: ['CON-CLIN-03'],
        contenders: [{ label: 'Build 1', github_repo_id: REPO_ID, ref: REF }],
      },
      owner,
    );
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    decisionId = (opened.body as { decision: { id: string } }).decision.id;
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  const record = (
    targetType: 'decision' | 'contender',
    kind: string,
    extra: Record<string, unknown> = {},
    headers = owner,
  ) =>
    handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: targetType,
        target_id: targetType === 'decision' ? decisionId : `${decisionId}:opt-1`,
        github_repo_id: REPO_ID,
        head_sha: SHA,
        kind,
        uri: 'https://example.test/run/1',
        tier: 'real_surface_verdict',
        review_surface: 'headset_worn',
        result: 'pass',
        ...extra,
      },
      headers,
    );

  const evidenceCount = async () =>
    (
      await runtime.db.query(
        `SELECT id FROM evidence WHERE target_id = $1 OR target_id LIKE $1 || ':%'`,
        [decisionId],
      )
    ).length;

  it.each(['decision', 'contender'] as const)(
    'refuses a %s verdict whose kind the surface does not accept',
    async (targetType) => {
      const before = await evidenceCount();
      const refused = await record(targetType, UNLISTED_KIND);
      expect(refused.status).toBe(422);
      expect(refused.body).toMatchObject({
        error: 'VALIDATION_ERROR',
        message: 'kind must be in surface.accepted_kinds',
      });
      expect(await evidenceCount()).toBe(before);
    },
  );

  it.each([
    ['decision', 'pass'],
    ['decision', 'fail'],
    ['decision', 'partial'],
    ['contender', 'pass'],
    ['contender', 'fail'],
    ['contender', 'partial'],
  ] as const)('stores a %s %s verdict with an accepted kind', async (targetType, result) => {
    const before = await evidenceCount();
    const stored = await record(targetType, 'trace', { result });
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
    expect(await evidenceCount()).toBe(before + 1);
  });

  it('still lets an agent run use any kind', async () => {
    const stored = await record(
      'contender',
      UNLISTED_KIND,
      { tier: 'agent_harness', review_surface: 'automated' },
      worker,
    );
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
  });
});
