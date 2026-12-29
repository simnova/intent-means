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
  holder_id?: string;
  external_ref?: string;
  mine: boolean;
  shared?: string[];
  shared_omitted?: number;
  stale?: boolean;
};

function work(capsule: ReturnType<typeof buildCapsule>): WorkRow[] {
  return (capsule.active_work ?? []) as unknown as WorkRow[];
}

function visibleBranches(capsule: ReturnType<typeof buildCapsule>): Set<string> {
  return new Set([
    ...work(capsule).map((row) => row.branch),
    ...capsule.branch_scopes.map((row) => row.branch),
  ]);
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

  it('does not count the viewer own context-only scope', () => {
    const capsule = capsuleFor([
      scope({
        branch: 'wt/my-context-only',
        holder_id: 'me',
        paths: ['packages/billing/payments/'],
      }),
    ]);
    expect(work(capsule)).toEqual([]);
    expect(capsule.active_work_context_only_count).toBeUndefined();
  });

  it('counts only the peer when an own and a peer context-only scope exist', () => {
    const capsule = capsuleFor([
      scope({
        branch: 'wt/my-context-only',
        holder_id: 'me',
        paths: ['packages/billing/payments/'],
      }),
      scope({ branch: 'wt/peer-context-only', paths: ['packages/billing/payments/'] }),
    ]);
    expect(work(capsule)).toEqual([]);
    expect(capsule.active_work_context_only_count).toBe(1);
  });

  it('counts every context-only scope when there is no viewer', () => {
    const capsule = capsuleFor(
      [
        scope({
          branch: 'wt/my-context-only',
          holder_id: 'me',
          paths: ['packages/billing/payments/'],
        }),
        scope({ branch: 'wt/peer-context-only', paths: ['packages/billing/payments/'] }),
      ],
      {
        github_repo_id: REPO_ID,
        paths: ['packages/billing/invoice.ts'],
        now: NOW,
      },
    );
    expect(work(capsule)).toEqual([]);
    expect(capsule.active_work_context_only_count).toBe(2);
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

  it('reduces the viewer entry and caps shared paths at five', () => {
    const many = Array.from({ length: 8 }, (_, index) => `packages/billing/file-${index}.ts`);
    const capsule = capsuleFor(
      [
        scope({
          branch: 'wt/mine-big',
          holder_id: 'me',
          external_ref: 'PC-MINE',
          paths: many,
          advisory_paths: many,
        }),
        scope({ branch: 'wt/peer-big', holder_id: 'peer-big', paths: many }),
      ],
      {
        github_repo_id: REPO_ID,
        paths: many,
        viewer_principal_id: 'me',
        now: NOW,
      },
    );
    const rows = work(capsule);
    const mine = rows.find((row) => row.branch === 'wt/mine-big');
    expect(mine).toEqual({ branch: 'wt/mine-big', mine: true });
    const peer = rows.find((row) => row.branch === 'wt/peer-big');
    expect(peer?.shared).toHaveLength(5);
    expect(peer?.shared_omitted).toBeGreaterThanOrEqual(1);
  });

  it('new fields do not reduce definitions, aliases or decision questions', () => {
    const decision = {
      id: 'D-BILL',
      outcome_id: 'O-BILL',
      surface: 'owner_review',
      constraint_ids: ['C-BILL'],
      status: 'open' as const,
      question: 'Should billing migrations require owner review before merge?',
      budget: null,
      contenders: [],
      provisional_contender_id: null,
      verdict: null,
      triggers: [],
      supersedes_id: null,
      external_ref: null,
      version: 1,
    };
    const build = (scopes: CapsuleScopeSnapshot[]) =>
      buildCapsule({
        request: {
          github_repo_id: REPO_ID,
          paths: ['packages/billing/invoice.ts'],
          viewer_principal_id: 'me',
          now: NOW,
        },
        intent,
        exceptions: [],
        branchScopes: scopes,
        decisions: [decision],
        boundedContexts: [billingContext],
        glossaryTerms: terms,
      });
    const baseline = build([]);
    expect(baseline.ubiquitous_language.length).toBeGreaterThan(0);
    expect(baseline.decisions[0]?.question).toContain('owner review');

    const glossaryOf = (capsule: ReturnType<typeof build>) =>
      JSON.stringify({
        terms: capsule.ubiquitous_language,
        aliases: capsule.glossary_aliases ?? null,
        decisions: capsule.decisions,
      });

    // One peer claim, and a peer claiming 100 advisory paths.
    const withPeers = build([
      scope({ branch: 'wt/peer', holder_id: 'peer-1', external_ref: 'PC-2' }),
      scope({ branch: 'wt/mine', holder_id: 'me', external_ref: 'PC-1' }),
    ]);
    expect(glossaryOf(withPeers)).toBe(glossaryOf(baseline));

    const manyPaths = Array.from(
      { length: 100 },
      (_, index) => `packages/billing/file-${index}.ts`,
    );
    const noisyRequest = {
      github_repo_id: REPO_ID,
      paths: manyPaths,
      viewer_principal_id: 'me',
      now: NOW,
    };
    const manyBaseline = buildCapsule({
      request: noisyRequest,
      intent,
      exceptions: [],
      branchScopes: [],
      decisions: [decision],
      boundedContexts: [billingContext],
      glossaryTerms: terms,
    });
    const noisy = buildCapsule({
      request: noisyRequest,
      intent,
      exceptions: [],
      branchScopes: [
        scope({
          branch: 'wt/noisy',
          holder_id: 'peer-noisy',
          paths: ['packages/billing/other/'],
          advisory_paths: manyPaths,
        }),
      ],
      decisions: [decision],
      boundedContexts: [billingContext],
      glossaryTerms: terms,
    });
    expect(glossaryOf(noisy)).toBe(glossaryOf(manyBaseline));
    const noisyPeer = work(noisy).find((row) => row.branch === 'wt/noisy');
    expect(noisyPeer?.shared).toHaveLength(5);
    expect(noisyPeer?.shared_omitted).toBe(95);
  });

  it('an untruncated capsule stays untruncated when new fields are added', () => {
    const small = buildCapsule({
      request: {
        github_repo_id: REPO_ID,
        paths: ['packages/billing/invoice.ts'],
        viewer_principal_id: 'me',
        now: NOW,
      },
      intent: {
        version: 1,
        purpose: 'Billing works.',
        end_state: 'Billing is done.',
        outcomes: intent.outcomes,
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [scope({ branch: 'wt/small-peer', holder_id: 'peer-1' })],
      decisions: [],
      boundedContexts: [billingContext],
      glossaryTerms: [],
    });
    expect(small.truncated).toBe(false);
    expect(small.budget_trimmed).toEqual([]);
  });

  it('five peers on a multi-path request stay visible in one of the two lists', () => {
    const many = Array.from({ length: 8 }, (_, index) => `packages/billing/file-${index}.ts`);
    const scopes: CapsuleScopeSnapshot[] = Array.from({ length: 5 }, (_, index) =>
      scope({ branch: `wt/five-${index}`, holder_id: `peer-five-${index}`, paths: many }),
    );
    const capsule = capsuleFor(scopes, {
      github_repo_id: REPO_ID,
      paths: many,
      viewer_principal_id: 'me',
      now: NOW,
    });
    const visible = visibleBranches(capsule);
    for (const peer of scopes) {
      expect(visible.has(peer.branch)).toBe(true);
    }
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
  });

  it('a peer with long advisory paths does not hide honest peers', () => {
    for (const pad of [200, 5000]) {
      const longPaths = Array.from(
        { length: 5 },
        (_, index) => `packages/billing/${'x'.repeat(pad)}f${index}.ts`,
      );
      const capsule = capsuleFor(
        [
          scope({
            branch: 'wt/long',
            holder_id: 'peer-long',
            paths: ['packages/other/'],
            advisory_paths: longPaths,
          }),
          scope({
            branch: 'wt/honest-1',
            holder_id: 'peer-honest-1',
            paths: ['packages/billing/invoice.ts'],
          }),
          scope({
            branch: 'wt/honest-2',
            holder_id: 'peer-honest-2',
            paths: ['packages/billing/invoice.ts'],
          }),
        ],
        {
          github_repo_id: REPO_ID,
          paths: ['packages/billing/'],
          viewer_principal_id: 'me',
          now: NOW,
        },
      );
      const visible = visibleBranches(capsule);
      expect(visible.has('wt/honest-1')).toBe(true);
      expect(visible.has('wt/honest-2')).toBe(true);
      expect(visible.has('wt/long') || (capsule.active_work_omitted ?? 0) > 0).toBe(true);
      expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
    }
  });

  it('marks branch_scopes when rows are surrendered without the legacy budget block', () => {
    const longPath = `src/${'d'.repeat(200)}/a.ts`;
    // Coordination fields appear only in active_work (not in the legacy
    // five-field branch_scopes rows), pushing the capsule over budget so
    // rows are surrendered while the legacy budget block does not run.
    const scopes: CapsuleScopeSnapshot[] = Array.from({ length: 8 }, (_, index) =>
      scope({
        branch: `wt/tiny-${index}`,
        holder_id: `peer-tiny-${index}`,
        paths: [longPath],
        external_ref: `PC-${index}`,
        host: 'mac',
        base_sha: 'd6478bb0d65129802af1dc2a8374d44ead462a52',
        expires_at: '2026-12-27T00:00:00.000Z',
      }),
    );
    const capsule = buildCapsule({
      request: {
        github_repo_id: REPO_ID,
        paths: ['src/'],
        viewer_principal_id: 'me',
        now: NOW,
      },
      intent: {
        version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: [],
        constraints: [],
        forbidden: Array.from({ length: 26 }, (_, index) => `f${index}`),
        unlocked: [],
      },
      exceptions: [],
      branchScopes: scopes,
      decisions: [],
      boundedContexts: [],
      glossaryTerms: [],
    });
    expect(capsule.branch_scopes.length).toBeLessThan(scopes.length);
    expect(capsule.budget_trimmed).toContain('branch_scopes');
    const visible = visibleBranches(capsule);
    for (const peer of scopes) {
      expect(visible.has(peer.branch)).toBe(true);
    }
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
  });

  it('accounts for the branch_scopes trim marker inside the budget check', () => {
    // Regression: the marker used to be pushed into budget_trimmed only
    // after the size check had passed, when the legacy budget block did
    // not run (its recompute is a no-op). That pushed this capsule to
    // 1501 approx tokens. The marker is now added inside the surrender
    // step, before the size check, and restored if the step is undone.
    const scopes: CapsuleScopeSnapshot[] = Array.from({ length: 14 }, (_, index) =>
      scope({
        github_repo_id: 1,
        branch: `wt/p${index}`,
        holder_id: `peer-${index}`,
        paths: [`src/${'d'.repeat(60)}/a.ts`],
        external_ref: `PC-${index}`,
        host: 'mac',
        expires_at: '2026-12-27T00:00:00.000Z',
      }),
    );
    const capsule = buildCapsule({
      request: {
        github_repo_id: 1,
        paths: ['src/'],
        viewer_principal_id: 'me',
        now: NOW,
      },
      intent: {
        version: 1,
        purpose: 'p',
        end_state: 'e',
        outcomes: [],
        constraints: [],
        forbidden: Array.from({ length: 26 }, (_, index) =>
          index === 0 ? `f${index}${'x'.repeat(2313)}` : `f${index}`,
        ),
        unlocked: [],
      },
      exceptions: [],
      branchScopes: scopes,
      decisions: [],
      boundedContexts: [],
      glossaryTerms: [],
    });
    expect(capsule.approx_tokens).toBeLessThanOrEqual(1500);
    if (capsule.branch_scopes.length < scopes.length) {
      expect(capsule.budget_trimmed).toContain('branch_scopes');
    }
  });
});
