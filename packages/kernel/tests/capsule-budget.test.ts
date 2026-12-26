import type {
  BoundedContext,
  DecisionRecord,
  GlossaryTerm,
  HardConstraint,
  IntentSnapshot,
  Outcome,
} from '@intentmeans/kernel';
import { buildCapsule } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO_ID = 4242;

const billingContext: BoundedContext = {
  context_key: 'billing-context',
  name: 'Billing',
  purpose: 'Billing invoices and migrations',
  watch_paths: ['packages/billing/**'],
  owned_concepts: ['Invoice'],
  upstream_contexts: [],
  downstream_contexts: [],
  status: 'active',
};

const opsContext: BoundedContext = {
  context_key: 'ops-context',
  name: 'Ops',
  purpose: 'Operations tooling',
  watch_paths: ['packages/ops/**'],
  owned_concepts: ['Runbook'],
  upstream_contexts: [],
  downstream_contexts: [],
  status: 'active',
};

const billingOutcome: Outcome = {
  id: 'O-BILL',
  definition_sha256: 'outcome-hash',
  observable: 'Billing invoices are issued monthly',
  proof: 'Invoice ledger shows the monthly run',
  watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
  surface: 'owner_review',
  status: 'active',
};

const billingConstraint: HardConstraint = {
  id: 'C-BILL',
  definition_sha256: 'constraint-hash',
  invariant: 'Billing migrations require owner review before merge',
  watch_paths: [
    { github_repo_id: REPO_ID, prefix: 'packages/billing/' },
    { github_repo_id: REPO_ID, prefix: 'packages/elsewhere/' },
  ],
  surface: 'owner_review',
  blocks_merge: true,
  status: 'active',
};

function fillerWords(seed: number, count: number): string {
  const words = [
    'alpha',
    'bravo',
    'charlie',
    'delta',
    'echo',
    'foxtrot',
    'golf',
    'hotel',
    'india',
    'juliet',
    'kilo',
    'lima',
  ];
  return Array.from({ length: count }, (_, index) => {
    const word = words[(seed + index) % words.length] ?? 'alpha';
    return `${word}${(seed + index) % 7}`;
  }).join(' ');
}

function longDefinition(seed: number, sentences = 6): string {
  return `${fillerWords(seed, 90)} ${fillerWords(seed + 3, 90)}. ${fillerWords(seed + 5, sentences * 10)}.`;
}

function term(
  termKey: string,
  canonicalTerm: string,
  boundedContextKey: string | null,
  definition: string,
  forbiddenAliases: string[] = [`old ${termKey}`],
): GlossaryTerm {
  return {
    term_key: termKey,
    canonical_term: canonicalTerm,
    definition,
    bounded_context_key: boundedContextKey,
    forbidden_aliases: forbiddenAliases,
    examples: [`example for ${termKey}`],
    status: 'active',
  };
}

function decision(question: string): DecisionRecord {
  return {
    id: 'D-1',
    outcome_id: 'O-BILL',
    surface: 'owner_review',
    constraint_ids: ['C-BILL'],
    status: 'open',
    question,
    budget: null,
    contenders: [
      {
        id: 'D-1:opt-1',
        label: 'A',
        github_repo_id: REPO_ID,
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
  };
}

const longPurpose =
  'Billing invoices close every month. ' + `${longDefinition(11, 8)} ${longDefinition(23, 8)}`;
const longEndState =
  'Operators run billing safely every day. ' + `${longDefinition(31, 8)} ${longDefinition(41, 8)}`;

function largeTerms(): GlossaryTerm[] {
  const terms: GlossaryTerm[] = [];
  for (let index = 0; index < 8; index += 1) {
    terms.push(
      term(
        `billing-term-${index}`,
        `Billing Term ${index}`,
        'billing-context',
        longDefinition(index * 3 + 1),
      ),
    );
  }
  for (let index = 0; index < 6; index += 1) {
    terms.push(
      term(`ops-term-${index}`, `Ops Term ${index}`, 'ops-context', longDefinition(index * 5 + 2)),
    );
  }
  for (let index = 0; index < 3; index += 1) {
    terms.push(
      term(`shared-term-${index}`, `Shared Term ${index}`, null, longDefinition(index * 7 + 4)),
    );
  }
  return terms;
}

function largeIntent(overrides: Partial<IntentSnapshot> = {}): IntentSnapshot {
  return {
    version: 3,
    purpose: longPurpose,
    end_state: longEndState,
    outcomes: [billingOutcome],
    constraints: [billingConstraint],
    forbidden: [
      'Watering garden plants during a drought warning',
      'Cooking rice without rinsing the grains first',
      'Never deploy unreviewed billing migrations to production',
    ],
    unlocked: ['Trying a new local editor theme'],
    ...overrides,
  };
}

function largeCapsule(overrides: Partial<IntentSnapshot> = {}, extraTerms: GlossaryTerm[] = []) {
  return buildCapsule({
    request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
    intent: largeIntent(overrides),
    exceptions: [],
    branchScopes: [],
    decisions: [decision('Which billing migration order should ship first?')],
    boundedContexts: [billingContext, opsContext],
    glossaryTerms: [...largeTerms(), ...extraTerms],
  });
}

function tightCoreCapsule() {
  const bestDefinition = `Billing invoice ${fillerWords(50, 60)}.`;
  const bestAliases = Array.from({ length: 10 }, (_, index) => `old billing alias 0 ${index} word`);
  const terms: GlossaryTerm[] = [
    term('billing-term-0', 'Billing Invoice', 'billing-context', bestDefinition, bestAliases),
  ];
  for (let index = 1; index < 8; index += 1) {
    terms.push(
      term(
        `billing-term-${index}`,
        `Billing Term ${index}`,
        'billing-context',
        longDefinition(index * 3 + 1),
        Array.from(
          { length: 10 },
          (_, aliasIndex) => `old billing alias ${index} ${aliasIndex} word`,
        ),
      ),
    );
  }
  const capsule = buildCapsule({
    request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
    intent: largeIntent({
      constraints: [
        {
          ...billingConstraint,
          invariant: `Billing migrations ${fillerWords(7, 100)} require owner review.`,
        },
      ],
      outcomes: [
        {
          ...billingOutcome,
          observable: `Operators can issue billing invoices ${fillerWords(8, 100)}.`,
          proof: `Ledger evidence plans ${fillerWords(9, 100)} show the run.`,
        },
      ],
      forbidden: ['Never deploy unreviewed billing migrations to production'],
      unlocked: ['Trying a new local editor theme'],
    }),
    exceptions: [],
    branchScopes: [],
    decisions: [decision(fillerWords(21, 20))],
    boundedContexts: [billingContext],
    glossaryTerms: terms,
  });
  return { capsule, bestDefinition, bestAliases };
}

type RichTerm = {
  term_key: string;
  canonical_term: string;
  definition: string;
  bounded_context_key: string | null;
  forbidden_aliases: string[];
};

function richTerms(capsule: ReturnType<typeof buildCapsule>): RichTerm[] {
  return capsule.ubiquitous_language as unknown as RichTerm[];
}

describe('capsule budget trimming', () => {
  it('does not compact a small capsule', () => {
    const capsule = buildCapsule({
      request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
      intent: {
        version: 1,
        purpose: 'Billing works.',
        end_state: 'Billing is done.',
        outcomes: [billingOutcome],
        constraints: [billingConstraint],
        forbidden: ['Never skip billing review'],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [],
      boundedContexts: [billingContext],
      glossaryTerms: [term('billing-invoice', 'Billing Invoice', 'billing-context', 'An invoice.')],
    });
    expect(capsule.truncated).toBe(false);
    expect(capsule.budget_trimmed).toEqual([]);
    expect(capsule.purpose).toBe('Billing works.');
    expect(capsule.constraints[0]?.watch_paths).toHaveLength(2);
    expect(capsule.ubiquitous_language[0]).toMatchObject({
      definition: 'An invoice.',
      examples: ['example for billing-invoice'],
    });
    expect(capsule.glossary_aliases).toBeUndefined();
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
  });

  it('reports additive totals and distinguishes trimmed-empty from genuinely empty lists', () => {
    const capsule = largeCapsule({
      forbidden: [
        'Watering garden plants during a drought warning',
        'Cooking rice without rinsing the grains first',
        'Knitting scarves for winter garden parties',
      ],
      unlocked: ['Trying a new local editor theme', 'Painting the garden fence green'],
    });
    expect(capsule.budget_trimmed.length).toBeGreaterThan(0);
    expect(capsule.forbidden).toEqual([]);
    expect(capsule.total_forbidden).toBe(3);
    expect(capsule.unlocked).toEqual([]);
    expect(capsule.total_unlocked).toBe(2);
    expect(capsule.budget_trimmed).toContain('forbidden');
    expect(capsule.budget_trimmed).toContain('unlocked');
    expect(capsule.total_bounded_contexts).toBe(1);
    expect(capsule.total_glossary_terms).toBe(11);
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
    expect(
      Math.abs(capsule.approx_tokens - Math.ceil(JSON.stringify(capsule).length / 4)),
    ).toBeLessThanOrEqual(1);

    const empty = buildCapsule({
      request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
      intent: {
        version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: [],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [],
    });
    expect(empty.forbidden).toEqual([]);
    expect(empty.total_forbidden).toBe(0);
    expect(empty.unlocked).toEqual([]);
    expect(empty.total_unlocked).toBe(0);
    expect(empty.budget_trimmed).toEqual([]);
  });

  it('reports constraint coverage for none, some and all paths, and omits it without paths', () => {
    const base = {
      exceptions: [] as never[],
      branchScopes: [] as never[],
      boundedContexts: [billingContext],
      glossaryTerms: [] as GlossaryTerm[],
    };
    const intent: IntentSnapshot = {
      version: 1,
      purpose: 'p',
      end_state: 'e',
      outcomes: [],
      constraints: [billingConstraint],
      forbidden: [],
      unlocked: [],
    };

    const none = buildCapsule({
      request: { github_repo_id: REPO_ID, paths: ['packages/other/a.ts', 'packages/other/b.ts'] },
      intent,
      ...base,
    });
    expect(none.constraints).toEqual([]);
    expect(none.constraint_coverage).toEqual({ requested_paths: 2, matched_paths: 0 });

    const some = buildCapsule({
      request: {
        github_repo_id: REPO_ID,
        paths: ['packages/billing/a.ts', 'packages/other/b.ts', 'packages/billing/deep/c.ts'],
      },
      intent,
      ...base,
    });
    expect(some.constraint_coverage).toEqual({ requested_paths: 3, matched_paths: 2 });

    const all = buildCapsule({
      request: {
        github_repo_id: REPO_ID,
        paths: ['packages/billing/a.ts', 'packages/billing/b.ts'],
      },
      intent,
      ...base,
    });
    expect(all.constraint_coverage).toEqual({ requested_paths: 2, matched_paths: 2 });

    const withoutPaths = buildCapsule({ request: { github_repo_id: REPO_ID }, intent, ...base });
    expect(withoutPaths.constraint_coverage).toBeUndefined();
    expect(Object.hasOwn(withoutPaths, 'constraint_coverage')).toBe(false);
  });

  it('returns a relevant prohibition last in authoring order first, without duplicates', () => {
    const relevant = 'Never deploy unreviewed billing migrations to production';
    const capsule = largeCapsule({
      forbidden: [
        'Watering garden plants during a drought warning',
        'Cooking rice without rinsing the grains first',
        'Knitting scarves for winter garden parties',
        'Painting the garden fence at dawn',
        relevant,
      ],
    });
    expect(capsule.forbidden[0]).toBe(relevant);
    expect(new Set(capsule.forbidden).size).toBe(capsule.forbidden.length);
    expect(capsule.total_forbidden).toBe(5);
  });

  it('does not let a long irrelevant definition outrank a short relevant term', () => {
    const relevantTerm = term(
      'billing-invoice',
      'Billing Invoice',
      'billing-context',
      'Billing invoice period.',
      ['old invoice'],
    );
    const irrelevantTerm = term(
      'garden-party',
      'Garden Party',
      'billing-context',
      `${fillerWords(77, 400)}.`,
      ['old party'],
    );
    const capsule = largeCapsule({}, [relevantTerm, irrelevantTerm]);
    const terms = richTerms(capsule);
    const relevantIndex = terms.findIndex((entry) => entry.term_key === 'billing-invoice');
    const irrelevantIndex = terms.findIndex((entry) => entry.term_key === 'garden-party');
    expect(relevantIndex).toBeGreaterThanOrEqual(0);
    expect(terms[relevantIndex]?.definition).toBe('Billing invoice period.');
    if (irrelevantIndex >= 0) {
      expect(irrelevantIndex).toBeGreaterThan(relevantIndex);
    } else {
      expect(capsule.glossary_aliases?.['Garden Party']).toEqual(['old party']);
    }
  });

  it('keeps aliases complete across both glossary fields with whole definitions only', () => {
    const capsule = largeCapsule();
    const terms = richTerms(capsule);
    const sourceByKey = new Map(largeTerms().map((entry) => [entry.term_key, entry]));
    for (const entry of terms) {
      const source = sourceByKey.get(entry.term_key);
      expect(source, entry.term_key).toBeDefined();
      expect(entry.definition).toBe(source?.definition);
      expect(entry.forbidden_aliases).toEqual(source?.forbidden_aliases);
      expect(entry).not.toHaveProperty('examples');
    }
    const matchedContexts = new Set(
      capsule.bounded_contexts.map((context) => String(context.context_key)),
    );
    expect(matchedContexts).toEqual(new Set(['billing-context']));
    for (const source of largeTerms()) {
      if (source.bounded_context_key === null || !matchedContexts.has(source.bounded_context_key)) {
        continue;
      }
      const inRich = terms.some((entry) => entry.term_key === source.term_key);
      const aliases = capsule.glossary_aliases?.[source.canonical_term];
      expect(inRich || aliases !== undefined, source.term_key).toBe(true);
      if (!inRich) {
        expect(aliases).toEqual(source.forbidden_aliases);
      }
    }
    // Purpose and end state were refilled to their first full sentence.
    expect(capsule.purpose.endsWith('.')).toBe(true);
    expect(capsule.purpose).not.toContain('...');
  });

  it('shortens at a word boundary and handles a single long word', () => {
    const wordyPurpose = `${'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima '.repeat(12)}`;
    const wordy = largeCapsule({ purpose: wordyPurpose });
    expect(wordy.purpose.length).toBeLessThanOrEqual(300);
    expect(wordy.purpose.endsWith('…')).toBe(true);
    const kept = wordy.purpose.slice(0, -1);
    expect(wordyPurpose.startsWith(kept)).toBe(true);
    expect(wordyPurpose[kept.length]).toBe(' ');

    const singleWord = largeCapsule({ purpose: 'a'.repeat(900) });
    expect(singleWord.purpose.length).toBeGreaterThan(0);
    expect(singleWord.purpose.length).toBeLessThanOrEqual(300);
    expect(singleWord.purpose.endsWith('…')).toBe(true);
    expect(singleWord.purpose.startsWith('a')).toBe(true);
  });

  it('builds glossary_aliases safely for a __proto__ term and merges duplicate canonical terms', () => {
    const protoTerm = term(
      'proto-thing',
      '__proto__',
      'billing-context',
      `${fillerWords(99, 500)}.`,
      ['bad proto', 'polluted'],
    );
    const duplicateA = term(
      'duplicate-a',
      'Duplicate Thing',
      'billing-context',
      `${fillerWords(55, 500)}.`,
      ['alias one', 'shared alias'],
    );
    const duplicateB = term(
      'duplicate-b',
      'Duplicate Thing',
      'billing-context',
      `${fillerWords(66, 500)}.`,
      ['alias two', 'shared alias'],
    );
    const capsule = largeCapsule({}, [protoTerm, duplicateA, duplicateB]);
    const aliases = capsule.glossary_aliases ?? {};
    expect(Object.hasOwn(aliases, '__proto__')).toBe(true);
    // biome-ignore lint/suspicious/noProto: intentionally reading the own __proto__ entry built for this term
    expect(aliases['__proto__']).toEqual(['bad proto', 'polluted']);
    expect(JSON.stringify(capsule)).toContain('"__proto__"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const rich = richTerms(capsule);
    const duplicateRich = rich.filter((entry) => entry.canonical_term === 'Duplicate Thing');
    if (duplicateRich.length === 0) {
      expect(aliases['Duplicate Thing']).toEqual(['alias one', 'shared alias', 'alias two']);
    } else {
      // A promoted duplicate keeps its own aliases in ubiquitous_language;
      // any remaining duplicate stays merged in glossary_aliases.
      const merged = aliases['Duplicate Thing'];
      if (merged !== undefined) {
        for (const alias of merged) {
          expect([...duplicateA.forbidden_aliases, ...duplicateB.forbidden_aliases]).toContain(
            alias,
          );
        }
      }
    }
  });

  it('never lists false trim entries when there are no constraints or decisions', () => {
    const capsule = buildCapsule({
      request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
      intent: largeIntent({ constraints: [], outcomes: [billingOutcome] }),
      exceptions: [],
      branchScopes: [],
      decisions: [],
      boundedContexts: [billingContext, opsContext],
      glossaryTerms: largeTerms(),
    });
    expect(capsule.budget_trimmed.length).toBeGreaterThan(0);
    expect(capsule.budget_trimmed).not.toContain('constraints.watch_paths');
    expect(capsule.budget_trimmed).not.toContain('constraints.metadata');
    expect(capsule.budget_trimmed).not.toContain('decisions.compact_fields');
    expect(capsule.budget_trimmed).not.toContain('decisions.question');
    expect(capsule.budget_trimmed).not.toContain('ubiquitous_language.forbidden_aliases');
  });

  it('keeps oversized rule text intact and returns over budget instead of cutting rules', () => {
    const invariant = `Billing migrations ${fillerWords(7, 500)} require owner review.`;
    const observable = `Operators can issue billing invoices ${fillerWords(8, 260)}.`;
    const proof = `Ledger evidence plans ${fillerWords(9, 260)} show the run.`;
    const capsule = buildCapsule({
      request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
      intent: largeIntent({
        constraints: [{ ...billingConstraint, invariant }],
        outcomes: [{ ...billingOutcome, observable, proof }],
      }),
      exceptions: [],
      branchScopes: [],
      decisions: [decision(fillerWords(21, 220))],
      boundedContexts: [billingContext],
      glossaryTerms: largeTerms().slice(0, 8),
    });
    expect(capsule.constraints[0]?.invariant).toBe(invariant);
    expect(capsule.outcomes[0]?.observable).toBe(observable);
    expect(capsule.outcomes[0]?.proof).toBe(proof);
    expect(capsule.approx_tokens).toBeGreaterThan(1500);
    expect(capsule.budget_trimmed).toContain('ubiquitous_language.forbidden_aliases');
    expect(capsule.budget_trimmed).toContain('decisions.question');
    const question = String(capsule.decisions[0]?.question ?? '');
    expect(question.length).toBeLessThanOrEqual(160);
  });

  it('finishes within 1,500 when the stripped core sits between 1,370 and 1,450 tokens', () => {
    // Tuned so the stripped core measures about 1,428 tokens: over the 1,370
    // refill limit but under 1,450, so the finished capsule only fits when
    // the fallback also targets 1,370 and drops alias entries to reach it.
    const { capsule } = tightCoreCapsule();
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
    expect(capsule.budget_trimmed).toContain('ubiquitous_language.forbidden_aliases');
  });

  it('returns a complete definition for the best matched term from a tight core', () => {
    const { capsule, bestDefinition, bestAliases } = tightCoreCapsule();
    const terms = richTerms(capsule);
    expect(terms.length).toBeGreaterThanOrEqual(1);
    const best = terms.find((entry) => entry.term_key === 'billing-term-0');
    expect(best?.definition).toBe(bestDefinition);
    expect(best?.forbidden_aliases).toEqual(bestAliases);
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
  });

  it('is deterministic for identical input and does not mutate its inputs', () => {
    const intent = largeIntent();
    const contexts = [billingContext, opsContext];
    const terms = largeTerms();
    const decisions = [decision('Which billing migration order should ship first?')];
    const snapshot = JSON.stringify({ intent, contexts, terms, decisions });
    const args = {
      request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
      intent,
      exceptions: [],
      branchScopes: [],
      decisions,
      boundedContexts: contexts,
      glossaryTerms: terms,
    };
    const first = buildCapsule(args);
    const second = buildCapsule(args);
    expect(second.etag).toBe(first.etag);
    expect(second).toEqual(first);
    expect(JSON.stringify({ intent, contexts, terms, decisions })).toBe(snapshot);
  });
});
