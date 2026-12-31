import type { QueryResultRow, SqlClient } from '@intentmeans/db';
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

/** Holds tree lookups until `expected` callers have arrived, then releases all of them. */
class GatedGithubClient extends FakeGithubClient {
  private expected = 0;
  private waiting: Array<() => void> = [];

  holdUntil(expected: number): void {
    this.expected = expected;
  }

  override async getObject(githubRepoId: number, expression: string) {
    if (this.expected > 0) {
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve);
        if (this.waiting.length === this.expected) {
          this.expected = 0;
          for (const release of this.waiting.splice(0)) release();
        }
      });
    }
    return super.getObject(githubRepoId, expression);
  }
}

/** Records the SQL sent inside transactions, one list per transaction. */
function recordTransactions(client: SqlClient, log: string[][]): SqlClient {
  return {
    query: (sql, params) => client.query(sql, params),
    exec: (sql) => client.exec(sql),
    transaction: (fn) =>
      client.transaction((tx) => {
        const statements: string[] = [];
        log.push(statements);
        return fn({
          query: <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
            statements.push(sql);
            return tx.query<T>(sql, params);
          },
          exec: (sql) => tx.exec(sql),
          transaction: (inner) => tx.transaction(inner),
          close: () => tx.close(),
        });
      }),
    close: () => client.close(),
  };
}

type ConsoleDecision = {
  id: string;
  contenders: Array<{
    id: string;
    human_verdict: { result: string } | null;
    automated_runs: Array<{ id: string; summary: string | null; sealed: boolean }>;
  }>;
};

describe('contender round cap under concurrent agent evidence', () => {
  let runtime: Runtime;
  let github: GatedGithubClient;
  let transactions: string[][];
  let owner: Headers;
  let claude: Headers;
  let codex: Headers;

  beforeEach(async () => {
    github = new GatedGithubClient();
    transactions = [];
    runtime = createRuntime(recordTransactions(await openTestDb(), transactions), github, {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    owner = new Headers({ authorization: `Bearer ${tokens.owner}` });
    claude = new Headers({ authorization: `Bearer ${tokens.agents.claude}` });
    codex = new Headers({ authorization: `Bearer ${tokens.agents.codex}` });
    github.refs.set(`${REPO}:${REF_TWO}`, SHA_TWO);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function openCageMatch(maxRounds: number): Promise<string> {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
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
      },
      owner,
    );
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    return (opened.body as { decision: { id: string } }).decision.id;
  }

  const record = (
    contenderId: string,
    summary: string,
    headers: Headers,
    extra: Record<string, unknown> = {},
  ) =>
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
        ...extra,
      },
      headers,
    );

  async function contenderViews(decisionId: string) {
    const res = await handleHttpTool(runtime, 'get_console_state', {}, owner);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const found = (res.body as { decisions: ConsoleDecision[] }).decisions.find(
      (item) => item.id === decisionId,
    );
    if (!found) throw new Error(`missing ${decisionId}`);
    return found.contenders;
  }

  async function sideEffects() {
    const [evidence, events, prs] = await Promise.all([
      runtime.db.query(`SELECT id FROM evidence ORDER BY seq`),
      runtime.db.query(`SELECT ref_id FROM events WHERE kind = 'evidence_recorded' ORDER BY id`),
      runtime.db.query(
        `SELECT pr_number, needs_eval, eval_generation FROM pr_evaluations ORDER BY github_repo_id, pr_number`,
      ),
    ]);
    return {
      evidence: evidence.map((row) => String(row.id)),
      events: events.map((row) => String(row.ref_id)),
      prs,
    };
  }

  it('admits exactly one of two agents racing for the last round', async () => {
    const id = await openCageMatch(2);
    const contenderId = `${id}:opt-1`;
    expect((await record(contenderId, 'round 1', claude)).status).toBe(200);
    const before = await sideEffects();

    // Both agents reach the tree lookup, so both saw one round left.
    github.holdUntil(2);
    const results = await Promise.all([
      record(contenderId, 'racer claude', claude),
      record(contenderId, 'racer codex', codex),
    ]);

    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = results.find((res) => res.status === 200)?.body as {
      evidence_id: string;
      summary: string;
    };
    expect(results.find((res) => res.status === 409)?.body).toMatchObject({
      error: 'BUDGET_EXCEEDED',
    });

    // Only the winner left a row and an event. The loser re-queued nothing.
    const after = await sideEffects();
    expect(after.evidence).toEqual([...before.evidence, winner.evidence_id]);
    expect(after.events).toEqual([...before.events, winner.evidence_id]);
    expect(after.prs).toEqual(before.prs);

    // The owner sees the admitted runs only, all unsealed.
    const [first] = await contenderViews(id);
    expect(first?.automated_runs.map((run) => run.summary)).toEqual([winner.summary, 'round 1']);
    expect(first?.automated_runs.every((run) => run.sealed === false)).toBe(true);

    // The other contender keeps its whole allowance.
    const other = `${id}:opt-2`;
    expect((await record(other, 'other 1', claude)).status).toBe(200);
    expect((await record(other, 'other 2', codex)).status).toBe(200);
    expect((await record(other, 'other 3', codex)).body).toMatchObject({
      error: 'BUDGET_EXCEEDED',
    });

    // A human verdict still lands at the cap and adds no automated run.
    const verdict = await record(contenderId, 'owner verdict', owner, {
      tier: 'real_surface_verdict',
      review_surface: 'headset_worn',
    });
    expect(verdict.status, JSON.stringify(verdict.body)).toBe(200);
    const [settled] = await contenderViews(id);
    expect(settled?.human_verdict?.result).toBe('pass');
    expect(settled?.automated_runs).toHaveLength(2);
  });

  it('admits both contenders when their last rounds are recorded at once', async () => {
    const id = await openCageMatch(1);
    github.holdUntil(2);
    const results = await Promise.all([
      record(`${id}:opt-1`, 'one', claude),
      record(`${id}:opt-2`, 'two', codex),
    ]);
    expect(results.map((res) => res.status)).toEqual([200, 200]);
  });

  // PGlite runs one transaction at a time, so the race above cannot show that
  // separate Postgres connections are serialized. The lock order does.
  it('locks the Decision before it counts and inserts an agent round', async () => {
    const id = await openCageMatch(2);
    transactions.length = 0;
    expect((await record(`${id}:opt-1`, 'round 1', claude)).status).toBe(200);

    const write = transactions.find((sql) => sql.some((s) => s.includes('INSERT INTO evidence')));
    const at = (pattern: RegExp) => write?.findIndex((sql) => pattern.test(sql)) ?? -1;
    const lock = at(/FROM decisions[\s\S]*FOR NO KEY UPDATE/);
    const count = at(/FROM evidence/);
    const insert = at(/INSERT INTO evidence/);
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(count).toBeGreaterThan(lock);
    expect(insert).toBeGreaterThan(count);
  });
});
