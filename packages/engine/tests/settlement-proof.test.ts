import {
  createRuntime,
  handleHttpTool,
  OPENCLINXR_PROJECT_ID,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const REPO_ID = 1230462619;
const REPO = 'simnova/OpenClinXR';
const REF_ONE = 'feat/api-friction-fixes-v2';
const REF_TWO = 'feat/contender-two';
// Seeded commits; each has a different apps/ui-xr tree.
const SHA_ONE = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_TWO = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_NEW = '8b4d110aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

type ConsoleDecision = {
  id: string;
  version: number;
  proof_attached: boolean;
  settle_unlocked: boolean;
  settleable_contender_id: string | null;
  verified_head_sha: string | null;
  contenders: Array<{
    id: string;
    proof_attached: boolean;
    current_head_sha: string | null;
    human_verdict: { result: string; head_sha: string | null } | null;
  }>;
};

describe('settlement is bound to the proven contender and its verdict SHA', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let owner: Headers;

  beforeEach(async () => {
    github = new FakeGithubClient();
    runtime = createRuntime(await openTestDb(), github, {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    const tokens = await seedDevConsole(runtime);
    owner = new Headers({ authorization: `Bearer ${tokens.owner}` });
    github.refs.set(`${REPO}:${REF_TWO}`, SHA_TWO);
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function call(name: string, body: Record<string, unknown>): Promise<unknown> {
    const res = await handleHttpTool(runtime, name, body, owner);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  async function openDecision(refs = [REF_ONE, REF_TWO]): Promise<string> {
    const opened = (await call('decision', {
      action: 'open',
      outcome_id: 'OUT-XR-07',
      surface: 'quest3-webxr-runtime',
      question: 'Which build ships?',
      constraint_ids: ['CON-CLIN-03'],
      budget: { max_rounds: 3 },
      contenders: refs.map((ref, index) => ({
        label: `Build ${index + 1}`,
        github_repo_id: REPO_ID,
        ref,
      })),
    })) as { decision: { id: string; version: number } };
    await call('decision', {
      action: 'finish',
      decision_id: opened.decision.id,
      expected_version: opened.decision.version,
    });
    return opened.decision.id;
  }

  const verdict = (
    targetType: 'constraint' | 'contender',
    targetId: string,
    headSha: string,
    result = 'pass',
    reviewSurface = 'headset_worn',
  ) =>
    call('record_evidence', {
      target_type: targetType,
      target_id: targetId,
      github_repo_id: REPO_ID,
      head_sha: headSha,
      kind: 'trace',
      uri: 'https://example.test/verdict',
      tier: 'real_surface_verdict',
      review_surface: reviewSurface,
      result,
      summary: `${targetType} ${result}`,
    });

  async function view(id: string): Promise<ConsoleDecision> {
    const body = (await call('get_console_state', {})) as { decisions: ConsoleDecision[] };
    const found = body.decisions.find((item) => item.id === id);
    if (!found) throw new Error(`missing ${id}`);
    return found;
  }

  const locked = {
    settle_unlocked: false,
    settleable_contender_id: null,
    verified_head_sha: null,
  };

  it.each(['fail', 'partial'])(
    'keeps a %s contender verdict visible but unproven',
    async (result) => {
      const id = await openDecision();
      await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
      await verdict('contender', `${id}:opt-1`, SHA_ONE, result);
      const decision = await view(id);
      expect(decision).toMatchObject({ ...locked, proof_attached: false });
      expect(decision.contenders[0]).toMatchObject({
        proof_attached: false,
        human_verdict: { result, head_sha: SHA_ONE },
      });
    },
  );

  it.each(['fail', 'partial'])('does not unlock on a %s constraint verdict', async (result) => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE, result);
    expect(await view(id)).toMatchObject({ ...locked, proof_attached: false });
  });

  it('unlocks contender 1 on a pass at its current head', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    const decision = await view(id);
    expect(decision).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-1`,
      verified_head_sha: SHA_ONE,
    });
    expect(decision.contenders.map((item) => item.proof_attached)).toEqual([true, false]);
  });

  it('locks constraint-only settlement after a web fail until another worn pass', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(true);
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE, 'fail', 'web_reviewed');
    expect((await view(id)).settle_unlocked).toBe(false);
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(true);
  });

  it('offers both verified heads without choosing one automatically', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await verdict('constraint', 'CON-CLIN-03', SHA_TWO);
    await verdict('contender', `${id}:opt-1`, SHA_ONE);
    await verdict('contender', `${id}:opt-2`, SHA_TWO);
    expect(await view(id)).toMatchObject({
      ...locked,
      contenders: [
        { id: `${id}:opt-1`, verified_head_sha: SHA_ONE },
        { id: `${id}:opt-2`, verified_head_sha: SHA_TWO },
      ],
    });
  });

  it('attributes a pass on contender 2 to contender 2 only, and it settles', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_TWO);
    await verdict('contender', `${id}:opt-2`, SHA_TWO);
    const decision = await view(id);
    expect(decision).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-2`,
      verified_head_sha: SHA_TWO,
    });
    expect(decision.contenders.map((item) => item.proof_attached)).toEqual([false, true]);

    const settled = (await call('select_winner', {
      decision_id: id,
      expected_version: decision.version,
      result: 'pass',
      winner_id: decision.settleable_contender_id,
      head_sha: decision.verified_head_sha,
      kind: 'trace',
      rationale: 'Worn session.',
      review_surface: 'headset_worn',
    })) as { decision: { verdict: unknown } };
    expect(settled.decision.verdict).toMatchObject({ winner_id: `${id}:opt-2`, head_sha: SHA_TWO });
    expect(await view(id)).toMatchObject({
      ...locked,
      proof_attached: true,
      contenders: [
        { id: `${id}:opt-1`, verified_head_sha: null },
        { id: `${id}:opt-2`, verified_head_sha: null },
      ],
    });
  });

  it('drops a pass once the contender head moves to a different watch tree', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await verdict('contender', `${id}:opt-1`, SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(true);
    await runtime.db.query(
      `UPDATE pr_evaluations SET head_sha = $1 WHERE project_id = $2 AND pr_number = 13`,
      [SHA_NEW, OPENCLINXR_PROJECT_ID],
    );
    const decision = await view(id);
    expect(decision).toMatchObject({ ...locked, proof_attached: false });
    expect(decision.contenders[0]).toMatchObject({
      proof_attached: false,
      human_verdict: { result: 'pass', head_sha: SHA_ONE },
    });
  });

  it('keeps a pass, and its own SHA, when a new head leaves the watch tree unchanged', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    const tree = github.objects.get(`${REPO_ID}:${SHA_ONE}:apps/ui-xr`);
    github.objects.set(`${REPO_ID}:${SHA_NEW}:apps/ui-xr`, tree ?? null);
    await runtime.db.query(
      `UPDATE pr_evaluations SET head_sha = $1 WHERE project_id = $2 AND pr_number = 13`,
      [SHA_NEW, OPENCLINXR_PROJECT_ID],
    );
    expect(await view(id)).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-1`,
      verified_head_sha: SHA_ONE,
    });
  });

  it('needs a contender verdict when constraint proof fits several contenders', async () => {
    const id = await openDecision([REF_ONE, REF_ONE]);
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect(await view(id)).toMatchObject({ ...locked, proof_attached: false });
    await verdict('contender', `${id}:opt-2`, SHA_ONE);
    expect(await view(id)).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-2`,
    });
    // Two proven contenders are a human choice, never an automatic one.
    await verdict('contender', `${id}:opt-1`, SHA_ONE);
    expect(await view(id)).toMatchObject({
      ...locked,
      proof_attached: true,
      contenders: [
        { id: `${id}:opt-1`, verified_head_sha: SHA_ONE },
        { id: `${id}:opt-2`, verified_head_sha: SHA_ONE },
      ],
    });
  });

  it('stays locked without constraint proof, on the wrong surface, or when GitHub is down', async () => {
    const id = await openDecision();
    await verdict('contender', `${id}:opt-1`, SHA_ONE, 'pass', 'web_reviewed');
    expect(await view(id)).toMatchObject({ ...locked, proof_attached: false });
    await verdict('contender', `${id}:opt-1`, SHA_ONE);
    expect(await view(id)).toMatchObject({ ...locked, proof_attached: true });
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(true);
    github.failGraphql = true;
    expect(await view(id)).toMatchObject({ ...locked, proof_attached: false });
  });

  it('does not let a fork PR with the same branch name set the contender head', async () => {
    const id = await openDecision([REF_TWO]);
    await runtime.db.query(
      `UPDATE pr_evaluations SET head_repo_id = 999, head_branch = $1 WHERE project_id = $2 AND pr_number = 13`,
      [REF_TWO, OPENCLINXR_PROJECT_ID],
    );
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(false);
    await verdict('constraint', 'CON-CLIN-03', SHA_TWO);
    expect((await view(id)).verified_head_sha).toBe(SHA_TWO);
  });

  const tweak = async (id: string, headSha: string | null) => {
    const before = await view(id);
    await call('select_winner', {
      decision_id: id,
      expected_version: before.version,
      result: 'tweak',
      winner_id: `${id}:opt-1`,
      ...(headSha ? { head_sha: headSha } : {}),
      kind: 'trace',
      rationale: 'Needs work.',
      review_surface: 'headset_worn',
    });
    const after = await view(id);
    await call('decision', {
      action: 'finish',
      decision_id: id,
      expected_version: after.version,
    });
  };

  it('does not unlock on an older constraint-only pass after a tweak at the same head', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(true);

    await tweak(id, SHA_ONE);

    const decision = await view(id);
    expect(decision).toMatchObject({ ...locked, proof_attached: false });
    expect(decision.contenders[0]).toMatchObject({ proof_attached: false });
  });

  it('does not unlock on an older contender pass after a tweak at the same head', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await verdict('contender', `${id}:opt-1`, SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(true);

    await tweak(id, SHA_ONE);

    const decision = await view(id);
    expect(decision).toMatchObject({ ...locked, proof_attached: false });
    expect(decision.contenders[0]).toMatchObject({
      proof_attached: false,
      human_verdict: { result: 'pass', head_sha: SHA_ONE },
    });
  });

  it('unlocks again when a new pass is recorded after a tweak at the same head (constraint-only)', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await tweak(id, SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(false);

    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect(await view(id)).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-1`,
      verified_head_sha: SHA_ONE,
    });
  });

  it('unlocks again when new constraint and contender passes are recorded after a tweak at the same head', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await verdict('contender', `${id}:opt-1`, SHA_ONE);
    await tweak(id, SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(false);

    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await verdict('contender', `${id}:opt-1`, SHA_ONE);
    const decision = await view(id);
    expect(decision).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-1`,
      verified_head_sha: SHA_ONE,
    });
    expect(decision.contenders[0]).toMatchObject({ proof_attached: true });
  });

  it('a tweak on contender 1 does not lock contender 2 with its own pass at a different commit', async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    await verdict('constraint', 'CON-CLIN-03', SHA_TWO);
    await verdict('contender', `${id}:opt-2`, SHA_TWO);
    expect((await view(id)).settleable_contender_id).toBe(`${id}:opt-2`);

    await tweak(id, SHA_ONE);

    const decision = await view(id);
    expect(decision).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-2`,
      verified_head_sha: SHA_TWO,
    });
    expect(decision.contenders.map((item) => item.proof_attached)).toEqual([false, true]);
  });

  it('a tweak on one Decision does not affect another Decision using the same constraint verdict', async () => {
    const id1 = await openDecision();
    const id2 = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect((await view(id1)).settle_unlocked).toBe(true);
    expect((await view(id2)).settle_unlocked).toBe(true);

    await tweak(id1, SHA_ONE);

    expect((await view(id1)).settle_unlocked).toBe(false);
    expect(await view(id2)).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id2}:opt-1`,
      verified_head_sha: SHA_ONE,
    });
  });

  it("a tweak recorded without head_sha keeps today's behaviour", async () => {
    const id = await openDecision();
    await verdict('constraint', 'CON-CLIN-03', SHA_ONE);
    expect((await view(id)).settle_unlocked).toBe(true);

    await tweak(id, null);

    expect(await view(id)).toMatchObject({
      settle_unlocked: true,
      settleable_contender_id: `${id}:opt-1`,
      verified_head_sha: SHA_ONE,
    });
  });

  describe('certified winner head is reported without contender/constraint verdicts', () => {
    async function certify(refs: string[], winnerIndex: number, headSha: string): Promise<string> {
      const id = await openDecision(refs);
      const before = await view(id);
      await call('select_winner', {
        decision_id: id,
        expected_version: before.version,
        result: 'pass',
        winner_id: `${id}:opt-${winnerIndex + 1}`,
        head_sha: headSha,
        kind: 'trace',
        rationale: 'Worn session.',
        review_surface: 'headset_worn',
      });
      return id;
    }

    it("reports the winner's moved PR head and keeps settle locked", async () => {
      const id = await certify([REF_ONE, REF_TWO], 0, SHA_ONE);
      await runtime.db.query(
        `UPDATE pr_evaluations SET head_sha = $1 WHERE project_id = $2 AND pr_number = 13`,
        [SHA_NEW, OPENCLINXR_PROJECT_ID],
      );
      const decision = await view(id);
      const winner = decision.contenders[0];
      const loser = decision.contenders[1];
      expect(winner?.current_head_sha).toBe(SHA_NEW);
      expect(winner?.current_head_sha).not.toBe(SHA_ONE);
      expect(loser?.current_head_sha).toBeNull();
      expect(decision).toMatchObject({ ...locked, proof_attached: true });
    });

    it('reports the moved head from resolveRef when there is no open PR', async () => {
      const id = await certify([REF_TWO, REF_ONE], 0, SHA_TWO);
      github.refs.set(`${REPO}:${REF_TWO}`, SHA_NEW);
      const decision = await view(id);
      expect(decision.contenders[0]?.current_head_sha).toBe(SHA_NEW);
      expect(decision.contenders[1]?.current_head_sha).toBeNull();
      expect(decision).toMatchObject({ ...locked, proof_attached: true });
    });

    it('reports an unchanged head equal to the certified verdict head', async () => {
      const id = await certify([REF_ONE, REF_TWO], 0, SHA_ONE);
      const decision = await view(id);
      expect(decision.contenders[0]?.current_head_sha).toBe(SHA_ONE);
      expect(decision.contenders[1]?.current_head_sha).toBeNull();
      expect(decision).toMatchObject({ ...locked, proof_attached: true });
    });

    it('returns null current head and still loads when resolveRef fails or is missing', async () => {
      const id = await certify([REF_TWO, REF_ONE], 0, SHA_TWO);
      github.failResolveRef = true;
      const decision = await view(id);
      expect(decision.contenders[0]?.current_head_sha).toBeNull();
      expect(decision).toMatchObject({ ...locked, proof_attached: true });
    });

    it('looks up the winners of several Decisions at the same time', async () => {
      const refThree = 'feat/contender-three';
      github.refs.set(`${REPO}:${refThree}`, SHA_NEW);
      const first = await certify([REF_TWO, REF_ONE], 0, SHA_TWO);
      const second = await certify([refThree, REF_ONE], 0, SHA_NEW);
      const original = github.resolveRef.bind(github);
      const waiting = new Set([REF_TWO, refThree]);
      let release = () => {};
      const bothStarted = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Each lookup finishes only once the other has started.
      github.resolveRef = (async (...args: Parameters<typeof original>) => {
        waiting.delete(String(args[2]));
        if (waiting.size === 0) {
          release();
        }
        await bothStarted;
        return original(...args);
      }) as typeof github.resolveRef;
      const state = (await call('get_console_state', {})) as { decisions: ConsoleDecision[] };
      const headOf = (id: string) =>
        state.decisions.find((item) => item.id === id)?.contenders[0]?.current_head_sha;
      expect(headOf(first)).toBe(SHA_TWO);
      expect(headOf(second)).toBe(SHA_NEW);
    });

    it('makes no resolveRef call for an open/awaiting Decision with no human verdict', async () => {
      const id = await openDecision([REF_TWO, REF_ONE]);
      const calls: string[] = [];
      const original = github.resolveRef.bind(github);
      github.resolveRef = (async (...args: Parameters<typeof original>) => {
        calls.push(String(args[2]));
        return original(...args);
      }) as typeof github.resolveRef;
      const before = calls.length;
      await view(id);
      const forThisDecision = calls
        .slice(before)
        .filter((ref) => ref === REF_TWO || ref === REF_ONE);
      expect(forThisDecision).toHaveLength(0);
      const awaiting = await view(id);
      expect(awaiting.contenders[0]?.current_head_sha).toBeNull();
      const forThisDecisionAfter = calls
        .slice(before)
        .filter((ref) => ref === REF_TWO || ref === REF_ONE);
      expect(forThisDecisionAfter).toHaveLength(0);
    });

    it('keeps settle_unlocked false for the certified Decision in every case', async () => {
      const id = await certify([REF_ONE, REF_TWO], 0, SHA_ONE);
      await runtime.db.query(
        `UPDATE pr_evaluations SET head_sha = $1 WHERE project_id = $2 AND pr_number = 13`,
        [SHA_NEW, OPENCLINXR_PROJECT_ID],
      );
      const moved = await view(id);
      expect(moved.settle_unlocked).toBe(false);

      const id2 = await certify([REF_TWO, REF_ONE], 0, SHA_TWO);
      github.refs.delete(`${REPO}:${REF_TWO}`);
      const missing = await view(id2);
      expect(missing.settle_unlocked).toBe(false);
      expect(missing.contenders[0]?.current_head_sha).toBeNull();
    });
  });
});
