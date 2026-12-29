import { describe, expect, it } from 'vitest';
import type { ConsoleState } from '../src/api.js';
import { closeBlocker, type TriggeredConstraint } from '../src/closer-binding.js';

type Viewer = ConsoleState['viewer'];

const constraint = (overrides: Partial<TriggeredConstraint> = {}): TriggeredConstraint => ({
  id: 'CON-CLIN-03',
  invariant: 'comfort',
  touched: true,
  surface: 'quest3-webxr-runtime',
  requires_review_surface: null,
  accepted_kinds: ['trace'],
  watch_paths: ['apps/ui-xr/'],
  definition_sha256: 'def-3',
  ...overrides,
});

const delegated = (scope: Viewer['closer_scope']): Viewer => ({
  principal_id: 'cls_maya',
  role: 'delegated_closer',
  closer_scope: scope,
});

const owner: Viewer = {
  principal_id: 'own_patrick',
  role: 'owner',
  closer_scope: null,
};

const BLOCKED = 'NOT YOURS TO CLOSE · outside your closer scope';
const ADVISORY = 'ADVISORY · no review surface accepts a verdict for this constraint';

describe('closeBlocker', () => {
  const cases: Array<{
    name: string;
    viewer: Viewer;
    target: TriggeredConstraint;
    expected: string | null;
  }> = [
    {
      name: 'blocks a delegated closer when the constraint id is outside scope',
      viewer: delegated({ constraint_ids: ['CON-OTHER'], surfaces: ['quest3-webxr-runtime'] }),
      target: constraint(),
      expected: BLOCKED,
    },
    {
      name: 'blocks a delegated closer when the surface is outside scope',
      viewer: delegated({ constraint_ids: ['CON-CLIN-03'], surfaces: ['other-surface'] }),
      target: constraint(),
      expected: BLOCKED,
    },
    {
      name: 'blocks a delegated closer when scope is missing',
      viewer: delegated(null),
      target: constraint(),
      expected: BLOCKED,
    },
    {
      name: 'allows review when delegated scope matches constraint id and surface',
      viewer: delegated({
        constraint_ids: ['CON-CLIN-03'],
        surfaces: ['quest3-webxr-runtime'],
      }),
      target: constraint(),
      expected: null,
    },
    {
      name: 'owner bypasses scope but gets advisory when the constraint has no surface',
      viewer: owner,
      target: constraint({ surface: null }),
      expected: ADVISORY,
    },
    {
      name: 'owner bypasses scope but gets advisory when no evidence kind is accepted',
      viewer: owner,
      target: constraint({ accepted_kinds: [] }),
      expected: ADVISORY,
    },
  ];

  it.each(cases)('$name', ({ viewer, target, expected }) => {
    expect(closeBlocker(viewer, target)).toBe(expected);
  });
});
