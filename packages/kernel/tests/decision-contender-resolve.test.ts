import {
  DEFAULT_PROFILE,
  type DecisionContender,
  type DecisionRecord,
  evaluateScopeGate,
  type Outcome,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

type GateInput = Parameters<typeof evaluateScopeGate>[0];

const REPO = 11;
const OTHER_REPO = 99;
const OWNER_GH = 1;
const WORKER_GH = 42;
const NOW = new Date('2026-12-21T00:00:00Z');
const HEAD_SHA = `abc1234${'0'.repeat(33)}`;
const WINNER = 'D-1:winner';
const LOSER = 'D-1:loser';

const outcome: Outcome = {
  id: 'O-1',
  definition_sha256: 'o-sha',
  observable: 'works',
  proof: 'seen',
  watch_paths: [{ github_repo_id: REPO, prefix: 'src/' }],
  status: 'active',
};

function contender(
  id: string,
  ref: string,
  patch: Partial<DecisionContender> = {},
): DecisionContender {
  return { id, label: id, github_repo_id: REPO, ref, ref_verified: true, ...patch };
}

function decision(contenders: DecisionContender[], winnerId: string, id = 'D-1'): DecisionRecord {
  return {
    id,
    outcome_id: 'O-1',
    surface: 'review',
    constraint_ids: [],
    status: 'certified',
    question: 'which?',
    budget: null,
    contenders,
    provisional_contender_id: null,
    verdict: {
      winner_id: winnerId,
      certified_tree_sha: 'dtree',
      result: 'pass',
      rationale: 'better',
      assumptions: [],
      tier: 'real_surface_verdict',
      actor_id: 'own',
      at: '2026-12-20T00:00:00Z',
    },
    triggers: [],
    supersedes_id: null,
    external_ref: null,
    version: 1,
  };
}

function rulingDecision(id: string, treeSha: string): DecisionRecord {
  const base = decision([contender(`${id}:opt-1`, 'ruling-ref')], `${id}:opt-1`, id);
  return {
    ...base,
    verdict: { ...base.verdict!, certified_tree_sha: treeSha },
  };
}

function run(args: {
  contenders: DecisionContender[];
  winnerId?: string;
  headBranch: string;
  headSha: string;
  scopeContenderId?: string | null;
  decisions?: DecisionRecord[];
  scopeDecisionId?: string | null;
  decisionTreeShaById?: Record<string, string>;
}): ReturnType<typeof evaluateScopeGate> {
  const input: GateInput = {
    enforcementStatus: 'enforced',
    defaultBranch: 'main',
    baseBranch: 'main',
    githubRepoId: REPO,
    headRepoId: REPO,
    prNumber: 5,
    headSha: args.headSha,
    headBranch: args.headBranch,
    changedFiles: [{ path: 'src/a.ts', status: 'modified' }],
    profile: DEFAULT_PROFILE,
    scope: {
      holder_id: 'wrk',
      holder_github_user_id: WORKER_GH,
      outcome_id: 'O-1',
      paths: ['src/'],
      decision_id: args.scopeDecisionId ?? null,
      contender_id: args.scopeContenderId ?? null,
    },
    principals: [
      {
        id: 'own',
        role: 'owner',
        github_user_id: OWNER_GH,
        frozen_at: null,
        unfrozen_at: null,
        revoked_at: null,
      },
      {
        id: 'wrk',
        role: 'worker',
        github_user_id: WORKER_GH,
        frozen_at: null,
        unfrozen_at: null,
        revoked_at: null,
      },
    ],
    prAuthorGhId: WORKER_GH,
    lastSenderGhId: WORKER_GH,
    exceptions: [],
    outcomes: [outcome],
    constraints: [],
    evidence: [],
    watchTreeShaByConstraint: {},
    decisions: args.decisions ?? [decision(args.contenders, args.winnerId ?? WINNER)],
    decisionTreeShaById: args.decisionTreeShaById ?? { 'D-1': 'dtree' },
    now: NOW,
    headPushedAt: new Date('2026-12-20T00:00:00Z'),
  };
  return evaluateScopeGate(input);
}

function expectWinner(result: ReturnType<typeof evaluateScopeGate>): void {
  expect(result.matchedDecisionIds).toEqual(['D-1']);
  expect(result).toMatchObject({ scopeStatus: 'ok', conclusion: 'success' });
  expect(result.diagnosis).not.toContain('FAULT Decision D-1 winner is D-1:winner');
  expect(result.diagnosis).not.toContain('FAULT Decision D-1 contender unresolved');
}

function expectUnresolved(result: ReturnType<typeof evaluateScopeGate>): void {
  expect(result.matchedDecisionIds).toEqual(['D-1']);
  expect(result).toMatchObject({ scopeStatus: 'fault', conclusion: 'failure' });
  expect(result.diagnosis).toContain('FAULT Decision D-1 contender unresolved');
}

describe('decision contender resolution', () => {
  it('never matches an empty ref', () => {
    expectUnresolved(
      run({
        contenders: [contender(WINNER, '', { ref_verified: false }), contender(LOSER, 'other')],
        headBranch: 'unrelated',
        headSha: HEAD_SHA,
      }),
    );
    // An empty-ref loser listed first must not shadow the exact winner.
    expectWinner(
      run({
        contenders: [contender(LOSER, '', { ref_verified: false }), contender(WINNER, 'feature')],
        headBranch: 'feature',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('does not match a short hex-looking branch name by SHA prefix', () => {
    for (const [ref, headSha] of [
      ['fa', `fa${'0'.repeat(38)}`],
      ['dead', `dead${'0'.repeat(36)}`],
    ] as const) {
      expectUnresolved(
        run({
          contenders: [contender(WINNER, ref), contender(LOSER, 'other')],
          headBranch: 'unrelated',
          headSha,
        }),
      );
    }
  });

  it('prefers an exact branch match over an earlier abbreviated-SHA prefix', () => {
    expectWinner(
      run({
        contenders: [contender(LOSER, 'abc1234'), contender(WINNER, 'feature-winner')],
        headBranch: 'feature-winner',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('prefers an exact full SHA match over an earlier abbreviated-SHA prefix', () => {
    expectWinner(
      run({
        contenders: [contender(LOSER, 'abc1234'), contender(WINNER, HEAD_SHA)],
        headBranch: 'unrelated',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('matches a valid 7-character abbreviated SHA', () => {
    expectWinner(
      run({
        contenders: [contender(WINNER, 'abc1234'), contender(LOSER, 'other')],
        headBranch: 'unrelated',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('matches an uppercase SHA case-insensitively', () => {
    expectWinner(
      run({
        contenders: [contender(WINNER, 'ABC1234'), contender(LOSER, 'other')],
        headBranch: 'unrelated',
        headSha: HEAD_SHA,
      }),
    );
    expectWinner(
      run({
        contenders: [contender(WINNER, HEAD_SHA.toUpperCase()), contender(LOSER, 'other')],
        headBranch: 'unrelated',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('fails closed when an abbreviated SHA matches more than one contender', () => {
    expectUnresolved(
      run({
        contenders: [contender(WINNER, 'abc1234'), contender(LOSER, 'abc12345')],
        headBranch: 'unrelated',
        headSha: `abc12345${'0'.repeat(32)}`,
      }),
    );
  });

  it('ignores a contender from another repo that would otherwise match', () => {
    expectUnresolved(
      run({
        contenders: [
          contender(WINNER, 'feature', { github_repo_id: OTHER_REPO }),
          contender(LOSER, 'other'),
        ],
        headBranch: 'feature',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('does not let another repo contender create abbreviated ambiguity', () => {
    expectWinner(
      run({
        contenders: [
          contender(WINNER, 'abc1234'),
          contender(LOSER, 'abc1234', { github_repo_id: OTHER_REPO }),
        ],
        headBranch: 'unrelated',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('keeps scope contender precedence', () => {
    expectWinner(
      run({
        contenders: [contender(WINNER, 'other'), contender(LOSER, 'another')],
        headBranch: 'unrelated',
        headSha: HEAD_SHA,
        scopeContenderId: WINNER,
      }),
    );
  });

  it('keeps the single-contender ruling fallback', () => {
    expectWinner(
      run({
        contenders: [contender(WINNER, 'unrelated-ref')],
        headBranch: 'feature-x',
        headSha: HEAD_SHA,
      }),
    );
  });

  it('ignores a scope contender bound to another certified Decision', () => {
    const d1 = rulingDecision('D-1', 'tree-1');
    const d2 = rulingDecision('D-2', 'tree-2');
    const result = run({
      contenders: [],
      headBranch: 'feature',
      headSha: HEAD_SHA,
      decisions: [d1, d2],
      scopeDecisionId: 'D-2',
      scopeContenderId: 'D-2:opt-1',
      decisionTreeShaById: { 'D-1': 'tree-1', 'D-2': 'tree-2' },
    });
    expect(result.matchedDecisionIds).toEqual(['D-1', 'D-2']);
    expect(result).toMatchObject({
      scopeStatus: 'ok',
      proofStatus: 'verified',
      conclusion: 'success',
    });
    expect(result.diagnosis.join('\n')).not.toContain('FAULT');
  });

  it('reports tree drift on another Decision without a winner fault for the scope Decision', () => {
    const d1 = rulingDecision('D-1', 'tree-1');
    const d2 = rulingDecision('D-2', 'tree-2');
    const result = run({
      contenders: [],
      headBranch: 'feature',
      headSha: HEAD_SHA,
      decisions: [d1, d2],
      scopeDecisionId: 'D-2',
      scopeContenderId: 'D-2:opt-1',
      decisionTreeShaById: { 'D-1': 'drifted', 'D-2': 'tree-2' },
    });
    expect(result.matchedDecisionIds).toEqual(['D-1', 'D-2']);
    expect(result).toMatchObject({ scopeStatus: 'ok', proofStatus: 'pending' });
    expect(result.diagnosis).toContain('PROOF pending CONTENDER_DRIFTED D-1');
    expect(result.diagnosis.join('\n')).not.toContain('FAULT');
  });

  it('still faults when the scope is bound to a certified Decision losing contender', () => {
    const result = run({
      contenders: [contender(WINNER, 'feature'), contender(LOSER, 'other')],
      headBranch: 'feature',
      headSha: HEAD_SHA,
      scopeContenderId: LOSER,
    });
    expect(result.matchedDecisionIds).toEqual(['D-1']);
    expect(result).toMatchObject({ scopeStatus: 'fault', conclusion: 'failure' });
    expect(result.diagnosis).toContain(`FAULT Decision D-1 winner is ${WINNER}`);
  });

  it('leaves a two-contender Decision unresolved when the scope is bound to another Decision', () => {
    const d1 = decision([contender(WINNER, 'branch-one'), contender(LOSER, 'branch-two')], WINNER);
    const d2 = rulingDecision('D-2', 'tree-2');
    const result = run({
      contenders: [],
      headBranch: 'unrelated',
      headSha: HEAD_SHA,
      decisions: [d1, d2],
      scopeDecisionId: 'D-2',
      scopeContenderId: 'D-2:opt-1',
      decisionTreeShaById: { 'D-1': 'dtree', 'D-2': 'tree-2' },
    });
    expect(result.matchedDecisionIds).toEqual(['D-1', 'D-2']);
    expect(result).toMatchObject({ scopeStatus: 'fault', conclusion: 'failure' });
    expect(result.diagnosis).toContain('FAULT Decision D-1 contender unresolved');
  });
});
