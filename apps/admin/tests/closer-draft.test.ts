import { describe, expect, it } from 'vitest';
import { type CloserDraft, editVerdict } from '../src/closer-binding';

function seededDraft(): CloserDraft {
  return {
    key: '123:abc1234',
    verdict: {
      outcome: 'pass',
      notes: 'Original observation notes',
      kinds: { 'CON-CLIN-03': 'trace', 'CON-CLIN-04': 'demo' },
    },
    ticked: ['CON-CLIN-03', 'CON-CLIN-04'],
    writes: {
      'CON-CLIN-03': {
        status: 'recorded',
        receipt: {
          evidenceId: 'EV-1',
          result: 'pass',
          summary: 'Recorded receipt',
          reviewSurface: 'quest3-webxr-runtime',
          environmentTier: 'real_surface_verdict',
          headSha: 'abc1234',
        },
      },
      'CON-CLIN-04': { status: 'failed', message: 'network timeout' },
      'CON-CLIN-05': { status: 'writing' },
    },
  };
}

describe('editVerdict', () => {
  it.each([
    {
      label: 'notes change',
      change: { notes: 'Revised observation notes' },
      expectedVerdict: {
        outcome: 'pass' as const,
        notes: 'Revised observation notes',
        kinds: { 'CON-CLIN-03': 'trace', 'CON-CLIN-04': 'demo' },
      },
    },
    {
      label: 'outcome change',
      change: { outcome: 'fail' as const },
      expectedVerdict: {
        outcome: 'fail' as const,
        notes: 'Original observation notes',
        kinds: { 'CON-CLIN-03': 'trace', 'CON-CLIN-04': 'demo' },
      },
    },
    {
      label: 'evidence-kind change',
      change: { kinds: { 'CON-CLIN-03': 'demo', 'CON-CLIN-04': 'demo' } },
      expectedVerdict: {
        outcome: 'pass' as const,
        notes: 'Original observation notes',
        kinds: { 'CON-CLIN-03': 'demo', 'CON-CLIN-04': 'demo' },
      },
    },
  ])(
    'replaces verdict identity and clears all writes on $label while preserving the rest',
    ({ change, expectedVerdict }) => {
      const original = seededDraft();
      const originalSnapshot = structuredClone(original);

      const next = editVerdict(original, change);

      // New verdict identity with the requested change applied.
      expect(next.verdict).toEqual(expectedVerdict);
      expect(next.verdict).not.toBe(original.verdict);

      // All writes cleared so old receipts cannot attach to the revised verdict.
      expect(next.writes).toEqual({});
      expect(next.writes).not.toBe(original.writes);

      // Ticked IDs and binding key preserved.
      expect(next.ticked).toEqual(['CON-CLIN-03', 'CON-CLIN-04']);
      expect(next.ticked).toBe(original.ticked);
      expect(next.key).toBe('123:abc1234');

      // The original draft is left intact (no mutation).
      expect(original).toEqual(originalSnapshot);
    },
  );
});
