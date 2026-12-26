import type {
  BoundedContext,
  GlossaryTerm,
  HardConstraint,
  IntentSnapshot,
  Outcome,
} from '@intentmeans/kernel';
import { buildCapsule } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO_ID = 4242;
const OTHER_REPO_ID = 7777;

const billingContext: BoundedContext = {
  context_key: 'billing-context',
  name: 'Billing',
  purpose: 'Billing invoices and payments',
  watch_paths: ['packages/billing/**'],
  owned_concepts: ['Invoice'],
  upstream_contexts: [],
  downstream_contexts: [],
  status: 'active',
};

function outcome(id: string, prefix: string): Outcome {
  return {
    id,
    definition_sha256: `${id}-hash`,
    observable: `${id} is observable`,
    proof: `${id} proof`,
    watch_paths: [{ github_repo_id: REPO_ID, prefix }],
    surface: 'owner_review',
    status: 'active',
  };
}

function constraint(
  id: string,
  prefix: string,
  overrides: Partial<HardConstraint> = {},
): HardConstraint {
  return {
    id,
    definition_sha256: `${id}-hash`,
    invariant: `Invariant for ${id} must hold verbatim.`,
    watch_paths: [{ github_repo_id: REPO_ID, prefix }],
    surface: 'owner_review',
    blocks_merge: true,
    status: 'active',
    ...overrides,
  };
}

function intentWith(constraints: HardConstraint[]): IntentSnapshot {
  return {
    version: 1,
    purpose: 'Billing works.',
    end_state: 'Billing is done.',
    outcomes: [outcome('O-BILL', 'packages/billing/')],
    constraints,
    forbidden: ['Never skip billing review'],
    unlocked: [],
  };
}

function capsuleFor(
  intent: IntentSnapshot,
  request: Parameters<typeof buildCapsule>[0]['request'] = {
    github_repo_id: REPO_ID,
    paths: ['packages/billing/invoice.ts'],
  },
) {
  return buildCapsule({
    request,
    intent,
    exceptions: [],
    branchScopes: [],
    decisions: [],
    boundedContexts: [billingContext],
    glossaryTerms: [] as GlossaryTerm[],
  });
}

type RelatedRow = {
  id: string;
  invariant: string;
  relation: string;
  path_matched: boolean;
};

function related(capsule: ReturnType<typeof buildCapsule>): RelatedRow[] {
  return (capsule.related_constraints ?? []) as unknown as RelatedRow[];
}

describe('related constraints', () => {
  it('labels a same-context constraint with verbatim text and changes nothing else', () => {
    const nearby = constraint('C-PAYMENTS', 'packages/billing/payments/');
    const capsule = capsuleFor(intentWith([nearby]));

    expect(capsule.constraints).toEqual([]);
    expect(capsule.total_constraints).toBe(0);
    expect(capsule.constraint_coverage).toEqual({ requested_paths: 1, matched_paths: 0 });

    const rows = related(capsule);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'C-PAYMENTS',
      invariant: 'Invariant for C-PAYMENTS must hold verbatim.',
      relation: 'same_bounded_context',
      path_matched: false,
    });
    expect(rows[0]).not.toHaveProperty('via');
    expect(capsule.related_constraint_ids).toBeUndefined();
  });

  it('omits related rules when a constraint matched', () => {
    const direct = constraint('C-DIRECT', 'packages/billing/');
    const nearby = constraint('C-PAYMENTS', 'packages/billing/payments/');
    const capsule = capsuleFor(intentWith([direct, nearby]));
    expect(capsule.constraints.map((row) => row.id)).toEqual(['C-DIRECT']);
    expect(capsule.related_constraints).toBeUndefined();
    expect(capsule.related_constraint_ids).toBeUndefined();
  });

  it('ignores a same-path constraint linked only to another repo', () => {
    const otherRepo = constraint('C-OTHER-REPO', 'packages/billing/payments/', {
      watch_paths: [{ github_repo_id: OTHER_REPO_ID, prefix: 'packages/billing/payments/' }],
    });
    const capsule = capsuleFor(intentWith([otherRepo]));
    expect(capsule.constraints).toEqual([]);
    expect(related(capsule)).toEqual([]);
  });

  it('ignores retired constraints', () => {
    const retired = constraint('C-RETIRED', 'packages/billing/payments/', { status: 'retired' });
    const capsule = capsuleFor(intentWith([retired]));
    expect(related(capsule)).toEqual([]);
  });

  it('shows at most five and considers only the top five', () => {
    const constraints = Array.from({ length: 7 }, (_, index) =>
      constraint(`C-REL-${index}`, `packages/billing/area-${index}/`),
    );
    const capsule = capsuleFor(intentWith(constraints));
    expect(related(capsule)).toHaveLength(5);
    expect(related(capsule).map((row) => row.id)).toEqual([
      'C-REL-0',
      'C-REL-1',
      'C-REL-2',
      'C-REL-3',
      'C-REL-4',
    ]);
    expect(capsule.related_constraint_ids).toBeUndefined();
    expect(capsule.total_constraints).toBe(0);
    expect(capsule.constraint_coverage).toEqual({ requested_paths: 1, matched_paths: 0 });
  });

  it('session mode returns the top five verbatim outside the task budget', () => {
    const constraints = Array.from({ length: 7 }, (_, index) =>
      constraint(`C-REL-${index}`, `packages/billing/area-${index}/`),
    );
    const capsule = capsuleFor(intentWith(constraints), {
      github_repo_id: REPO_ID,
      paths: ['packages/billing/invoice.ts'],
      include_session: true,
    });
    const rows = related(capsule);
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.invariant).toBe(`Invariant for ${row.id} must hold verbatim.`);
      expect(row).not.toHaveProperty('via');
    }
    expect(capsule.related_constraints_tokens).toBeGreaterThan(0);
    expect(capsule.related_constraint_ids).toBeUndefined();
    expect(capsule.session_ref).toBeUndefined();
  });

  it('gives no related constraints without paths', () => {
    const nearby = constraint('C-PAYMENTS', 'packages/billing/payments/');
    const capsule = capsuleFor(intentWith([nearby]), { github_repo_id: REPO_ID });
    expect(related(capsule)).toEqual([]);
    expect(capsule.related_constraints).toBeUndefined();
  });

  it('does not pull decisions in through related constraints', () => {
    const nearby = constraint('C-PAYMENTS', 'packages/billing/payments/');
    const capsule = buildCapsule({
      request: { github_repo_id: REPO_ID, paths: ['packages/billing/invoice.ts'] },
      intent: intentWith([nearby]),
      exceptions: [],
      branchScopes: [],
      decisions: [
        {
          id: 'D-REL',
          outcome_id: 'O-OTHER',
          surface: 'owner_review',
          constraint_ids: ['C-PAYMENTS'],
          status: 'open',
          question: 'Decide payments?',
          budget: null,
          contenders: [],
          provisional_contender_id: null,
          verdict: null,
          triggers: [],
          supersedes_id: null,
          external_ref: null,
          version: 1,
        },
      ],
      boundedContexts: [billingContext],
      glossaryTerms: [],
    });
    expect(capsule.decisions).toEqual([]);
    expect(related(capsule).map((row) => row.id)).toEqual(['C-PAYMENTS']);
  });
});
