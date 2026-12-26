import {
  buildCapsule,
  crossedBoundedContexts,
  parseBoundedContextInput,
  parseGlossaryTermInput,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const kernelContext = parseBoundedContextInput({
  context_key: 'charter-intent',
  name: 'Charter',
  purpose: 'Durable Intent',
  watch_paths: ['packages/kernel/**', 'DESIGN.md'],
  owned_concepts: ['Intent'],
  upstream_contexts: [],
  downstream_contexts: ['admin-surface'],
});

const adminContext = parseBoundedContextInput({
  context_key: 'admin-surface',
  name: 'Admin',
  purpose: 'SPA',
  watch_paths: ['apps/admin/**'],
  owned_concepts: ['Field Instrument'],
  upstream_contexts: ['charter-intent'],
  downstream_contexts: [],
});

const intentTerm = parseGlossaryTermInput({
  term_key: 'intent',
  canonical_term: 'Intent',
  definition: 'Human-owned intent',
  bounded_context_key: 'charter-intent',
  forbidden_aliases: ['prompt'],
  examples: ['Purpose stays locked'],
});

const sharedTerm = parseGlossaryTermInput({
  term_key: 'project-owner',
  canonical_term: 'Project Owner',
  definition: 'Human owner',
  bounded_context_key: null,
  forbidden_aliases: ['admin user'],
  examples: [],
});

describe('DDD domain model primitives', () => {
  it('rejects invalid slugs and watch globs', () => {
    expect(() =>
      parseBoundedContextInput({
        context_key: 'Charter Intent',
        name: 'Charter',
        purpose: 'x',
      }),
    ).toThrow(/slug/);
    expect(() =>
      parseBoundedContextInput({
        context_key: 'charter-intent',
        name: 'Charter',
        purpose: 'x',
        watch_paths: ['../secret'],
      }),
    ).toThrow(/glob/);
  });

  it('reports crossed bounded contexts for changed paths', () => {
    const crossed = crossedBoundedContexts(
      ['packages/kernel/src/capsule.ts', 'apps/admin/src/App.tsx'],
      [kernelContext, adminContext],
    );
    expect(crossed.map((entry) => entry.context_key)).toEqual(['admin-surface', 'charter-intent']);
  });

  it('prioritizes path-matched contexts and shared glossary terms in the capsule', () => {
    const capsule = buildCapsule({
      request: { paths: ['apps/admin/src/App.tsx'] },
      intent: {
        version: 1,
        purpose: 'Ship',
        end_state: 'Done',
        outcomes: [],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [],
      boundedContexts: [kernelContext, adminContext],
      glossaryTerms: [intentTerm, sharedTerm],
    });
    expect(capsule.bounded_contexts[0]?.context_key).toBe('admin-surface');
    // Path-filtered capsules strictly filter contexts (and their terms) to
    // what the paths touch; shared null-context terms stay project-wide.
    expect(capsule.bounded_contexts.map((context) => context.context_key)).toEqual([
      'admin-surface',
    ]);
    expect(capsule.ubiquitous_language.map((term) => term.term_key)).toEqual(['project-owner']);
    expect(capsule.etag.startsWith('sha256:')).toBe(true);
  });
});
