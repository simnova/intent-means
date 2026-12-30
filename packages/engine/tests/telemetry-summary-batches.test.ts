import {
  createRuntime,
  handleHttpTool,
  OPENCLINXR_PROJECT_ID,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type TelemetryBlock = {
  count: number;
  error_count: number;
  availability: number | null;
  errors_by_code: Record<string, number>;
};

type TelemetrySummary = {
  total_calls: number;
  error_count: number;
  availability: number;
  p95_latency_ms: number;
  setup: TelemetryBlock;
  card_runs: TelemetryBlock;
  unattributed: TelemetryBlock;
  tools: Array<{ tool_name: string; count: number; error_count: number }>;
  by_arm: Array<{ arm: string; count: number; error_count: number }>;
  by_card: Array<{ card_id: string; count: number; error_count: number }>;
};

// Enough plain rows to cross the engine's 10,000-row read batch on their own.
const BASE_CALLS = 10250;
// The newest rows carry a distinctive error outcome and card id, so a
// summary that stops at the first 10,000 matching rows can never see them.
const NEW_CALLS = 60;
const NEW_CARD_ID = 'CARD-PAST-10K';
const NEW_ERROR_CODE = 'BEYOND_FIRST_10K';

describe('get_telemetry_summary covers more than 10,000 calls', () => {
  let runtime: Runtime;
  let ownerToken: string;

  beforeAll(async () => {
    const db = await openTestDb();
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    ownerToken = tokens.owner;

    await runtime.db.query(`DELETE FROM tool_telemetry WHERE project_id = $1`, [
      OPENCLINXR_PROJECT_ID,
    ]);
    // One statement bulk-inserts the older body of calls: plain untagged runs.
    await runtime.db.query(
      `INSERT INTO tool_telemetry (project_id, tool_name, card_id, arm, latency_ms, approx_tokens, outcome)
       SELECT $1, 'get_intent_context', NULL, 'sidecar', 11, 50, 'ok'
       FROM generate_series(1, ${BASE_CALLS})`,
      [OPENCLINXR_PROJECT_ID],
    );
    // One statement bulk-inserts the newest calls after those, so they carry
    // the highest ids: card-tagged runs that all fail distinctively.
    await runtime.db.query(
      `INSERT INTO tool_telemetry (project_id, tool_name, card_id, arm, latency_ms, approx_tokens, outcome)
       SELECT $1, 'record_note', '${NEW_CARD_ID}', 'control', 23, 70, '${NEW_ERROR_CODE}'
       FROM generate_series(1, ${NEW_CALLS})`,
      [OPENCLINXR_PROJECT_ID],
    );
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  it('summarises every matching row, not only the oldest 10,000', async () => {
    const res = await handleHttpTool(runtime, 'get_telemetry_summary', {}, auth(ownerToken));
    expect(res.status).toBe(200);
    const summary = res.body as TelemetrySummary;

    expect(summary.total_calls).toBe(BASE_CALLS + NEW_CALLS);
    expect(summary.error_count).toBe(NEW_CALLS);
    expect(summary.availability).toBeCloseTo(BASE_CALLS / (BASE_CALLS + NEW_CALLS));
    // The p95 rule keeps holding across batches: 95% of calls sit in the
    // older, faster body of rows.
    expect(summary.p95_latency_ms).toBe(11);

    expect(summary.by_card.find((entry) => entry.card_id === NEW_CARD_ID)).toMatchObject({
      count: NEW_CALLS,
      error_count: NEW_CALLS,
    });
    expect(summary.by_card.find((entry) => entry.card_id === 'unspecified')).toMatchObject({
      count: BASE_CALLS,
      error_count: 0,
    });
    expect(summary.card_runs).toMatchObject({
      count: NEW_CALLS,
      error_count: NEW_CALLS,
      errors_by_code: { [NEW_ERROR_CODE]: NEW_CALLS },
    });
    expect(summary.unattributed).toMatchObject({
      count: BASE_CALLS,
      error_count: 0,
      errors_by_code: {},
    });
    expect(summary.tools.find((tool) => tool.tool_name === 'record_note')).toMatchObject({
      count: NEW_CALLS,
      error_count: NEW_CALLS,
    });
    expect(summary.by_arm.find((entry) => entry.arm === 'control')).toMatchObject({
      count: NEW_CALLS,
      error_count: NEW_CALLS,
    });
    expect(summary.setup.count + summary.card_runs.count + summary.unattributed.count).toBe(
      summary.total_calls,
    );
  });

  it('applies card, tool and arm filters across every batch', async () => {
    const summaryFor = async (body: Record<string, unknown>): Promise<TelemetrySummary> => {
      const res = await handleHttpTool(runtime, 'get_telemetry_summary', body, auth(ownerToken));
      expect(res.status).toBe(200);
      return res.body as TelemetrySummary;
    };

    const byCard = await summaryFor({ card_id: NEW_CARD_ID });
    expect(byCard.total_calls).toBe(NEW_CALLS);
    expect(byCard.error_count).toBe(NEW_CALLS);
    expect(byCard.card_runs.errors_by_code).toEqual({ [NEW_ERROR_CODE]: NEW_CALLS });

    const byTool = await summaryFor({ tool_name: 'record_note' });
    expect(byTool.total_calls).toBe(NEW_CALLS);
    expect(byTool.error_count).toBe(NEW_CALLS);

    const byArm = await summaryFor({ arm: 'control' });
    expect(byArm.total_calls).toBe(NEW_CALLS);
    expect(byArm.error_count).toBe(NEW_CALLS);

    // A filter matching only the older, pre-boundary rows still counts them
    // all, not just the first 10,000.
    const older = await summaryFor({ tool_name: 'get_intent_context' });
    expect(older.total_calls).toBe(BASE_CALLS);
    expect(older.error_count).toBe(0);
  });
});
