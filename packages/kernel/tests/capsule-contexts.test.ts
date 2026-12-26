import type { BoundedContext, GlossaryTerm, IntentSnapshot } from '@intentmeans/kernel';
import { buildCapsule, IntentMeansError } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO_ID = 4242;

const billingContext: BoundedContext = {
  context_key: 'billing-context',
  name: 'Billing',
  purpose: 'Billing invoices',
  watch_paths: ['packages/billing/**'],
  owned_concepts: ['Invoice'],
  upstream_contexts: ['ops-context'],
  downstream_contexts: ['reporting-context'],
  status: 'active',
};

const opsContext: BoundedContext = {
  context_key: 'ops-context',
  name: 'Ops',
  purpose: 'Operations tooling',
  watch_paths: ['packages/ops/**'],
  owned_concepts: ['Runbook'],
  upstream_contexts: [],
  downstream_contexts: ['billing-context'],
  status: 'active',
};

const reportingContext: BoundedContext = {
  context_key: 'reporting-context',
  name: 'Reporting',
  purpose: 'Reporting',
  watch_paths: ['packages/reporting/**'],
  owned_concepts: ['Report'],
  upstream_contexts: ['billing-context'],
  downstream_contexts: [],
  status: 'active',
};

const intent: IntentSnapshot = {
  version: 1,
  purpose: 'Billing works.',
  end_state: 'Billing is done.',
  outcomes: [
    {
      id: 'O-BILL',
      definition_sha256: 'outcome-hash',
      observable: 'Billing invoices are issued',
      proof: 'Ledger shows the run',
      watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
      surface: 'owner_review',
      status: 'active',
    },
  ],
  constraints: [],
  forbidden: ['Never skip billing review'],
  unlocked: [],
};

function term(key: string, contextKey: string | null): GlossaryTerm {
  return {
    term_key: key,
    canonical_term: key,
    definition: `Definition of ${key}.`,
    bounded_context_key: contextKey,
    forbidden_aliases: [`old ${key}`],
    examples: [],
    status: 'active',
  };
}

function capsuleFor(request: Parameters<typeof buildCapsule>[0]['request']) {
  return buildCapsule({
    request,
    intent,
    exceptions: [],
    branchScopes: [],
    decisions: [],
    boundedContexts: [billingContext, opsContext, reportingContext],
    glossaryTerms: [term('billing-invoice', 'billing-context'), term('ops-runbook', 'ops-context')],
  });
}

describe('related and requested contexts', () => {
  it('reports declared neighbours with directions', () => {
    const capsule = capsuleFor({
      github_repo_id: REPO_ID,
      paths: ['packages/billing/invoice.ts'],
    });
    expect(capsule.related_contexts).toEqual(
      expect.arrayContaining([
        { context_key: 'ops-context', direction: 'upstream' },
        { context_key: 'reporting-context', direction: 'downstream' },
      ]),
    );
    expect(capsule.bounded_contexts.map((row) => row.context_key)).toEqual(['billing-context']);
  });

  it('adds a requested context with its terms, labelled requested', () => {
    const capsule = capsuleFor({
      github_repo_id: REPO_ID,
      paths: ['packages/billing/invoice.ts'],
      context_keys: ['ops-context'],
    });
    const contexts = capsule.bounded_contexts as Array<Record<string, unknown>>;
    expect(contexts.map((row) => row.context_key)).toContain('ops-context');
    expect(contexts.find((row) => row.context_key === 'ops-context')?.relation).toBe('requested');
    expect(capsule.ubiquitous_language.some((row) => row.term_key === 'ops-runbook')).toBe(true);
    expect(capsule.total_bounded_contexts).toBe(2);
    expect(capsule.related_contexts).toEqual(
      expect.not.arrayContaining([{ context_key: 'ops-context', direction: 'upstream' }]),
    );
  });

  it('does not duplicate a requested context that already matched', () => {
    const capsule = capsuleFor({
      github_repo_id: REPO_ID,
      paths: ['packages/billing/invoice.ts'],
      context_keys: ['billing-context'],
    });
    const contexts = capsule.bounded_contexts as Array<Record<string, unknown>>;
    expect(contexts.filter((row) => row.context_key === 'billing-context')).toHaveLength(1);
    expect(contexts[0]?.relation).toBeUndefined();
  });

  it('rejects unknown context keys', () => {
    expect(() =>
      capsuleFor({
        github_repo_id: REPO_ID,
        paths: ['packages/billing/invoice.ts'],
        context_keys: ['no-such-context'],
      }),
    ).toThrow(IntentMeansError);
  });
});
