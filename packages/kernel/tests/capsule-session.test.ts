import type {
  BoundedContext,
  GlossaryTerm,
  IntentSnapshot,
  OperatingMeansEntry,
} from '@intentmeans/kernel';
import { buildCapsule } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO_ID = 4242;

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

function longIntent(): IntentSnapshot {
  return {
    version: 4,
    purpose: `Billing closes monthly. ${filler(120)}`,
    end_state: `Operators run billing safely. ${filler(140)}.`,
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
        invariant: 'Billing migrations require owner review before merge',
        watch_paths: [{ github_repo_id: REPO_ID, prefix: 'packages/billing/' }],
        surface: 'owner_review',
        blocks_merge: true,
        status: 'active',
      },
    ],
    forbidden: Array.from({ length: 27 }, (_, index) => `Forbidden item number ${index} applies`),
    unlocked: ['Trying a new local editor theme'],
  };
}

const means: OperatingMeansEntry[] = [
  {
    means_key: 'own-checkout',
    message: 'Work only in your own checkout.',
    source_ref: 'agents/rules/GUARD_WORKTREE_PER_LANE.md',
    activities: ['setup', 'edit'],
    standing: 'provisional',
  },
  {
    means_key: 'own-checkout',
    message: 'Work only in your own checkout. Never the shared one.',
    source_ref: 'agents/rules/GUARD_WORKTREE_PER_LANE.md',
  },
  {
    means_key: 'retired-entry',
    message: 'Retired guidance.',
    source_ref: 'docs/old.md',
    status: 'retired',
  },
  {
    means_key: 'expired-entry',
    message: 'Expired guidance.',
    source_ref: 'docs/old.md',
    expires_at: '2026-01-01T00:00:00.000Z',
  },
];

function capsuleFor(
  request: Parameters<typeof buildCapsule>[0]['request'],
  glossaryTerms: GlossaryTerm[] = [],
) {
  return buildCapsule({
    request,
    intent: longIntent(),
    exceptions: [],
    branchScopes: [],
    decisions: [],
    boundedContexts: [billingContext],
    glossaryTerms,
    operatingMeans: means,
    now: '2026-12-26T00:00:00.000Z',
  });
}

type SessionShape = {
  etag: string;
  approx_tokens: number;
  purpose: string;
  end_state: string;
  forbidden: string[];
  unlocked: string[];
  operating_means: Array<Record<string, unknown>>;
};

describe('session block', () => {
  it('delivers shared fields complete and untrimmed with provisional means', () => {
    const capsule = capsuleFor({
      github_repo_id: REPO_ID,
      paths: ['packages/billing/invoice.ts'],
      include_session: true,
      now: '2026-12-26T00:00:00.000Z',
    });
    const intent = longIntent();
    const session = capsule.session as unknown as SessionShape;
    expect(session.purpose).toBe(intent.purpose);
    expect(session.end_state).toBe(intent.end_state);
    expect(session.forbidden).toEqual(intent.forbidden);
    expect(session.unlocked).toEqual(intent.unlocked);
    expect(session.approx_tokens).toBeGreaterThan(0);
    // Latest per key wins; retired and expired entries are not delivered.
    expect(session.operating_means).toEqual([
      {
        means_key: 'own-checkout',
        message: 'Work only in your own checkout. Never the shared one.',
        source_ref: 'agents/rules/GUARD_WORKTREE_PER_LANE.md',
        standing: 'provisional',
      },
    ]);
    // Task capsule defers the shared fields and keeps the legacy signal.
    expect(capsule.purpose).toBe('');
    expect(capsule.deferred?.map((row) => row.field)).toEqual([
      'purpose',
      'end_state',
      'forbidden',
      'unlocked',
    ]);
    expect(capsule.deferred?.every((row) => String(row.fetch).includes('session'))).toBe(true);
    expect(capsule.truncated_legacy).toBe(true);
    expect(capsule.budget_trimmed).not.toContain('purpose');
    expect(capsule.budget_trimmed).not.toContain('forbidden');
  });

  it('session_ref etag matches the session block and plain re-queries', () => {
    const withSession = capsuleFor({
      github_repo_id: REPO_ID,
      paths: ['packages/billing/invoice.ts'],
      include_session: true,
      now: '2026-12-26T00:00:00.000Z',
    });
    const session = withSession.session as unknown as SessionShape;
    expect(withSession.session_ref?.etag).toBe(session.etag);
    expect(withSession.session_ref?.approx_tokens).toBe(session.approx_tokens);

    const plain = capsuleFor({
      github_repo_id: REPO_ID,
      paths: ['packages/billing/invoice.ts'],
      now: '2026-12-26T00:00:00.000Z',
    });
    expect(plain.session).toBeUndefined();
    expect(plain.session_ref?.etag).toBe(session.etag);
    expect(plain.etag).not.toBe(withSession.etag);
    // Legacy clients keep the old truncated meaning.
    expect(plain.truncated_legacy).toBeUndefined();
    expect(plain.truncated).toBe(true);
    expect(plain.purpose.length).toBeGreaterThan(0);
  });

  it('reports truncated when task content is lost in session mode', () => {
    const terms: GlossaryTerm[] = Array.from({ length: 10 }, (_, index) => ({
      term_key: `billing-term-${index}`,
      canonical_term: `Billing Term ${index}`,
      definition: `${filler(90)} billing term ${index}.`,
      bounded_context_key: 'billing-context',
      forbidden_aliases: [`old term ${index}`],
      examples: [],
      status: 'active',
    }));
    const capsule = capsuleFor(
      {
        github_repo_id: REPO_ID,
        paths: ['packages/billing/invoice.ts'],
        include_session: true,
        now: '2026-12-26T00:00:00.000Z',
      },
      terms,
    );
    expect(capsule.truncated).toBe(true);
    expect(capsule.truncated_legacy).toBe(true);
    expect(capsule.approx_tokens).toBeGreaterThan(1500);
    const session = capsule.session as unknown as SessionShape;
    expect(session.forbidden).toHaveLength(27);
  });
});
