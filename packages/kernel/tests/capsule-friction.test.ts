import type { DecisionRecord, HardConstraint, Outcome } from '@intentmeans/kernel';
import { buildCapsule } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const authOutcome: Outcome = {
  id: 'O-1',
  definition_sha256: 'aaa',
  observable: 'Users can sign in',
  proof: 'Login works',
  watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
  surface: 'owner_review',
  status: 'active',
};

const otherOutcome: Outcome = {
  ...authOutcome,
  id: 'O-2',
  watch_paths: [{ github_repo_id: 99, prefix: 'packages/other/' }],
};

const pathlessOutcome: Outcome = {
  id: 'O-3',
  definition_sha256: 'ccc',
  observable: 'Pathless',
  proof: 'Pathless proof',
  status: 'active',
};

const constraint: HardConstraint = {
  id: 'C-1',
  definition_sha256: 'def',
  invariant: 'Auth stays reviewed',
  watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
  surface: 'owner_review',
  blocks_merge: true,
  status: 'active',
};

function decision(overrides: Partial<DecisionRecord>): DecisionRecord {
  return {
    id: 'D-1',
    outcome_id: 'O-1',
    surface: 'owner_review',
    constraint_ids: [],
    status: 'open',
    question: 'Which flow?',
    budget: null,
    contenders: [
      {
        id: 'D-1:opt-1',
        label: 'A',
        github_repo_id: 11,
        ref: 'opt-1',
        ref_verified: true,
      },
    ],
    provisional_contender_id: null,
    verdict: null,
    triggers: [],
    supersedes_id: null,
    external_ref: null,
    version: 1,
    ...overrides,
  };
}

describe('capsule API friction fixes', () => {
  it('includes surface, status, and total_outcomes and honours include_all_outcomes', () => {
    const manyOutcomes: Outcome[] = [
      authOutcome,
      ...Array.from({ length: 6 }, (_, index) => ({
        ...pathlessOutcome,
        id: `O-P-${index}`,
      })),
    ];
    const capped = buildCapsule({
      request: {},
      intent: {
        version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: manyOutcomes,
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [],
    });
    expect(capped.total_outcomes).toBe(7);
    expect(capped.outcomes).toHaveLength(5);
    for (const outcome of capped.outcomes) {
      expect(outcome).toHaveProperty('surface');
      expect(outcome).toHaveProperty('status');
    }
    expect(capped.outcomes[0]?.surface).toBe('owner_review');

    const all = buildCapsule({
      request: { include_all_outcomes: true },
      intent: {
        version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: manyOutcomes,
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [],
    });
    expect(all.total_outcomes).toBe(7);
    expect(all.outcomes).toHaveLength(7);
    expect(all.etag).not.toBe(capped.etag);
  });

  it('does not return a decision via contender repo when its outcome watches other paths', () => {
    const otherDecision = decision({ id: 'D-2', outcome_id: 'O-2' });
    const capsule = buildCapsule({
      request: { github_repo_id: 11, paths: ['packages/auth/login.ts'] },
      intent: {
        version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: [authOutcome, otherOutcome, pathlessOutcome],
        constraints: [constraint],
        forbidden: [],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [],
      decisions: [decision({ id: 'D-1', outcome_id: 'O-1' }), otherDecision],
    });
    const ids = capsule.decisions.map((item) => item.id);
    expect(ids).toContain('D-1');
    expect(ids).not.toContain('D-2');
  });

  it('does not return watched-outcome decisions for nonexistent paths but honours include_all_decisions', () => {
    const decisions = [
      decision({ id: 'D-1', outcome_id: 'O-1' }),
      decision({ id: 'D-2', outcome_id: 'O-2', constraint_ids: [] }),
    ];
    const intent = {
      version: 1,
      purpose: 'p',
      end_state: 'e',
      outcomes: [authOutcome, otherOutcome],
      constraints: [constraint],
      forbidden: [],
      unlocked: [],
    };
    const missing = buildCapsule({
      request: { github_repo_id: 11, paths: ['nope/missing.ts'] },
      intent,
      exceptions: [],
      branchScopes: [],
      decisions,
    });
    expect(missing.decisions.map((item) => item.id)).not.toContain('D-1');
    expect(missing.decisions.map((item) => item.id)).not.toContain('D-2');

    const all = buildCapsule({
      request: {
        github_repo_id: 11,
        paths: ['nope/missing.ts'],
        include_all_decisions: true,
      },
      intent,
      exceptions: [],
      branchScopes: [],
      decisions,
    });
    expect(all.decisions.map((item) => item.id)).toEqual(expect.arrayContaining(['D-1', 'D-2']));
  });
});
