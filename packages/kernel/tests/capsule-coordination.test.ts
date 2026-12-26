import type { BoundedContext, GlossaryTerm, IntentSnapshot } from '@intentmeans/kernel';

type CapsuleScopeSnapshot = {
  github_repo_id: number;
  branch: string;
  holder_id: string;
  outcome_id: string;
  paths: string[];
  advisory_paths?: string[];
  external_ref?: string | null;
  claimed_at?: string | null;
  expires_at?: string | null;
  base_sha?: string | null;
  host?: string | null;
};

import { buildCapsule } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO_ID = 4242;
const NOW = '2026-12-26T01:00:00.000Z';

const billingContext: BoundedContext = {
  context_key: 'billing-context',
  name: 'Billing',
  purpose: 'Billing invoices',
  watch_paths: ['packages/billing/**'],
  owned_concepts: ['Invoice'],
  upstream_contexts: [],
  downstream_contexts: [],
  status: 'active',
};

function filler(count: number): string {
  return Array.from({ length: count }, (_, index) => `word${index % 9}`).join(' ');
}

const intent: IntentSnapshot = {
  version: 1,
  purpose: `Billing closes monthly. ${filler(60)}`,
  end_state: `Operators run billing safely. ${filler(60)}.`,
  outcomes: [
    {
      id: 'O-BILL',
      definition_sha256: 'outcome-hash',
      observable: 'Billing invoices are issued monthly',
      proof: 'Invoice ledger shows the monthly run',
      watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
      surface: 'owner_review',
      status: 'active',
    },
  ],
  constraints: [
    {
      id: 'C-BILL',
      definition_sha256: 'constraint-hash',
      invariant: `Billing migrations ${filler(80)} require owner review.`,
      watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
      surface: 'owner_review',
      blocks_merge: true,
      status: 'active',
    },
  ],
  forbidden: ['Never skip billing review'],
  unlocked: [],
};

const terms: GlossaryTerm[] = Array.from({ length: 8 }, (_, index) => ({
  term_key: `billing-term-${index}`,
  canonical_term: `Billing Term ${index}`,
  definition: `${filler(80)} billing term ${index}.`,
  bounded_context_key: 'billing-context',
  forbidden_aliases: Array.from({ length: 6 }, (_, alias) => `old term ${index} alias ${alias}`),
  examples: [],
  status: 'active',
}));

function scope(overrides: Partial<CapsuleScopeSnapshot>): CapsuleScopeSnapshot {
  return {
    github_repo_id: REPO_ID,
    branch: 'wt/peer',
    holder_id: 'peer-1',
    outcome_id: 'O-BILL',
    paths: ['packages/billing/invoice.ts'],
    ...overrides,
  };
}

function capsuleFor(
  branchScopes: CapsuleScopeSnapshot[],
  request: Parameters<typeof buildCapsule>[0]['request'] = {
    github_repo_id: REPO_ID,
    paths: ['packages/billing/invoice.ts'],
    viewer_principal_id: 'me',
    now: NOW,
  },
) {
  return buildCapsule({
    request,
    intent,
    exceptions: [],
    branchScopes,
    decisions: [],
    boundedContexts: [billingContext],
    glossaryTerms: terms,
  });
}

type WorkRow = {
  branch: string;
  holder_id: string;
  external_ref?: string;
  mine: boolean;
  shared: string[];
  stale?: boolean;
};

function work(capsule: ReturnType<typeof buildCapsule>): WorkRow[] {
  return (capsule.active_work ?? []) as unknown as WorkRow[];
}

describe('active_work coordination', () => {
  it('shows overlapping peers with exact shared paths and mine flags', () => {
    const capsule = capsuleFor([
      scope({ branch: 'wt/mine', holder_id: 'me', external_ref: 'PC-1' }),
      scope({ branch: 'wt/peer', holder_id: 'peer-1', external_ref: 'PC-2' }),
      scope({ branch: 'wt/far', holder_id: 'peer-2', paths: ['packages/other/'] }),
    ]);
    const rows = work(capsule);
    expect(rows.map((row) => row.branch).sort()).toEqual(['wt/mine', 'wt/peer']);
    expect(rows.find((row) => row.branch === 'wt/mine')?.mine).toBe(true);
    const peer = rows.find((row) => row.branch === 'wt/peer');
    expect(peer?.mine).toBe(false);
    expect(peer?.external_ref).toBe('PC-2');
    expect(peer?.shared).toContain('packages/billing/invoice.ts');
  });

  it('matches through advisory paths only', () => {
    const capsule = capsuleFor([
      scope({
        branch: 'wt/advisory',
        holder_id: 'peer-9',
        paths: ['packages/billing/other/'],
        advisory_paths: ['packages/billing/invoice.ts'],
      }),
    ]);
    const rows = work(capsule);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.shared).toContain('packages/billing/invoice.ts');
  });

  it('marks expired claims stale instead of hiding them', () => {
    const capsule = capsuleFor([
      scope({ branch: 'wt/stale', expires_at: '2026-12-26T00:00:00.000Z' }),
      scope({ branch: 'wt/fresh', holder_id: 'peer-2', expires_at: '2026-12-27T00:00:00.000Z' }),
    ]);
    const rows = work(capsule);
    expect(rows.find((row) => row.branch === 'wt/stale')?.stale).toBe(true);
    expect(rows.find((row) => row.branch === 'wt/fresh')?.stale).toBeUndefined();
  });

  it('counts context-only scopes without listing them', () => {
    const capsule = capsuleFor([
      scope({ branch: 'wt/context-only', paths: ['packages/billing/payments/'] }),
    ]);
    expect(work(capsule)).toEqual([]);
    expect(capsule.active_work_context_only_count).toBe(1);
  });

  it('keeps the most specific overlaps and counts omitted ones under a tight budget', () => {
    const deep = 'packages/billing/deep/nested/folder/file.ts';
    const scopes: CapsuleScopeSnapshot[] = [
      scope({ branch: 'wt/deep', holder_id: 'peer-deep', paths: [deep] }),
      ...Array.from({ length: 6 }, (_, index) =>
        scope({
          branch: `wt/peer-${index}`,
          holder_id: `peer-${index}`,
          paths: ['packages/billing/'],
        }),
      ),
    ];
    const capsule = capsuleFor(scopes, {
      github_repo_id: REPO_ID,
      paths: [deep],
      viewer_principal_id: 'me',
      now: NOW,
    });
    const rows = work(capsule);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]?.shared).toContain(deep);
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
    if (rows.length < scopes.length) {
      expect(capsule.active_work_omitted).toBe(scopes.length - rows.length);
    }
  });

  it('has a stable etag for identical input and changes with a new claim', () => {
    const scopes = [scope({ branch: 'wt/peer' })];
    const first = capsuleFor(scopes);
    const second = capsuleFor(scopes);
    expect(second.etag).toBe(first.etag);
    const withPeer = capsuleFor([...scopes, scope({ branch: 'wt/another', holder_id: 'peer-2' })]);
    expect(withPeer.etag).not.toBe(first.etag);
  });
});
