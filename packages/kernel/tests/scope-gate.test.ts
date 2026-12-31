import {
  type ChangedFile,
  constraintSatisfied,
  DEFAULT_PROFILE,
  type DecisionRecord,
  type DomainProfile,
  evaluateMergeGroupGate,
  evaluateScopeGate,
  filesFingerprintSha256,
  type HardConstraint,
  type Outcome,
  reviewSurfaceSatisfies,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

type GateInput = Parameters<typeof evaluateScopeGate>[0];
type GateException = GateInput['exceptions'][number];
type GateEvidence = GateInput['evidence'][number];
type MergeInput = Parameters<typeof evaluateMergeGroupGate>[0];

const REPO = 11;
const OWNER_GH = 1;
const WORKER_GH = 42;
const BOT_GH = 77;
const HEAD = 'a'.repeat(40);
const NOW = new Date('2026-12-21T00:00:00Z');

const outcome: Outcome = {
  id: 'O-1',
  definition_sha256: 'o-sha',
  observable: 'works',
  proof: 'seen',
  watch_paths: [{ github_repo_id: REPO, prefix: 'src/' }],
  status: 'active',
};
const constraint: HardConstraint = {
  id: 'C-1',
  definition_sha256: 'c-sha',
  invariant: 'holds',
  watch_paths: [{ github_repo_id: REPO, prefix: 'src/' }],
  surface: 'review',
  blocks_merge: true,
  status: 'active',
};
const passing: GateEvidence = {
  target_type: 'constraint',
  target_id: 'C-1',
  definition_sha256: 'c-sha',
  github_repo_id: REPO,
  head_sha: HEAD,
  watch_tree_sha: 'tree-1',
  tier: 'real_surface_verdict',
  kind: 'owner_review',
  result: 'pass',
  seq: 1,
};
const profile: DomainProfile = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'review', accepted_kinds: ['owner_review'], metrics_schema: [] }],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['src/**', 'docs/**'],
    amber_max_files: 2,
    amber_max_path_groups: 1,
    red_max_files: 4,
    protected_deletions: ['src/keep.ts'],
  },
  provenance_policy: { allowlisted_bots: [{ github_user_id: BOT_GH, outcome_id: 'O-1' }] },
};

function principal(
  id: string,
  role: GateInput['principals'][number]['role'],
  githubUserId: number,
  patch: Partial<GateInput['principals'][number]> = {},
): GateInput['principals'][number] {
  return {
    id,
    role,
    github_user_id: githubUserId,
    frozen_at: null,
    unfrozen_at: null,
    revoked_at: null,
    ...patch,
  };
}

function modified(...paths: string[]): ChangedFile[] {
  return paths.map((path) => ({ path, status: 'modified' }));
}

function gate(patch: Partial<GateInput> = {}): GateInput {
  return {
    enforcementStatus: 'enforced',
    defaultBranch: 'main',
    baseBranch: 'main',
    githubRepoId: REPO,
    headRepoId: REPO,
    prNumber: 5,
    headSha: HEAD,
    headBranch: 'feature',
    changedFiles: modified('src/a.ts'),
    profile,
    scope: {
      holder_id: 'wrk',
      holder_github_user_id: WORKER_GH,
      outcome_id: 'O-1',
      paths: ['src/'],
    },
    principals: [principal('own', 'owner', OWNER_GH), principal('wrk', 'worker', WORKER_GH)],
    prAuthorGhId: WORKER_GH,
    lastSenderGhId: WORKER_GH,
    exceptions: [],
    outcomes: [outcome],
    constraints: [constraint],
    evidence: [passing],
    watchTreeShaByConstraint: { 'C-1': 'tree-1' },
    now: NOW,
    headPushedAt: new Date('2026-12-20T00:00:00Z'),
    ...patch,
  };
}

function exception(patch: Partial<GateException> = {}): GateException {
  return {
    id: 'exc',
    github_repo_id: null,
    scope_type: 'paths',
    scope_value: { paths: [''] },
    allow_protected_deletions: false,
    waive_proof: false,
    expires_at: '2027-01-01T00:00:00Z',
    revoked_at: null,
    ...patch,
  };
}

function override(files: ChangedFile[], patch: Partial<GateException> = {}): GateException {
  return exception({
    id: 'ovr',
    scope_type: 'pr_override',
    scope_value: {
      pr_number: 5,
      files_fingerprint_sha256: filesFingerprintSha256(files),
      head_sha: HEAD.toUpperCase(),
    },
    ...patch,
  });
}

function decision(patch: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'D-1',
    outcome_id: 'O-1',
    surface: 'review',
    constraint_ids: ['C-1'],
    status: 'certified',
    question: 'which?',
    budget: null,
    contenders: [
      { id: 'D-1:a', label: 'a', github_repo_id: REPO, ref: 'feature', ref_verified: true },
      { id: 'D-1:b', label: 'b', github_repo_id: REPO, ref: 'other', ref_verified: true },
    ],
    provisional_contender_id: null,
    verdict: {
      winner_id: 'D-1:a',
      certified_tree_sha: 'dtree',
      result: 'pass',
      rationale: 'better',
      assumptions: [],
      tier: 'real_surface_verdict',
      actor_id: 'own',
      at: '2026-12-20T00:00:00Z',
    },
    triggers: [],
    supersedes_id: null,
    external_ref: null,
    version: 1,
    ...patch,
  };
}

function certifiedOn(
  prefixes: string[],
  from: 'constraints' | 'scope' = 'constraints',
  patch: Partial<DecisionRecord> = {},
): DecisionRecord {
  const base = decision(patch);
  return base.verdict
    ? {
        ...base,
        verdict: {
          ...base.verdict,
          github_repo_id: REPO,
          certified_prefixes: prefixes,
          certified_prefixes_from: from,
        },
      }
    : base;
}

const manyFiles = modified('src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts');

describe('evaluateScopeGate size limits and exceptions', () => {
  it('passes an in-scope change with current evidence', () => {
    expect(evaluateScopeGate(gate())).toMatchObject({
      scopeStatus: 'ok',
      proofStatus: 'verified',
      conclusion: 'success',
      exceptionId: null,
      outcomeId: 'O-1',
      touchedConstraints: ['C-1'],
      freezePrincipalId: null,
    });
  });

  it('faults and freezes the worker above red_max_files', () => {
    const result = evaluateScopeGate(gate({ changedFiles: manyFiles }));
    expect(result).toMatchObject({
      scopeStatus: 'fault',
      conclusion: 'failure',
      freezePrincipalId: 'wrk',
    });
    expect(result.diagnosis).toContain('FAULT red_max_files exceeded (5 > 4)');
  });

  it.each<[string, Partial<GateException>, boolean]>([
    ['a repo-wide paths exception', {}, true],
    ['a covering prefix', { scope_value: { paths: ['src/', 7] } }, true],
    ['a non-covering prefix', { scope_value: { paths: ['docs/'] } }, false],
    ['a malformed paths exception', { scope_value: { paths: 'src/' } }, false],
    ['the bound outcome', { scope_type: 'outcome', scope_value: { outcome_id: 'O-1' } }, true],
    ['another outcome', { scope_type: 'outcome', scope_value: { outcome_id: 'O-2' } }, false],
    ['a non-string outcome', { scope_type: 'outcome', scope_value: {} }, false],
    ['an exception for this repo', { github_repo_id: REPO }, true],
    ['an exception for another repo', { github_repo_id: 99 }, false],
    ['a revoked exception', { revoked_at: '2026-12-01T00:00:00Z' }, false],
    ['an exception expiring now', { expires_at: NOW.toISOString() }, false],
  ])('applies %s to an oversized change', (_label, patch, clears) => {
    const result = evaluateScopeGate(
      gate({ changedFiles: manyFiles, exceptions: [exception(patch)] }),
    );
    expect(result.scopeStatus).toBe(clears ? 'ok' : 'fault');
    expect(result.exceptionId).toBe(clears ? 'exc' : null);
  });

  it('treats an outcome exception as repo-wide when the outcome has no paths here', () => {
    const elsewhere = { ...outcome, watch_paths: [{ github_repo_id: 99, prefix: 'src/' }] };
    const result = evaluateScopeGate(
      gate({
        changedFiles: manyFiles,
        outcomes: [elsewhere],
        exceptions: [exception({ scope_type: 'outcome', scope_value: { outcome_id: 'O-1' } })],
      }),
    );
    expect(result.scopeStatus).toBe('ok');
  });

  it.each<[string, Partial<GateInput>, Record<string, unknown>, boolean]>([
    ['matches PR, files, and head case-insensitively', {}, {}, true],
    ['rejects another PR', {}, { pr_number: 6 }, false],
    ['rejects another fingerprint', {}, { files_fingerprint_sha256: 'x' }, false],
    ['rejects an override without a head', {}, { head_sha: undefined }, false],
    ['rejects an abbreviated override head', {}, { head_sha: 'aaaaaaa' }, false],
    ['rejects a different head', {}, { head_sha: 'b'.repeat(40) }, false],
    ['rejects an unknown pull head', { headSha: undefined }, {}, false],
    ['rejects an unknown pull number', { prNumber: undefined }, {}, false],
  ])('pr_override %s', (_label, patch, scopeValue, clears) => {
    const base = override(manyFiles);
    const result = evaluateScopeGate(
      gate({
        changedFiles: manyFiles,
        exceptions: [{ ...base, scope_value: { ...base.scope_value, ...scopeValue } }],
        ...patch,
      }),
    );
    expect(result.exceptionId).toBe(clears ? 'ovr' : null);
    expect(result.scopeStatus).toBe(clears ? 'ok' : 'fault');
  });

  it('only an override that allows it clears a protected deletion', () => {
    const files: ChangedFile[] = [
      { path: 'src/new.ts', previous_path: 'src/keep.ts', status: 'renamed' },
    ];
    const blocked = evaluateScopeGate(
      gate({ changedFiles: files, exceptions: [exception(), override(files)] }),
    );
    expect(blocked.diagnosis).toContain('FAULT protected_deletions');
    const cleared = evaluateScopeGate(
      gate({
        changedFiles: files,
        exceptions: [override(files, { allow_protected_deletions: true })],
      }),
    );
    expect(cleared).toMatchObject({ scopeStatus: 'ok', exceptionId: 'ovr' });
    const removed = evaluateScopeGate(
      gate({ changedFiles: [{ path: 'src/keep.ts', status: 'removed' }] }),
    );
    expect(removed.scopeStatus).toBe('fault');
  });

  it('records the covering exception even when nothing needed clearing', () => {
    const files = modified('src/a.ts');
    expect(evaluateScopeGate(gate({ exceptions: [exception()] })).exceptionId).toBe('exc');
    expect(evaluateScopeGate(gate({ exceptions: [override(files)] })).exceptionId).toBe('ovr');
  });
});

describe('evaluateScopeGate spill', () => {
  it('reports each spill reason and lets a standing exception clear it', () => {
    const files = modified('src/a.ts', 'docs/b.md', 'docs/c.md');
    const spilled = evaluateScopeGate(gate({ changedFiles: files }));
    expect(spilled).toMatchObject({ scopeStatus: 'spill', conclusion: 'failure' });
    expect(spilled.freezePrincipalId).toBeNull();
    expect(spilled.diagnosis).toEqual(
      expect.arrayContaining([
        'SPILL outside branch_scopes.paths',
        'SPILL amber_max_files (3)',
        'SPILL amber_max_path_groups (2)',
      ]),
    );
    const cleared = evaluateScopeGate(gate({ changedFiles: files, exceptions: [exception()] }));
    expect(cleared).toMatchObject({ scopeStatus: 'ok', exceptionId: 'exc' });
    expect(cleared.diagnosis).toContain('spill cleared by exception');
  });

  it('never lets a standing exception clear a fork, but an exact override does', () => {
    const files = modified('src/a.ts');
    const fork = { headRepoId: 99, changedFiles: files };
    const spilled = evaluateScopeGate(gate({ ...fork, exceptions: [exception()] }));
    expect(spilled.scopeStatus).toBe('spill');
    expect(spilled.diagnosis).toContain('SPILL fork PR');
    expect(evaluateScopeGate(gate({ ...fork, exceptions: [override(files)] }))).toMatchObject({
      scopeStatus: 'ok',
      exceptionId: 'ovr',
    });
  });

  it('holds an allowlisted bot to its outcome watch paths', () => {
    const bot = { scope: null, prAuthorGhId: BOT_GH, lastSenderGhId: BOT_GH };
    expect(evaluateScopeGate(gate(bot))).toMatchObject({ scopeStatus: 'ok', outcomeId: 'O-1' });
    const spilled = evaluateScopeGate(gate({ ...bot, changedFiles: modified('docs/a.md') }));
    expect(spilled.diagnosis).toContain('SPILL outside bot outcome watch_paths');
  });
});

describe('evaluateScopeGate identity and freezing', () => {
  it('exempts owners from scope and provenance', () => {
    const result = evaluateScopeGate(
      gate({ scope: null, prAuthorGhId: OWNER_GH, lastSenderGhId: OWNER_GH }),
    );
    expect(result).toMatchObject({ scopeStatus: 'ok', outcomeId: null });
  });

  it('ignores a scope whose holder is revoked or unknown', () => {
    for (const principals of [
      [principal('wrk', 'worker', WORKER_GH, { revoked_at: '2026-12-01T00:00:00Z' })],
      [],
    ]) {
      const result = evaluateScopeGate(gate({ principals }));
      expect(result.diagnosis).toEqual(
        expect.arrayContaining(['FAULT SCOPE_IDENTITY_MISMATCH', 'FAULT missing provenance']),
      );
      expect(result).toMatchObject({ freezePrincipalId: null, unattributedFault: true });
    }
  });

  it('blocks without attributing missing provenance until exactly 60 seconds', () => {
    const recent = gate({ scope: null, headPushedAt: new Date(NOW.getTime() - 59_999) });
    for (const principals of [recent.principals, []]) {
      const result = evaluateScopeGate({ ...recent, principals });
      expect(result).toMatchObject({
        provenancePending: true,
        scopeStatus: 'fault',
        conclusion: 'failure',
        freezePrincipalId: null,
        unattributedFault: false,
      });
      expect(result.diagnosis.join(' ')).toContain('provenance pending');
      expect(result.diagnosis).not.toContain('FAULT SCOPE_IDENTITY_MISMATCH');
    }
    const expired = evaluateScopeGate({ ...recent, now: new Date(NOW.getTime() + 1) });
    expect(expired).toMatchObject({ provenancePending: false, freezePrincipalId: 'wrk' });
    expect(expired.diagnosis).toContain('FAULT missing provenance');
  });

  it('still freezes for independent faults and scoped identity mismatches during grace', () => {
    const recent = gate({ scope: null, headPushedAt: NOW });
    for (const patch of [
      { changedFiles: [{ path: 'src/keep.ts', status: 'removed' as const }] },
      { changedFiles: modified('a', 'b', 'c', 'd', 'e') },
      { principals: [principal('wrk', 'worker', WORKER_GH, { frozen_at: NOW.toISOString() })] },
      { scope: gate().scope, prAuthorGhId: 99 },
    ]) {
      expect(evaluateScopeGate({ ...recent, ...patch })).toMatchObject({
        scopeStatus: 'fault',
        freezePrincipalId: 'wrk',
      });
    }
  });

  it('faults a frozen worker but never a frozen owner', () => {
    const frozen = { frozen_at: '2026-12-01T00:00:00Z' };
    const worker = evaluateScopeGate(
      gate({ principals: [principal('wrk', 'worker', WORKER_GH, frozen)] }),
    );
    expect(worker.diagnosis).toContain('FAULT principal frozen (wrk)');
    const owner = evaluateScopeGate(
      gate({
        scope: null,
        prAuthorGhId: OWNER_GH,
        lastSenderGhId: OWNER_GH,
        principals: [principal('own', 'owner', OWNER_GH, frozen)],
      }),
    );
    expect(owner.scopeStatus).toBe('ok');
  });

  it('attributes a fault to the sender, else the author, else nobody', () => {
    const files = { changedFiles: manyFiles };
    const authored = evaluateScopeGate(gate({ ...files, lastSenderGhId: OWNER_GH }));
    expect(authored.freezePrincipalId).toBe('wrk');
    const unknownSender = evaluateScopeGate(gate({ ...files, lastSenderGhId: 0 }));
    expect(unknownSender).toMatchObject({ freezePrincipalId: null, unattributedFault: true });
    const ownerOnly = evaluateScopeGate(
      gate({ ...files, scope: null, prAuthorGhId: OWNER_GH, lastSenderGhId: OWNER_GH }),
    );
    expect(ownerOnly).toMatchObject({ freezePrincipalId: null, unattributedFault: true });
  });

  it('does not refreeze for a head pushed before the last unfreeze', () => {
    const principals = [
      principal('wrk', 'worker', WORKER_GH, { unfrozen_at: '2026-12-20T12:00:00Z' }),
    ];
    const result = evaluateScopeGate(gate({ changedFiles: manyFiles, principals }));
    expect(result).toMatchObject({ freezePrincipalId: null, unattributedFault: true });
  });

  describe('when principals share a GitHub user', () => {
    const frozen = { frozen_at: '2026-12-01T00:00:00Z' };
    const heldByB = { ...gate().scope, holder_id: 'B' } as NonNullable<GateInput['scope']>;
    type Patch = Partial<GateInput['principals'][number]>;

    function bothOrders(
      a: Patch,
      b: Patch,
      patch: Partial<GateInput>,
    ): ReturnType<typeof evaluateScopeGate>[] {
      const rows = [
        principal('A', 'worker', WORKER_GH, a),
        principal('B', 'worker', WORKER_GH, b),
        principal('own', 'owner', OWNER_GH),
      ];
      return [rows, [...rows].reverse()].map((principals) =>
        evaluateScopeGate(gate({ scope: heldByB, ...patch, principals })),
      );
    }

    it('freezes only the scope holder, as sender or as author', () => {
      for (const lastSenderGhId of [WORKER_GH, OWNER_GH]) {
        for (const result of bothOrders({}, {}, { changedFiles: manyFiles, lastSenderGhId })) {
          expect(result).toMatchObject({ freezePrincipalId: 'B', unattributedFault: false });
        }
      }
    });

    it('checks only the scope holder for an existing freeze', () => {
      for (const result of bothOrders(frozen, {}, {})) {
        expect(result).toMatchObject({ scopeStatus: 'ok', freezePrincipalId: null });
      }
      for (const result of bothOrders({}, frozen, {})) {
        expect(result).toMatchObject({ scopeStatus: 'fault', conclusion: 'failure' });
        expect(result.diagnosis).toContain('FAULT principal frozen (B)');
      }
    });

    it("uses the scope holder's own unfreeze time", () => {
      const unfrozen = { unfrozen_at: '2026-12-20T12:00:00Z' };
      for (const result of bothOrders(unfrozen, {}, { changedFiles: manyFiles })) {
        expect(result.freezePrincipalId).toBe('B');
      }
      for (const result of bothOrders({}, unfrozen, { changedFiles: manyFiles })) {
        expect(result).toMatchObject({ freezePrincipalId: null, unattributedFault: true });
      }
    });

    it('resolves to an owner before a worker, even one that holds the scope', () => {
      const rows = [
        principal('A', 'worker', WORKER_GH, frozen),
        principal('own', 'owner', WORKER_GH),
      ];
      for (const principals of [rows, [...rows].reverse()]) {
        for (const scope of [null, { ...heldByB, holder_id: 'A' }]) {
          expect(evaluateScopeGate(gate({ principals, scope })).scopeStatus).toBe('ok');
          expect(
            evaluateScopeGate(gate({ principals, scope, changedFiles: manyFiles })),
          ).toMatchObject({
            scopeStatus: 'fault',
            conclusion: 'failure',
            freezePrincipalId: null,
            unattributedFault: true,
          });
        }
      }
    });

    it('keeps the fault but freezes nobody when no scope tells the workers apart', () => {
      for (const result of bothOrders({}, {}, { scope: null })) {
        expect(result).toMatchObject({
          scopeStatus: 'fault',
          conclusion: 'failure',
          freezePrincipalId: null,
          unattributedFault: true,
        });
        expect(result.diagnosis).toEqual(
          expect.arrayContaining(['FAULT missing provenance', 'UNATTRIBUTED_FAULT']),
        );
      }
    });

    it('resolves to the only active principal when the others are revoked', () => {
      const revoked = { revoked_at: '2026-12-01T00:00:00Z' };
      for (const result of bothOrders({}, revoked, { scope: null })) {
        expect(result.freezePrincipalId).toBe('A');
      }
    });

    it('does not blame the author when the sender is ambiguous', () => {
      const rows = [
        principal('A', 'worker', WORKER_GH),
        principal('B', 'worker', WORKER_GH),
        principal('C', 'worker', 43),
      ];
      const scope = { ...heldByB, holder_id: 'C', holder_github_user_id: 43 };
      for (const principals of [rows, [...rows].reverse()]) {
        expect(evaluateScopeGate(gate({ principals, scope, prAuthorGhId: 43 }))).toMatchObject({
          scopeStatus: 'fault',
          freezePrincipalId: null,
          unattributedFault: true,
        });
      }
    });

    it('faults an ambiguous bot account only when every worker on it is frozen', () => {
      const bot = {
        scope: null,
        prAuthorGhId: BOT_GH,
        lastSenderGhId: BOT_GH,
      };
      for (const [other, scopeStatus] of [
        [{}, 'ok'],
        [frozen, 'fault'],
      ] as const) {
        const rows = [
          principal('A', 'worker', BOT_GH, frozen),
          principal('B', 'worker', BOT_GH, other),
        ];
        for (const principals of [rows, [...rows].reverse()]) {
          expect(evaluateScopeGate(gate({ ...bot, principals }))).toMatchObject({
            scopeStatus,
            freezePrincipalId: null,
          });
        }
      }
    });
  });

  it('stays advisory off the default branch and in notify_only', () => {
    for (const patch of [{ baseBranch: 'dev' }, { enforcementStatus: 'notify_only' as const }]) {
      expect(evaluateScopeGate(gate({ changedFiles: manyFiles, ...patch }))).toMatchObject({
        scopeStatus: 'fault',
        conclusion: 'success',
        freezePrincipalId: null,
      });
    }
  });

  it('faults a scope bound to an inactive outcome', () => {
    const result = evaluateScopeGate(gate({ outcomes: [{ ...outcome, status: 'retired' }] }));
    expect(result.diagnosis).toContain('FAULT bound outcome inactive');
  });
});

describe('evaluateScopeGate decisions and proof', () => {
  it.each<[string, Partial<DecisionRecord>, Partial<GateInput>, string]>([
    ['retired', { status: 'retired' }, {}, 'FAULT Decision D-1 retired'],
    ['lost by this branch', {}, { headBranch: 'other' }, 'FAULT Decision D-1 winner is D-1:a'],
    [
      'without a resolvable contender',
      {},
      { headBranch: 'unknown' },
      'FAULT Decision D-1 contender unresolved',
    ],
    ['certified for another tree', {}, {}, 'PROOF pending CONTENDER_DRIFTED D-1'],
    ['certified without a tree', { verdict: null }, {}, 'PROOF pending CONTENDER_DRIFTED D-1'],
    [
      'certified with no paths',
      certifiedOn([]),
      { decisionTreeShaById: { 'D-1': 'dtree' } },
      'PROOF pending CERTIFIED_PATHS_MISSING D-1',
    ],
    ['still open', { status: 'open' }, {}, 'PROOF pending Decision D-1 is open'],
  ])('blocks on a decision %s', (_label, patch, input, line) => {
    const result = evaluateScopeGate(
      gate({ decisions: [decision(patch)], decisionTreeShaById: { 'D-1': 'moved' }, ...input }),
    );
    expect(result.diagnosis).toContain(line);
    expect(result).toMatchObject({ conclusion: 'failure', matchedDecisionIds: ['D-1'] });
    expect(result.freezePrincipalId).toBeNull();
  });

  it('accepts the certified winner at its certified tree', () => {
    const result = evaluateScopeGate(
      gate({ decisions: [decision()], decisionTreeShaById: { 'D-1': 'dtree' } }),
    );
    expect(result).toMatchObject({ conclusion: 'success', matchedDecisionIds: ['D-1'] });
  });

  it.each<[string, DecisionRecord, boolean]>([
    ['the same paths in another order', certifiedOn(['lib/', 'src/']), true],
    ['a path since added', certifiedOn(['src/']), false],
    ['a path since removed', certifiedOn(['src/', 'lib/', 'app/']), false],
    ['a path since swapped', certifiedOn(['src/', 'app/']), false],
    [
      'a scope, with no watched paths since',
      certifiedOn(['src/'], 'scope', { constraint_ids: [] }),
      true,
    ],
    ['a scope, with paths watched since', certifiedOn(['src/', 'lib/'], 'scope'), false],
  ])('checks a decision certified on %s against the watched paths now', (_label, record, ok) => {
    const result = evaluateScopeGate(
      gate({
        constraints: [
          {
            ...constraint,
            watch_paths: ['src/', 'lib/'].map((prefix) => ({ github_repo_id: REPO, prefix })),
          },
        ],
        decisions: [record],
        decisionTreeShaById: { 'D-1': 'dtree' },
      }),
    );
    const line = 'PROOF pending CERTIFIED_PATHS_CHANGED D-1';
    expect(result.matchedDecisionIds).toEqual(['D-1']);
    expect(result.diagnosis.includes(line)).toBe(!ok);
    expect(result.proofStatus).toBe(ok ? 'verified' : 'pending');
  });

  describe('when a retired decision has a replacement', () => {
    const contender = (id: string, ref: string) => ({
      id,
      label: id,
      github_repo_id: REPO,
      ref,
      ref_verified: true,
    });
    // One contender, so resolveContenderId falls back to it for any branch.
    const old = (patch: Partial<DecisionRecord> = {}) =>
      decision({
        status: 'retired',
        verdict: null,
        contenders: [contender('D-1:a', 'old-branch')],
        ...patch,
      });
    const next = (id: string, supersedesId: string, patch: Partial<DecisionRecord> = {}) =>
      decision({ id, supersedes_id: supersedesId, ...patch });
    const run = (decisions: DecisionRecord[], patch: Partial<GateInput> = {}) => {
      const input = {
        decisionTreeShaById: Object.fromEntries(decisions.map(({ id }) => [id, 'dtree'])),
        ...patch,
      };
      const result = evaluateScopeGate(gate({ ...input, decisions }));
      const reversed = evaluateScopeGate(gate({ ...input, decisions: [...decisions].reverse() }));
      expect(reversed.scopeStatus).toBe(result.scopeStatus);
      expect(new Set(reversed.diagnosis)).toEqual(new Set(result.diagnosis));
      return result;
    };
    const scoped = (patch: Partial<NonNullable<GateInput['scope']>>) => ({
      scope: { ...gate().scope, ...patch } as NonNullable<GateInput['scope']>,
    });

    it('lets the certified replacement decide', () => {
      const decisions = [old(), next('D-2', 'D-1')];
      expect(run(decisions)).toMatchObject({
        scopeStatus: 'ok',
        proofStatus: 'verified',
        conclusion: 'success',
        matchedDecisionIds: ['D-2'],
      });
      const loser = run(decisions, { headBranch: 'other' });
      expect(loser.conclusion).toBe('failure');
      expect(loser.diagnosis).toContain('FAULT Decision D-2 winner is D-1:a');
      expect(loser.diagnosis).not.toContain('FAULT Decision D-1 retired');
    });

    it.each<[string, Partial<DecisionRecord>]>([
      ['a matched retired link', {}],
      ['an unmatched link', { outcome_id: 'O-9' }],
    ])('follows a chain through %s', (_label, patch) => {
      const middle = next('D-2', 'D-1', { status: 'retired', contenders: [], ...patch });
      expect(run([old(), middle, next('D-3', 'D-2')])).toMatchObject({
        conclusion: 'success',
        matchedDecisionIds: ['D-3'],
      });
    });

    it.each<[string, Partial<DecisionRecord>, Partial<GateInput>]>([
      ['the scope names it', {}, scoped({ decision_id: 'D-1' })],
      ['the scope names its contender', {}, scoped({ contender_id: 'D-1:a' })],
      ['the head branch is its contender', { contenders: [contender('D-1:a', 'feature')] }, {}],
      ['the head SHA is its contender', { contenders: [contender('D-1:a', HEAD)] }, {}],
      [
        'the head SHA matches several of its contenders',
        { contenders: [contender('D-1:a', 'a'.repeat(7)), contender('D-1:b', 'a'.repeat(8))] },
        {},
      ],
    ])('still faults when %s', (_label, patch, input) => {
      const result = run([old(patch), next('D-2', 'D-1')], input);
      expect(result).toMatchObject({ scopeStatus: 'fault', conclusion: 'failure' });
      expect(result.diagnosis).toContain('FAULT Decision D-1 retired');
    });

    it.each<[string, DecisionRecord]>([
      ['nothing supersedes it', decision({ id: 'D-2' })],
      ['its replacement is for another outcome', next('D-2', 'D-1', { outcome_id: 'O-9' })],
      ['its replacement watches other paths', next('D-2', 'D-1', { constraint_ids: ['C-docs'] })],
    ])('still faults when %s', (_label, other) => {
      const docs = {
        ...constraint,
        id: 'C-docs',
        watch_paths: [{ github_repo_id: REPO, prefix: 'docs/' }],
      };
      const result = run([old(), other], { constraints: [constraint, docs] });
      expect(result).toMatchObject({ scopeStatus: 'fault', conclusion: 'failure' });
      expect(result.diagnosis).toContain('FAULT Decision D-1 retired');
    });

    it.each(['open', 'awaiting_real_surface'] as const)(
      'waits for proof while the replacement is %s',
      (status) => {
        const result = run([old(), next('D-2', 'D-1', { status })]);
        expect(result).toMatchObject({
          scopeStatus: 'ok',
          proofStatus: 'pending',
          conclusion: 'failure',
        });
        expect(result.diagnosis).toContain(`PROOF pending Decision D-2 is ${status}`);
      },
    );

    it('faults on the replacement when it is retired too', () => {
      const result = run([old(), next('D-2', 'D-1', { status: 'retired' })]);
      expect(result).toMatchObject({ scopeStatus: 'fault', matchedDecisionIds: ['D-2'] });
      expect(result.diagnosis).toContain('FAULT Decision D-2 retired');
    });

    it('ends on a supersedes_id cycle, which clears nothing by itself', () => {
      const cycle = [
        old({ supersedes_id: 'D-2' }),
        next('D-2', 'D-1', { status: 'retired', contenders: [] }),
      ];
      expect(run([old({ supersedes_id: 'D-1' })]).scopeStatus).toBe('fault');
      expect(run(cycle)).toMatchObject({
        scopeStatus: 'fault',
        matchedDecisionIds: ['D-1', 'D-2'],
      });
      expect(run([...cycle, next('D-3', 'D-2')])).toMatchObject({
        conclusion: 'success',
        matchedDecisionIds: ['D-3'],
      });
    });
  });

  it('waives missing proof only through a waiving override', () => {
    const files = modified('src/a.ts');
    const pending = evaluateScopeGate(gate({ evidence: [], exceptions: [override(files)] }));
    expect(pending.proofStatus).toBe('pending');
    const waived = evaluateScopeGate(
      gate({ evidence: [], exceptions: [override(files, { waive_proof: true })] }),
    );
    expect(waived).toMatchObject({ proofStatus: 'verified', conclusion: 'success' });
    expect(waived.diagnosis).toContain('proof waived by pr_override');
  });

  it('touches only active, surfaced constraints that match paths or block without paths', () => {
    const constraints: HardConstraint[] = [
      { ...constraint, id: 'retired', status: 'retired' },
      { ...constraint, id: 'surfaceless', surface: null },
      { ...constraint, id: 'elsewhere', watch_paths: [{ github_repo_id: REPO, prefix: 'docs/' }] },
      { ...constraint, id: 'pathless', watch_paths: [] },
      { ...constraint, id: 'pathless-advisory', watch_paths: [], blocks_merge: false },
    ];
    expect(evaluateScopeGate(gate({ constraints })).touchedConstraints).toEqual(['pathless']);
  });
});

describe('constraintSatisfied', () => {
  const context = {
    profile,
    githubRepoId: REPO,
    watchTreeShaByConstraint: { 'C-1': 'tree-1' },
  };
  const satisfied = (target: HardConstraint, evidence: GateEvidence[]) =>
    constraintSatisfied(target, { ...context, evidence });

  it.each<[string, Partial<GateEvidence>]>([
    ['another target type', { target_type: 'outcome' }],
    ['another constraint', { target_id: 'C-2' }],
    ['a stale definition', { definition_sha256: 'old' }],
    ['harness evidence', { tier: 'agent_harness' }],
    ['an info row', { result: 'info' }],
    ['an unaccepted kind', { kind: 'screenshot' }],
    ['another repository', { github_repo_id: 99 }],
    ['a stale tree', { watch_tree_sha: 'tree-0' }],
  ])('ignores %s', (_label, patch) => {
    expect(satisfied(constraint, [{ ...passing, ...patch }])).toBe(false);
  });

  it('uses the latest matching verdict regardless of row order', () => {
    const failed = { ...passing, result: 'fail', seq: 2 };
    expect(satisfied(constraint, [passing, failed])).toBe(false);
    expect(satisfied(constraint, [{ ...passing, seq: 3 }, failed])).toBe(true);
  });

  it('handles surfaceless, unknown-surface, and pathless constraints', () => {
    expect(satisfied({ ...constraint, surface: null }, [])).toBe(true);
    expect(satisfied({ ...constraint, surface: 'gone' }, [passing])).toBe(false);
    const pathless = { ...constraint, watch_paths: [] };
    expect(satisfied(pathless, [passing])).toBe(false);
    expect(satisfied(pathless, [{ ...passing, github_repo_id: null, head_sha: null }])).toBe(true);
  });

  it('honours a required review surface', () => {
    const worn = { ...constraint, requires_review_surface: 'headset_worn' as const };
    expect(satisfied(worn, [{ ...passing, review_surface: 'web_reviewed' }])).toBe(false);
    expect(satisfied(worn, [{ ...passing, review_surface: 'headset_worn' }])).toBe(true);
    expect(satisfied(worn, [passing])).toBe(false);
    expect(satisfied(worn, [{ ...passing, review_surface_legacy: true }])).toBe(true);
    expect(reviewSurfaceSatisfies(null, 'automated')).toBe(true);
  });
});

describe('evaluateMergeGroupGate', () => {
  function group(patch: Partial<MergeInput> = {}): MergeInput {
    return {
      enforcementStatus: 'enforced',
      githubRepoId: REPO,
      headSha: HEAD,
      changedFiles: modified('src/a.ts'),
      profile,
      constraints: [constraint],
      evidence: [passing],
      watchTreeShaByConstraint: { 'C-1': 'tree-1' },
      decisions: [decision()],
      decisionTreeShaById: { 'D-1': 'dtree' },
      outcomes: [outcome],
      ...patch,
    };
  }

  it('verifies a group whose constraints and decisions are current', () => {
    expect(evaluateMergeGroupGate(group())).toMatchObject({
      proofStatus: 'verified',
      conclusion: 'success',
      matchedDecisionIds: ['D-1'],
      diagnosis: ['proof_status=verified'],
    });
  });

  it.each<[string, Partial<MergeInput>, string]>([
    ['missing evidence', { evidence: [] }, 'PROOF pending C-1'],
    [
      'an open decision',
      { decisions: [decision({ status: 'open' })] },
      'PROOF pending Decision D-1 is open',
    ],
    ['a drifted tree', { decisionTreeShaById: {} }, 'PROOF pending CONTENDER_DRIFTED D-1'],
    [
      'a decision certified with no paths',
      { decisions: [certifiedOn([])] },
      'PROOF pending CERTIFIED_PATHS_MISSING D-1',
    ],
  ])('is pending on %s, and only advisory in notify_only', (_label, patch, line) => {
    const enforced = evaluateMergeGroupGate(group(patch));
    expect(enforced).toMatchObject({ proofStatus: 'pending', conclusion: 'failure' });
    expect(enforced.diagnosis).toContain(line);
    expect(
      evaluateMergeGroupGate(group({ ...patch, enforcementStatus: 'notify_only' })).conclusion,
    ).toBe('success');
  });

  it('treats every blocking constraint in the repo, and its decisions, as touched on a range gap', () => {
    const watch = (id: string, patch: Partial<typeof constraint> = {}) => ({
      ...constraint,
      id,
      watch_paths: [{ github_repo_id: REPO, prefix: 'docs/' }],
      ...patch,
    });
    const input = group({
      changedFiles: modified('other/a.ts'),
      constraints: [
        watch('C-block', { blocks_merge: true }),
        watch('C-advisory', { blocks_merge: false }),
        watch('C-retired', { blocks_merge: true, status: 'retired' }),
        watch('C-elsewhere', {
          blocks_merge: true,
          watch_paths: [{ github_repo_id: REPO + 1, prefix: 'docs/' }],
        }),
      ],
      decisions: [decision({ status: 'open', constraint_ids: ['C-block'] })],
    });
    expect(evaluateMergeGroupGate(input)).toMatchObject({
      conclusion: 'success',
      touchedConstraints: [],
      matchedDecisionIds: [],
    });
    const gap = evaluateMergeGroupGate({ ...input, rangeGap: 'base unknown' });
    expect(gap).toMatchObject({
      conclusion: 'failure',
      touchedConstraints: ['C-block'],
      matchedDecisionIds: ['D-1'],
    });
    expect(gap.summary).toContain('RANGE incomplete: base unknown');
    expect(gap.diagnosis).toContain('PROOF pending C-block');
  });

  it('skips retired, orphaned, and non-overlapping decisions', () => {
    const docs = {
      ...constraint,
      id: 'C-docs',
      watch_paths: [{ github_repo_id: REPO, prefix: 'docs/' }],
    };
    const result = evaluateMergeGroupGate(
      group({
        constraints: [constraint, docs],
        decisions: [
          decision({ id: 'retired', status: 'retired' }),
          decision({ id: 'orphan', outcome_id: 'O-9' }),
          decision({ id: 'elsewhere', constraint_ids: ['C-docs'] }),
        ],
      }),
    );
    expect(result).toMatchObject({ conclusion: 'success', matchedDecisionIds: [] });
  });
});

describe('cross-repo decision matching', () => {
  const REPO2 = 22;
  const repo1OnlyConstraint: HardConstraint = {
    ...constraint,
    id: 'C-repo1',
    watch_paths: [{ github_repo_id: REPO, prefix: 'src/' }],
  };
  const repo2Outcome: Outcome = {
    ...outcome,
    id: 'O-2',
    watch_paths: [{ github_repo_id: REPO2, prefix: 'docs/' }],
  };
  const repo1Contender = (id: string, ref = 'feature') => ({
    id,
    label: id,
    github_repo_id: REPO,
    ref,
    ref_verified: true,
  });
  const repo1OnlyDecision = (patch: Partial<DecisionRecord> = {}) =>
    decision({
      id: 'D-repo1',
      outcome_id: 'O-2',
      constraint_ids: ['C-repo1'],
      contenders: [repo1Contender('D-repo1:a')],
      verdict: {
        winner_id: 'D-repo1:a',
        certified_tree_sha: 'dtree',
        result: 'pass',
        rationale: 'ok',
        assumptions: [],
        tier: 'real_surface_verdict',
        actor_id: 'own',
        at: '2026-12-20T00:00:00Z',
      },
      ...patch,
    });

  const repo2Group = (patch: Partial<MergeInput> = {}) => ({
    enforcementStatus: 'enforced' as const,
    githubRepoId: REPO2,
    headSha: HEAD,
    changedFiles: modified('docs/x.md'),
    profile,
    constraints: [repo1OnlyConstraint],
    evidence: [],
    watchTreeShaByConstraint: {},
    decisions: [] as DecisionRecord[],
    decisionTreeShaById: {},
    outcomes: [repo2Outcome],
    ...patch,
  });

  const repo2ScopeGate = (patch: Partial<GateInput> = {}) =>
    gate({
      githubRepoId: REPO2,
      headRepoId: REPO2,
      headBranch: 'repo2-feature',
      changedFiles: modified('docs/x.md'),
      constraints: [repo1OnlyConstraint],
      evidence: [],
      watchTreeShaByConstraint: {},
      outcomes: [repo2Outcome],
      scope: {
        holder_id: 'wrk',
        holder_github_user_id: WORKER_GH,
        outcome_id: 'O-2',
        paths: ['docs/'],
      },
      decisions: [],
      decisionTreeShaById: {},
      ...patch,
    });

  it.each([
    ['open', { status: 'open' as const, verdict: null }],
    ['certified', {}],
  ])(
    'repo-1-only decision (%s, one contender) does not block repo 2 merge group or scoped PR',
    (_label, patch) => {
      const d = repo1OnlyDecision(patch);
      const merge = evaluateMergeGroupGate(repo2Group({ decisions: [d] }));
      expect(merge).toMatchObject({ conclusion: 'success', matchedDecisionIds: [] });

      const pr = evaluateScopeGate(repo2ScopeGate({ decisions: [d] }));
      expect(pr).toMatchObject({ conclusion: 'success', matchedDecisionIds: [] });
    },
  );

  it.each([
    ['open', { status: 'open' as const, verdict: null }],
    ['certified', {}],
  ])(
    'repo-1-only decision (%s, two contenders) does not block repo 2 merge group or scoped PR',
    (_label, patch) => {
      const d = repo1OnlyDecision({
        ...patch,
        contenders: [repo1Contender('D-repo1:a'), repo1Contender('D-repo1:b', 'other')],
      });
      const merge = evaluateMergeGroupGate(repo2Group({ decisions: [d] }));
      expect(merge).toMatchObject({ conclusion: 'success', matchedDecisionIds: [] });

      const pr = evaluateScopeGate(repo2ScopeGate({ decisions: [d] }));
      expect(pr).toMatchObject({ conclusion: 'success', matchedDecisionIds: [] });
    },
  );

  it('same decision still blocks repo 1 when src/ changes and it is open', () => {
    const d = repo1OnlyDecision({ status: 'open', verdict: null, outcome_id: 'O-1' });
    const result = evaluateScopeGate(
      gate({
        decisions: [d],
        decisionTreeShaById: {},
        changedFiles: modified('src/a.ts'),
      }),
    );
    expect(result.conclusion).toBe('failure');
    expect(result.matchedDecisionIds).toEqual(['D-repo1']);
    expect(result.diagnosis).toContain('PROOF pending Decision D-repo1 is open');
  });

  it('a decision with no constraint paths and a contender in repo 2 still blocks repo 2 while open', () => {
    const d = decision({
      id: 'D-nopath',
      outcome_id: 'O-2',
      constraint_ids: [],
      status: 'open',
      verdict: null,
      contenders: [
        {
          id: 'D-nopath:a',
          label: 'a',
          github_repo_id: REPO2,
          ref: 'repo2-feature',
          ref_verified: true,
        },
      ],
    });
    const result = evaluateScopeGate(repo2ScopeGate({ decisions: [d] }));
    expect(result.conclusion).toBe('failure');
    expect(result.matchedDecisionIds).toEqual(['D-nopath']);
    expect(result.diagnosis).toContain('PROOF pending Decision D-nopath is open');
  });

  it('a repo 2 branch scope bound to the decision still matches it', () => {
    const d = repo1OnlyDecision({ status: 'open', verdict: null });
    const result = evaluateScopeGate(
      repo2ScopeGate({
        decisions: [d],
        scope: {
          holder_id: 'wrk',
          holder_github_user_id: WORKER_GH,
          outcome_id: 'O-2',
          paths: ['docs/'],
          decision_id: 'D-repo1',
        },
      }),
    );
    expect(result.conclusion).toBe('failure');
    expect(result.matchedDecisionIds).toEqual(['D-repo1']);
    expect(result.diagnosis).toContain('PROOF pending Decision D-repo1 is open');
  });

  it('a decision whose contenders are all in repo 1 but whose constraint also watches a changed path in repo 2 still matches in repo 2', () => {
    const sharedConstraint: HardConstraint = {
      ...constraint,
      id: 'C-shared',
      watch_paths: [
        { github_repo_id: REPO, prefix: 'src/' },
        { github_repo_id: REPO2, prefix: 'docs/' },
      ],
    };
    const d = repo1OnlyDecision({
      status: 'open',
      verdict: null,
      constraint_ids: ['C-shared'],
      contenders: [repo1Contender('D-repo1:a'), repo1Contender('D-repo1:b', 'other')],
    });
    const merge = evaluateMergeGroupGate(
      repo2Group({ constraints: [sharedConstraint], decisions: [d] }),
    );
    expect(merge.conclusion).toBe('failure');
    expect(merge.matchedDecisionIds).toEqual(['D-repo1']);
    expect(merge.diagnosis).toContain('PROOF pending Decision D-repo1 is open');

    const pr = evaluateScopeGate(
      repo2ScopeGate({ constraints: [sharedConstraint], decisions: [d] }),
    );
    expect(pr.conclusion).toBe('failure');
    expect(pr.matchedDecisionIds).toEqual(['D-repo1']);
  });
});

describe('filesFingerprintSha256', () => {
  it('ignores file order but not blob, status, or rename source', () => {
    const [a, b] = modified('src/a.ts', 'src/b.ts') as [ChangedFile, ChangedFile];
    const base = filesFingerprintSha256([a, b]);
    expect(filesFingerprintSha256([b, a])).toBe(base);
    expect(filesFingerprintSha256([{ ...a, sha: 'x' }, b])).not.toBe(base);
    expect(filesFingerprintSha256([{ ...a, status: 'added' }, b])).not.toBe(base);
    expect(filesFingerprintSha256([{ ...a, previous_path: 'src/z.ts' }, b])).not.toBe(base);
  });
});

describe('evaluateScopeGate fork PR identity (scope null)', () => {
  const fork = { headRepoId: 99, scope: null, changedFiles: modified('docs/x.md') };
  const outsideUser = { prAuthorGhId: 999, lastSenderGhId: 999 };

  it('treats an outside-user fork PR without override as spill, not identity fault', () => {
    const result = evaluateScopeGate(gate({ ...fork, ...outsideUser }));
    expect(result).toMatchObject({
      scopeStatus: 'spill',
      conclusion: 'failure',
      freezePrincipalId: null,
      outcomeId: null,
    });
    expect(result.diagnosis).toContain('SPILL fork PR');
    expect(result.diagnosis).not.toContain('FAULT SCOPE_IDENTITY_MISMATCH');
  });

  it('clears an outside-user fork PR only with an exact matching pr_override', () => {
    const files = modified('docs/x.md');
    const base = { ...fork, ...outsideUser, changedFiles: files };
    const cleared = evaluateScopeGate(gate({ ...base, exceptions: [override(files)] }));
    expect(cleared).toMatchObject({ scopeStatus: 'ok', conclusion: 'success', exceptionId: 'ovr' });

    const otherSha = evaluateScopeGate(
      gate({
        ...base,
        exceptions: [
          override(files, {
            scope_value: {
              pr_number: 5,
              files_fingerprint_sha256: filesFingerprintSha256(files),
              head_sha: 'b'.repeat(40),
            },
          }),
        ],
      }),
    );
    expect(otherSha.scopeStatus).toBe('spill');
    expect(otherSha.diagnosis).toContain('SPILL fork PR');

    const otherFingerprint = evaluateScopeGate(
      gate({ ...base, exceptions: [override(modified('docs/other.md'))] }),
    );
    expect(otherFingerprint.scopeStatus).toBe('spill');

    const standing = evaluateScopeGate(gate({ ...base, exceptions: [exception()] }));
    expect(standing.scopeStatus).toBe('spill');
    expect(standing.diagnosis).toContain('SPILL fork PR');
  });

  it('treats a registered unfrozen worker fork PR the same as an outside user', () => {
    const files = modified('docs/x.md');
    const workerFork = {
      ...fork,
      changedFiles: files,
      prAuthorGhId: WORKER_GH,
      lastSenderGhId: WORKER_GH,
      principals: [principal('own', 'owner', OWNER_GH), principal('wrk', 'worker', WORKER_GH)],
    };
    const spilled = evaluateScopeGate(gate(workerFork));
    expect(spilled).toMatchObject({
      scopeStatus: 'spill',
      conclusion: 'failure',
      freezePrincipalId: null,
    });
    expect(spilled.diagnosis).toContain('SPILL fork PR');
    expect(spilled.diagnosis).not.toContain('FAULT SCOPE_IDENTITY_MISMATCH');

    const cleared = evaluateScopeGate(gate({ ...workerFork, exceptions: [override(files)] }));
    expect(cleared).toMatchObject({ scopeStatus: 'ok', exceptionId: 'ovr' });
  });

  it('still faults fork PRs for red_max_files, protected_deletions, and frozen principal; proof waiver is unchanged', () => {
    const tooMany = modified('docs/1.md', 'docs/2.md', 'docs/3.md', 'docs/4.md', 'docs/5.md');
    const red = evaluateScopeGate(gate({ ...fork, ...outsideUser, changedFiles: tooMany }));
    expect(red.scopeStatus).toBe('fault');
    expect(red.diagnosis).toEqual(
      expect.arrayContaining([expect.stringContaining('FAULT red_max_files')]),
    );
    expect(red.freezePrincipalId).toBeNull();

    // Standing exception can lift red_max_files but never clears the fork spill itself.
    const redStanding = evaluateScopeGate(
      gate({ ...fork, ...outsideUser, changedFiles: tooMany, exceptions: [exception()] }),
    );
    expect(redStanding.scopeStatus).toBe('spill');
    expect(redStanding.diagnosis).toContain('red_max_files cleared by exception');
    expect(redStanding.diagnosis).toContain('SPILL fork PR');

    // A matching pr_override clears red_max_files and the fork spill under current override rules.
    const redOverride = evaluateScopeGate(
      gate({ ...fork, ...outsideUser, changedFiles: tooMany, exceptions: [override(tooMany)] }),
    );
    expect(redOverride.scopeStatus).toBe('ok');
    expect(redOverride.diagnosis).toContain('red_max_files cleared by exception');

    const deleted = [{ path: 'src/keep.ts', status: 'removed' as const }];
    const prot = evaluateScopeGate(gate({ ...fork, ...outsideUser, changedFiles: deleted }));
    expect(prot.scopeStatus).toBe('fault');
    expect(prot.diagnosis).toContain('FAULT protected_deletions');

    const protCleared = evaluateScopeGate(
      gate({
        ...fork,
        ...outsideUser,
        changedFiles: deleted,
        exceptions: [override(deleted, { allow_protected_deletions: true })],
      }),
    );
    expect(protCleared.diagnosis).toContain('protected_deletions cleared by pr_override');

    const frozen = evaluateScopeGate(
      gate({
        ...fork,
        prAuthorGhId: WORKER_GH,
        lastSenderGhId: WORKER_GH,
        principals: [
          principal('own', 'owner', OWNER_GH),
          principal('wrk', 'worker', WORKER_GH, { frozen_at: '2026-12-01T00:00:00Z' }),
        ],
      }),
    );
    expect(frozen.scopeStatus).toBe('fault');
    expect(frozen.freezePrincipalId).toBeNull();
    expect(frozen.diagnosis).toEqual(
      expect.arrayContaining([expect.stringContaining('FAULT principal frozen')]),
    );

    const files = modified('src/a.ts');
    const noWaive = evaluateScopeGate(
      gate({
        ...fork,
        ...outsideUser,
        changedFiles: files,
        constraints: [constraint],
        evidence: [],
        watchTreeShaByConstraint: {},
        exceptions: [override(files)],
      }),
    );
    expect(noWaive.scopeStatus).toBe('ok');
    expect(noWaive.proofStatus).toBe('pending');
    expect(noWaive.conclusion).toBe('failure');

    const waived = evaluateScopeGate(
      gate({
        ...fork,
        ...outsideUser,
        changedFiles: files,
        constraints: [constraint],
        evidence: [],
        watchTreeShaByConstraint: {},
        exceptions: [override(files, { waive_proof: true })],
      }),
    );
    expect(waived.scopeStatus).toBe('ok');
    expect(waived.proofStatus).toBe('verified');
    expect(waived.conclusion).toBe('success');
    expect(waived.diagnosis).toContain('proof waived by pr_override');
  });

  it('keeps identity mismatch, provenance grace, and freeze for in-repo PRs', () => {
    const outsideInRepo = evaluateScopeGate(
      gate({ scope: null, prAuthorGhId: 999, lastSenderGhId: 999 }),
    );
    expect(outsideInRepo.scopeStatus).toBe('fault');
    expect(outsideInRepo.diagnosis).toContain('FAULT SCOPE_IDENTITY_MISMATCH');

    const pending = evaluateScopeGate(
      gate({
        scope: null,
        prAuthorGhId: WORKER_GH,
        lastSenderGhId: WORKER_GH,
        headPushedAt: new Date('2026-12-21T00:00:30Z'),
      }),
    );
    expect(pending.scopeStatus).toBe('fault');
    expect(pending.diagnosis).toContain('provenance pending (60s webhook grace)');
    expect(pending.diagnosis).not.toContain('FAULT missing provenance');

    const missing = evaluateScopeGate(
      gate({
        scope: null,
        prAuthorGhId: WORKER_GH,
        lastSenderGhId: WORKER_GH,
        headPushedAt: new Date('2026-12-20T00:00:00Z'),
      }),
    );
    expect(missing.scopeStatus).toBe('fault');
    expect(missing.diagnosis).toContain('FAULT missing provenance');

    const frozenInRepo = evaluateScopeGate(
      gate({
        scope: null,
        prAuthorGhId: WORKER_GH,
        lastSenderGhId: WORKER_GH,
        principals: [
          principal('own', 'owner', OWNER_GH),
          principal('wrk', 'worker', WORKER_GH, { frozen_at: '2026-12-01T00:00:00Z' }),
        ],
      }),
    );
    expect(frozenInRepo.scopeStatus).toBe('fault');
    expect(frozenInRepo.freezePrincipalId).toBe('wrk');
  });
});
