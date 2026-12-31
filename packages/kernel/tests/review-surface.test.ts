import {
  constraintSatisfied,
  DEFAULT_PROFILE,
  evaluateMergeGroupGate,
  evaluateScopeGate,
  type HardConstraint,
  parseConstraints,
  parseImCommand,
  parseOutcomes,
  reviewSurfaceSatisfies,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const profile = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'quest', accepted_kinds: ['trace'], metrics_schema: [] }],
};

const wornConstraint: HardConstraint = {
  id: 'C-WORN',
  definition_sha256: 'def-worn',
  invariant: 'Quest readiness requires worn-headset evidence',
  watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
  surface: 'quest',
  blocks_merge: true,
  status: 'active',
  requires_review_surface: 'headset_worn',
};

function verdict(reviewSurface: string | null | undefined, seq = 1, legacy = false) {
  return {
    target_type: 'constraint',
    target_id: 'C-WORN',
    definition_sha256: 'def-worn',
    github_repo_id: 11,
    head_sha: 'a'.repeat(40),
    watch_tree_sha: 'tree-1',
    tier: 'real_surface_verdict',
    kind: 'trace',
    result: 'pass',
    seq,
    review_surface: reviewSurface,
    review_surface_legacy: legacy,
  };
}

describe('review_surface separation (A5)', () => {
  it('web_reviewed never satisfies a headset_worn requirement', () => {
    expect(
      constraintSatisfied(wornConstraint, {
        profile,
        evidence: [verdict('web_reviewed')],
        githubRepoId: 11,
        watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      }),
    ).toBe(false);
    expect(
      constraintSatisfied(wornConstraint, {
        profile,
        evidence: [verdict('automated')],
        githubRepoId: 11,
        watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      }),
    ).toBe(false);
  });

  it('headset_worn satisfies, legacy null keeps prior meaning, post-011 unspecified null does not', () => {
    expect(
      constraintSatisfied(wornConstraint, {
        profile,
        evidence: [verdict('headset_worn')],
        githubRepoId: 11,
        watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      }),
    ).toBe(true);
    // Legacy pre-011 rows (review_surface_legacy) keep their prior meaning.
    expect(
      constraintSatisfied(wornConstraint, {
        profile,
        evidence: [verdict(null, 1, true)],
        githubRepoId: 11,
        watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      }),
    ).toBe(true);
    // Post-011 unspecified (omitted) surface: NULL must not satisfy worn.
    expect(
      constraintSatisfied(wornConstraint, {
        profile,
        evidence: [verdict(null)],
        githubRepoId: 11,
        watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      }),
    ).toBe(false);
    expect(reviewSurfaceSatisfies('headset_worn', 'web_reviewed')).toBe(false);
    expect(reviewSurfaceSatisfies('headset_worn', undefined)).toBe(false);
    expect(reviewSurfaceSatisfies('headset_worn', undefined, { legacyNull: true })).toBe(true);
    expect(reviewSurfaceSatisfies('headset_worn', null, { legacyNull: true })).toBe(true);
    expect(reviewSurfaceSatisfies('headset_worn', null)).toBe(false);
    expect(reviewSurfaceSatisfies(undefined, 'web_reviewed')).toBe(true);
    expect(reviewSurfaceSatisfies(undefined, null)).toBe(true);
  });

  it('a web_reviewed verdict still satisfies a constraint with no worn requirement', () => {
    const plain: HardConstraint = { ...wornConstraint, requires_review_surface: undefined };
    expect(
      constraintSatisfied(plain, {
        profile,
        evidence: [verdict('web_reviewed')],
        githubRepoId: 11,
        watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      }),
    ).toBe(true);
  });

  it('applies the latest eligible verdict to PR and merge-group proof', () => {
    const gateProfile = {
      ...DEFAULT_PROFILE,
      surfaces: profile.surfaces,
      scope_gate: {
        ...DEFAULT_PROFILE.scope_gate,
        path_groups: ['packages/**'],
        amber_max_files: 20,
        amber_max_path_groups: 2,
        red_max_files: 50,
      },
    };
    const base = {
      enforcementStatus: 'enforced' as const,
      defaultBranch: 'main',
      baseBranch: 'main',
      githubRepoId: 11,
      headRepoId: 11,
      changedFiles: [{ path: 'packages/auth/login.ts', status: 'modified' as const }],
      profile: gateProfile,
      scope: {
        holder_id: 'wrk_1',
        holder_github_user_id: 42,
        outcome_id: 'O-1',
        paths: ['packages/auth/'],
      },
      principals: [
        {
          id: 'own_1',
          role: 'owner' as const,
          github_user_id: 1,
          frozen_at: null,
          unfrozen_at: null,
          revoked_at: null,
        },
        {
          id: 'wrk_1',
          role: 'worker' as const,
          github_user_id: 42,
          frozen_at: null,
          unfrozen_at: null,
          revoked_at: null,
        },
      ],
      prAuthorGhId: 42,
      lastSenderGhId: 42,
      exceptions: [],
      outcomes: [
        {
          id: 'O-1',
          definition_sha256: 'abc',
          observable: 'x',
          proof: 'y',
          watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
          status: 'active' as const,
        },
      ],
      constraints: [wornConstraint],
      watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      now: new Date('2026-12-21T00:00:00Z'),
      headPushedAt: new Date('2026-12-20T00:00:00Z'),
    };
    const webOnly = evaluateScopeGate({ ...base, evidence: [verdict('web_reviewed')] });
    expect(webOnly.proofStatus).toBe('pending');
    const unspecified = evaluateScopeGate({ ...base, evidence: [verdict(null)] });
    expect(unspecified.proofStatus).toBe('pending');
    const legacy = evaluateScopeGate({ ...base, evidence: [verdict(null, 1, true)] });
    expect(legacy.proofStatus).toBe('verified');
    const worn = evaluateScopeGate({ ...base, evidence: [verdict('headset_worn')] });
    expect(worn.proofStatus).toBe('verified');

    for (const surface of ['web_reviewed', null]) {
      for (const result of ['fail', 'partial']) {
        const evidence = [
          verdict('headset_worn'),
          { ...verdict(surface, 2), result: 'info' },
          { ...verdict(surface, 3), result, watch_tree_sha: 'other' },
          { ...verdict(surface, 4), result, definition_sha256: 'other' },
          verdict(surface, 5),
        ];
        const input = {
          ...base,
          evidence,
          headSha: 'b'.repeat(40),
          decisions: [],
          decisionTreeShaById: {},
        };
        const check = (status: 'verified' | 'pending') => {
          expect(constraintSatisfied(wornConstraint, input)).toBe(status === 'verified');
          expect(evaluateScopeGate(input).proofStatus).toBe(status);
          expect(evaluateMergeGroupGate(input).proofStatus).toBe(status);
        };
        check('verified');
        evidence.push({ ...verdict(surface, 6), result });
        check('pending');
        evidence.push(verdict(surface, 7));
        check('pending');
        evidence.push(verdict('headset_worn', 8));
        check('verified');
      }
    }
  });

  it('parses requires_review_surface and rejects invalid values', () => {
    const parsed = parseConstraints(
      [
        {
          id: 'C-9',
          invariant: 'worn only',
          watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
          surface: 'quest',
          blocks_merge: true,
          requires_review_surface: 'headset_worn',
        },
      ],
      profile,
    );
    expect(parsed[0]?.requires_review_surface).toBe('headset_worn');
    expect(() =>
      parseConstraints(
        [
          {
            id: 'C-9',
            invariant: 'worn only',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'quest',
            blocks_merge: true,
            requires_review_surface: 'browser',
          },
        ],
        profile,
      ),
    ).toThrow(/requires_review_surface/);
    const outcomes = parseOutcomes(
      [
        {
          id: 'O-9',
          observable: 'x',
          proof: 'y',
          requires_review_surface: 'headset_worn',
        },
      ],
      profile,
    );
    expect(outcomes[0]?.requires_review_surface).toBe('headset_worn');
  });

  it('parses an explicit surface token on /im verdict and leaves it unset when omitted', () => {
    expect(
      parseImCommand("/im verdict C-WORN pass sha:abcdef1 surface:headset_worn 'worn it'"),
    ).toMatchObject({ type: 'verdict', reviewSurface: 'headset_worn' });
    expect(
      parseImCommand("/im verdict C-WORN pass sha:abcdef1 surface:web_reviewed 'browser only'"),
    ).toMatchObject({ type: 'verdict', reviewSurface: 'web_reviewed' });
    const omitted = parseImCommand("/im verdict C-WORN pass sha:abcdef1 'looks good'");
    expect(omitted.type === 'verdict' ? omitted.reviewSurface : 'n/a').toBeUndefined();
    expect(() =>
      parseImCommand("/im verdict C-WORN pass sha:abcdef1 surface:browser 'nope'"),
    ).toThrow(/unknown verdict token/);
  });
});
