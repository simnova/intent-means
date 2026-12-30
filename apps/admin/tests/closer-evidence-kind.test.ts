import { evidenceKind, type TriggeredConstraint } from '@intentmeans/admin/closer-binding';
import { describe, expect, it } from 'vitest';

function constraint(overrides: Partial<TriggeredConstraint> = {}): TriggeredConstraint {
  return {
    id: 'C-ONE',
    invariant: 'C-ONE must hold',
    touched: true,
    surface: 'clinic',
    requires_review_surface: null,
    accepted_kinds: ['walkthrough', 'photo', 'recording'],
    watch_paths: ['src/'],
    definition_sha256: 'def-C-ONE',
    ...overrides,
  };
}

describe('evidenceKind', () => {
  it('reuses saved choices across accepted-kind changes and applies them only to the matching constraint', () => {
    const choices = { 'C-ONE': 'photo', 'C-OTHER': 'recording' };

    // Same saved choices, but the accepted kinds for C-ONE have changed.
    const removed = constraint({ accepted_kinds: ['walkthrough', 'recording'] });
    expect(evidenceKind(removed, choices)).toBeNull();

    const soleReplacement = constraint({ accepted_kinds: ['recording'] });
    expect(evidenceKind(soleReplacement, choices)).toBe('recording');

    const empty = constraint({ accepted_kinds: [] });
    expect(evidenceKind(empty, choices)).toBeNull();

    const valid = constraint({ accepted_kinds: ['photo', 'recording'] });
    expect(evidenceKind(valid, choices)).toBe('photo');

    // The saved choice for C-OTHER does not apply to C-ONE.
    const noMatchForConstraint = constraint({
      id: 'C-ONE',
      accepted_kinds: ['walkthrough', 'recording'],
    });
    expect(evidenceKind(noMatchForConstraint, { 'C-OTHER': 'walkthrough' })).toBeNull();
  });
});
