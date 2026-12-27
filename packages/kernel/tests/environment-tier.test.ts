import {
  buildCapsule,
  constraintSatisfied,
  DEFAULT_PROFILE,
  ENVIRONMENT_TIERS,
  type EvidenceByEnvironment,
  type HardConstraint,
  type IntentSnapshot,
  parseImCommand,
  reviewSurfaceSatisfies,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO_ID = 4242;

const profile = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'quest', accepted_kinds: ['trace'], metrics_schema: [] }],
};

const wornConstraint: HardConstraint = {
  id: 'C-WORN',
  definition_sha256: 'def-worn',
  invariant: 'Quest readiness requires worn-headset evidence',
  watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/auth/' }],
  surface: 'quest',
  blocks_merge: true,
  status: 'active',
  requires_review_surface: 'headset_worn',
};

function verdict(reviewSurface: string | null, environmentTier: string | null, seq = 1) {
  return {
    target_type: 'constraint',
    target_id: 'C-WORN',
    definition_sha256: 'def-worn',
    github_repo_id: REPO_ID,
    head_sha: 'a'.repeat(40),
    watch_tree_sha: 'tree-1',
    tier: 'real_surface_verdict',
    kind: 'trace',
    result: 'pass',
    seq,
    review_surface: reviewSurface,
    environment_tier: environmentTier,
  };
}

const smallIntent: IntentSnapshot = {
  version: 1,
  purpose: 'Billing works.',
  end_state: 'Billing is done.',
  outcomes: [
    {
      id: 'O-BILL',
      definition_sha256: 'outcome-hash',
      observable: 'Billing invoices are issued monthly',
      proof: 'Invoice ledger shows the monthly run',
      watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
      surface: 'quest',
      status: 'active',
    },
  ],
  constraints: [
    {
      id: 'C-BILL',
      definition_sha256: 'constraint-hash',
      invariant: 'Billing migrations require owner review before merge',
      watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
      surface: 'quest',
      blocks_merge: true,
      status: 'active',
    },
  ],
  forbidden: ['Never skip billing review'],
  unlocked: [],
};

function smallCapsule(evidenceEnvironments?: EvidenceByEnvironment) {
  return buildCapsule({
    request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
    intent: smallIntent,
    exceptions: [],
    branchScopes: [],
    evidenceEnvironments,
  });
}

function fillerWords(count: number): string {
  return Array.from({ length: count }, (_, index) => `filler${index % 12}`).join(' ');
}

describe('environment_tier (descriptive only)', () => {
  it('exports one const list with every tier', () => {
    expect(ENVIRONMENT_TIERS).toEqual(['offline_ci', 'local_gpu', 'headset_live']);
  });

  it('parses an env token on /im verdict, leaves it unset when omitted, and rejects others', () => {
    expect(
      parseImCommand(
        "/im verdict C-WORN pass sha:abcdef1 surface:headset_worn env:headset_live 'worn it'",
      ),
    ).toMatchObject({
      type: 'verdict',
      environmentTier: 'headset_live',
      reviewSurface: 'headset_worn',
    });
    expect(
      parseImCommand("/im verdict C-WORN pass sha:abcdef1 env:offline_ci 'ci only'"),
    ).toMatchObject({ type: 'verdict', environmentTier: 'offline_ci' });
    expect(
      parseImCommand("/im verdict C-WORN pass sha:abcdef1 env:local_gpu 'gpu box'"),
    ).toMatchObject({ type: 'verdict', environmentTier: 'local_gpu' });
    const omitted = parseImCommand("/im verdict C-WORN pass sha:abcdef1 'looks good'");
    expect(omitted.type === 'verdict' ? omitted.environmentTier : 'n/a').toBeUndefined();
    expect(() => parseImCommand("/im verdict C-WORN pass sha:abcdef1 env:on_quest 'nope'")).toThrow(
      /unknown verdict token/,
    );
  });

  it('headset_live without a headset_worn review surface never satisfies a worn requirement', () => {
    for (const surface of [null, 'web_reviewed', 'automated'] as const) {
      expect(
        constraintSatisfied(wornConstraint, {
          profile,
          evidence: [verdict(surface, 'headset_live')],
          githubRepoId: REPO_ID,
          watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
        }),
      ).toBe(false);
      expect(reviewSurfaceSatisfies('headset_worn', surface)).toBe(false);
    }
    // The tier also never relaxes a plain constraint: only the review
    // surface (or its absence of a requirement) decides satisfaction.
    expect(
      constraintSatisfied(wornConstraint, {
        profile,
        evidence: [verdict('headset_worn', null)],
        githubRepoId: REPO_ID,
        watchTreeShaByConstraint: { 'C-WORN': 'tree-1' },
      }),
    ).toBe(true);
  });

  it('capsule carries evidence_by_environment counts for tiers that have evidence', () => {
    const capsule = smallCapsule({
      offline_ci: { pass: 2, fail: 1, partial: 0, info: 1 },
      headset_live: { pass: 1, fail: 0, partial: 1, info: 0 },
    });
    expect(capsule.evidence_by_environment).toEqual({
      offline_ci: { pass: 2, fail: 1, partial: 0, info: 1 },
      headset_live: { pass: 1, fail: 0, partial: 1, info: 0 },
    });
    expect(capsule.budget_trimmed).not.toContain('evidence_by_environment');
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
  });

  it('capsule omits the field completely when no tiered evidence exists, leaving etag unchanged', () => {
    const without = smallCapsule(undefined);
    const withEmpty = smallCapsule({});
    expect(without.evidence_by_environment).toBeUndefined();
    expect(Object.hasOwn(without, 'evidence_by_environment')).toBe(false);
    expect(withEmpty.etag).toBe(without.etag);
    expect(withEmpty).toEqual(without);
  });

  it('drops evidence_by_environment with a budget_trimmed entry when it does not fit', () => {
    const invariant = `Billing migrations ${fillerWords(500)} require owner review.`;
    const observable = `Operators can issue billing invoices ${fillerWords(260)}.`;
    const proof = `Ledger evidence plans ${fillerWords(260)} show the run.`;
    const capsule = buildCapsule({
      request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
      intent: {
        ...smallIntent,
        constraints: [{ ...smallIntent.constraints[0]!, invariant }],
        outcomes: [{ ...smallIntent.outcomes[0]!, observable, proof }],
      },
      exceptions: [],
      branchScopes: [],
      evidenceEnvironments: {
        offline_ci: { pass: 3, fail: 1, partial: 0, info: 0 },
        local_gpu: { pass: 1, fail: 1, partial: 1, info: 0 },
        headset_live: { pass: 2, fail: 0, partial: 0, info: 1 },
      },
    });
    // Rule text is never cut, so the capsule is over budget and the
    // descriptive counts are what gets dropped.
    expect(capsule.constraints[0]?.invariant).toBe(invariant);
    expect(capsule.evidence_by_environment).toBeUndefined();
    expect(Object.hasOwn(capsule, 'evidence_by_environment')).toBe(false);
    expect(capsule.budget_trimmed).toContain('evidence_by_environment');
  });
});
