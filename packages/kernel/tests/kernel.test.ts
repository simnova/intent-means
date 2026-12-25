import { describe, expect, it } from 'vitest';
import { blastRadius } from './blast-radius';
import { buildCapsule } from './capsule';
import { parseImCommand } from './im-commands';
import { constraintDefinitionSha256, outcomeDefinitionSha256 } from './intent';
import { graphqlExpression, type PathTreeLookup, pathTreeSha } from './path-tree-sha';
import { globMatch, normalizePrefix, pathMatchesPrefix, stripTrailingSlash } from './paths';
import {
  evaluateMergeGroupGate,
  evaluateScopeGate,
  filesFingerprintSha256,
  type ScopeGateInput,
} from './scope-gate';
import { DEFAULT_PROFILE, type DecisionRecord, type HardConstraint, type Outcome } from './types';

const outcome: Outcome = {
  id: 'O-1',
  definition_sha256: 'abc',
  observable: 'Users can sign in',
  proof: 'Manual login works',
  watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
  status: 'active',
};

const constraint: HardConstraint = {
  id: 'C-1',
  definition_sha256: 'def',
  invariant: 'Auth stays green',
  watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
  surface: 'owner_review',
  blocks_merge: true,
  status: 'active',
};

describe('path rules', () => {
  it('matches prefixes on segment boundaries only', () => {
    expect(pathMatchesPrefix('packages/auth/login.ts', 'packages/auth/')).toBe(true);
    expect(pathMatchesPrefix('packages/authz/login.ts', 'packages/auth/')).toBe(false);
    expect(pathMatchesPrefix('README.md', '')).toBe(true);
    expect(pathMatchesPrefix('src/index.ts', 'src/index.ts')).toBe(true);
  });

  it('strips trailing slashes and matches globs', () => {
    expect(stripTrailingSlash('packages/auth/')).toBe('packages/auth');
    expect(stripTrailingSlash('')).toBe('');
    expect(globMatch('packages/auth/src/index.ts', 'packages/**')).toBe(true);
    expect(globMatch('tools/run.ts', 'packages/**')).toBe(false);
  });

  it('H10: slash-less watch paths match subtree', () => {
    expect(pathMatchesPrefix('packages/auth/a.ts', 'packages/auth')).toBe(true);
    expect(pathMatchesPrefix('packages/auth', 'packages/auth')).toBe(true);
  });

  it('H10: globs rejected in normalizePrefix', () => {
    expect(() => normalizePrefix('packages/*')).toThrow();
    expect(() => normalizePrefix('packages/**')).toThrow();
  });
});

describe('definition hashes', () => {
  it('excludes status and sorts watch_paths', () => {
    const a = outcomeDefinitionSha256({
      id: 'O-1',
      observable: 'x',
      proof: 'y',
      watch_paths: [
        { github_repo_id: 2, prefix: 'b/' },
        { github_repo_id: 1, prefix: 'a/' },
      ],
    });
    const b = outcomeDefinitionSha256({
      id: 'O-1',
      observable: 'x',
      proof: 'y',
      watch_paths: [
        { github_repo_id: 1, prefix: 'a/' },
        { github_repo_id: 2, prefix: 'b/' },
      ],
    });
    expect(a).toBe(b);
    const constraintHash = constraintDefinitionSha256({
      id: 'C-1',
      invariant: 'keep',
      watch_paths: [{ github_repo_id: 1, prefix: 'src/' }],
      surface: null,
      blocks_merge: false,
    });
    expect(constraintHash).toHaveLength(64);
  });
});

describe('path_tree_sha', () => {
  const lookup: PathTreeLookup = {
    async getCommitTreeOid() {
      return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    },
    async getObject(_repo, expression) {
      if (expression.endsWith(':packages/auth')) {
        return { oid: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', typename: 'Tree' };
      }
      if (expression.endsWith(':missing')) {
        return null;
      }
      return { oid: 'cccccccccccccccccccccccccccccccccccccccc', typename: 'Blob' };
    },
  };

  it('filters by repo, strips trailing slash, and hashes root via commit tree', async () => {
    const result = await pathTreeSha(
      11,
      'ddddddd',
      [
        { github_repo_id: 99, prefix: 'other/' },
        { github_repo_id: 11, prefix: 'packages/auth/' },
        { github_repo_id: 11, prefix: '' },
      ],
      lookup,
    );
    expect(result.prefixes).toEqual(['', 'packages/auth/']);
    expect(result.allMissing).toBe(false);
    expect(result.sha).toHaveLength(64);
  });

  it('marks all-MISSING and rejects malformed expressions', async () => {
    const missing = await pathTreeSha(
      11,
      'ddddddd',
      [{ github_repo_id: 11, prefix: 'missing' }],
      lookup,
    );
    expect(missing.allMissing).toBe(true);
    expect(() => graphqlExpression('ddddddd', 'bad:path')).toThrow(/Malformed/);
    await expect(
      pathTreeSha(11, 'not-a-sha', [{ github_repo_id: 11, prefix: '' }], lookup),
    ).rejects.toThrow(/Malformed head_sha/);
    await expect(
      pathTreeSha(11, '../evil', [{ github_repo_id: 11, prefix: '' }], lookup),
    ).rejects.toThrow(/Malformed head_sha/);
    const failing: PathTreeLookup = {
      async getCommitTreeOid() {
        throw new Error('graphql down');
      },
      async getObject() {
        throw new Error('graphql syntax');
      },
    };
    await expect(
      pathTreeSha(11, 'ddddddd', [{ github_repo_id: 11, prefix: 'src/' }], failing),
    ).rejects.toThrow(/failed closed/);
  });
});

describe('capsule and blast radius', () => {
  it('returns path-matched outcomes first and caps arrays', () => {
    const capsule = buildCapsule({
      request: { github_repo_id: 11, paths: ['packages/auth/login.ts'] },
      intent: {
        version: 1,
        purpose: 'Ship auth',
        end_state: 'Users sign in',
        outcomes: [outcome, { ...outcome, id: 'O-2', watch_paths: undefined }],
        constraints: [constraint],
        forbidden: ['no secrets'],
        unlocked: ['spike auth'],
      },
      exceptions: [],
      branchScopes: [
        {
          github_repo_id: 11,
          branch: 'feat-auth',
          holder_id: 'wrk_1',
          outcome_id: 'O-1',
          paths: ['packages/auth/'],
        },
      ],
    });
    expect(capsule.outcomes[0]?.id).toBe('O-1');
    expect(capsule.constraints).toHaveLength(1);
    expect(capsule.etag.startsWith('sha256:')).toBe(true);
    expect(capsule.truncated).toBe(false);
    expect(capsule.repos).toEqual([]);
  });

  it('includes default-branch protection and advisory CI health on capsule repos', () => {
    const capsule = buildCapsule({
      request: { github_repo_id: 11 },
      intent: {
        version: 1,
        purpose: 'Ship auth',
        end_state: 'Users sign in',
        outcomes: [outcome],
        constraints: [constraint],
        forbidden: [],
        unlocked: [],
      },
      exceptions: [],
      branchScopes: [],
      repos: [
        {
          github_repo_id: 11,
          repo_full_name: 'simnova/demo',
          default_branch: 'main',
          enforcement_status: 'notify_only',
          default_branch_protection: {
            status: 'unprotected',
            checked_at: '2026-12-21T00:00:00.000Z',
          },
          default_branch_ci: {
            status: 'red',
            last_green_sha: null,
            last_checked_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            consecutive_red_count: 2,
            failing_checks: [{ name: 'CI', url: 'https://example.test/ci' }],
            updated_at: '2026-12-21T00:00:00.000Z',
          },
        },
      ],
    });
    expect(capsule.repos[0]?.default_branch_protection.status).toBe('unprotected');
    expect(capsule.repos[0]?.default_branch_ci.status).toBe('red');
    expect(capsule.repos[0]?.default_branch_ci.consecutive_red_count).toBe(2);
  });

  it('computes blast radius across outcomes, constraints, and scopes', () => {
    const radius = blastRadius({
      githubRepoId: 11,
      paths: ['packages/auth/login.ts'],
      outcomes: [outcome],
      constraints: [constraint],
      branchScopes: [
        {
          github_repo_id: 11,
          branch: 'feat-auth',
          holder_id: 'wrk_1',
          outcome_id: 'O-1',
          paths: ['packages/auth/'],
        },
      ],
    });
    expect(radius.outcomes.map((item) => item.id)).toEqual(['O-1']);
    expect(radius.constraints.map((item) => item.id)).toEqual(['C-1']);
    expect(radius.branch_scopes).toHaveLength(1);
  });
});

function baseGate(overrides: Partial<ScopeGateInput> = {}): ScopeGateInput {
  return {
    enforcementStatus: 'notify_only',
    defaultBranch: 'main',
    baseBranch: 'main',
    githubRepoId: 11,
    headRepoId: 11,
    changedFiles: [{ path: 'packages/auth/login.ts', status: 'modified' }],
    profile: {
      ...DEFAULT_PROFILE,
      surfaces: [
        { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
      ],
      scope_gate: {
        ...DEFAULT_PROFILE.scope_gate,
        path_groups: ['packages/**'],
        amber_max_files: 2,
        amber_max_path_groups: 1,
        red_max_files: 5,
        protected_deletions: ['packages/auth/index.ts'],
      },
    },
    scope: {
      holder_id: 'wrk_1',
      holder_github_user_id: 42,
      outcome_id: 'O-1',
      paths: ['packages/auth/'],
    },
    principals: [
      {
        id: 'own_1',
        role: 'owner',
        github_user_id: 1,
        frozen_at: null,
        unfrozen_at: null,
        revoked_at: null,
      },
      {
        id: 'wrk_1',
        role: 'worker',
        github_user_id: 42,
        frozen_at: null,
        unfrozen_at: null,
        revoked_at: null,
      },
    ],
    prAuthorGhId: 42,
    lastSenderGhId: 42,
    exceptions: [],
    outcomes: [outcome],
    constraints: [constraint],
    evidence: [],
    watchTreeShaByConstraint: { 'C-1': 'tree-1' },
    now: new Date('2026-12-21T00:00:00Z'),
    headPushedAt: new Date('2026-12-20T00:00:00Z'),
    ...overrides,
  };
}

describe('scope gate notify-only', () => {
  it('returns green ok+pending diagnosis with success conclusion', () => {
    const result = evaluateScopeGate(baseGate());
    expect(result.scopeStatus).toBe('ok');
    expect(result.proofStatus).toBe('pending');
    expect(result.conclusion).toBe('success');
  });

  it('returns amber spill when files exceed amber budget', () => {
    const result = evaluateScopeGate(
      baseGate({
        changedFiles: [
          { path: 'packages/auth/a.ts', status: 'modified' },
          { path: 'packages/auth/b.ts', status: 'modified' },
          { path: 'packages/auth/c.ts', status: 'modified' },
        ],
      }),
    );
    expect(result.scopeStatus).toBe('spill');
    expect(result.conclusion).toBe('success');
  });

  it('returns red fault for protected deletions and identity mismatch', () => {
    const deleted = evaluateScopeGate(
      baseGate({
        changedFiles: [{ path: 'packages/auth/index.ts', status: 'removed' }],
      }),
    );
    expect(deleted.scopeStatus).toBe('fault');
    expect(deleted.conclusion).toBe('success');

    const mismatch = evaluateScopeGate(baseGate({ lastSenderGhId: 99 }));
    expect(mismatch.scopeStatus).toBe('fault');
    expect(mismatch.diagnosis.join(' ')).toMatch(/SCOPE_IDENTITY_MISMATCH/);
  });

  it('verifies proof when a matching real_surface_verdict pass exists', () => {
    const result = evaluateScopeGate(
      baseGate({
        evidence: [
          {
            target_type: 'constraint',
            target_id: 'C-1',
            definition_sha256: 'def',
            github_repo_id: 11,
            head_sha: 'abc',
            watch_tree_sha: 'tree-1',
            tier: 'real_surface_verdict',
            kind: 'owner_review',
            result: 'pass',
            seq: 1,
          },
        ],
      }),
    );
    expect(result.proofStatus).toBe('verified');
    expect(result.scopeStatus).toBe('ok');
  });
});

const certifiedDecision: DecisionRecord = {
  id: 'D-4',
  outcome_id: 'O-1',
  surface: 'owner_review',
  constraint_ids: ['C-1'],
  status: 'certified',
  question: 'Which hair model?',
  budget: { max_rounds: 6 },
  contenders: [
    {
      id: 'D-4:opt-1',
      label: 'A',
      github_repo_id: 11,
      ref: 'opt-1',
      ref_verified: true,
    },
    {
      id: 'D-4:opt-2',
      label: 'B',
      github_repo_id: 11,
      ref: 'opt-2',
      ref_verified: true,
    },
  ],
  provisional_contender_id: null,
  verdict: {
    winner_id: 'D-4:opt-2',
    github_repo_id: 11,
    head_sha: 'abc',
    certified_tree_sha: 'tree-decision',
    result: 'pass',
    rationale: 'winner',
    assumptions: [],
    tier: 'real_surface_verdict',
    actor_id: 'own_1',
    at: '2026-12-21T00:00:00Z',
  },
  triggers: [],
  supersedes_id: null,
  external_ref: null,
  version: 3,
};

describe('scope gate enforced M1', () => {
  it('blocks default-branch spill and pending proof when enforced', () => {
    const pending = evaluateScopeGate(baseGate({ enforcementStatus: 'enforced' }));
    expect(pending.conclusion).toBe('failure');
    const spill = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        changedFiles: [
          { path: 'packages/auth/a.ts', status: 'modified' },
          { path: 'packages/auth/b.ts', status: 'modified' },
          { path: 'packages/auth/c.ts', status: 'modified' },
        ],
      }),
    );
    expect(spill.scopeStatus).toBe('spill');
    expect(spill.conclusion).toBe('failure');
  });

  it('keeps feature-branch checks advisory even when enforced', () => {
    const result = evaluateScopeGate(
      baseGate({ enforcementStatus: 'enforced', baseBranch: 'feat-auth' }),
    );
    expect(result.conclusion).toBe('success');
  });

  it('freezes worker-caused faults and honors unfrozen_at', () => {
    const fault = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        changedFiles: [{ path: 'packages/auth/index.ts', status: 'removed' }],
      }),
    );
    expect(fault.scopeStatus).toBe('fault');
    expect(fault.freezePrincipalId).toBe('wrk_1');

    const skipped = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        changedFiles: [{ path: 'packages/auth/index.ts', status: 'removed' }],
        principals: [
          {
            id: 'own_1',
            role: 'owner',
            github_user_id: 1,
            frozen_at: null,
            unfrozen_at: null,
            revoked_at: null,
          },
          {
            id: 'wrk_1',
            role: 'worker',
            github_user_id: 42,
            frozen_at: null,
            unfrozen_at: '2026-12-21T00:00:00Z',
            revoked_at: null,
          },
        ],
        headPushedAt: new Date('2026-12-20T00:00:00Z'),
      }),
    );
    expect(skipped.freezePrincipalId).toBeNull();
    expect(skipped.unattributedFault).toBe(true);
  });

  it('matches pr_override by fingerprint and never lets standing exceptions waive proof', () => {
    const files = [{ path: 'packages/auth/index.ts', status: 'removed' as const }];
    const fingerprint = filesFingerprintSha256(files);
    const headSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const promoted = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        prNumber: 7,
        headSha,
        filesFingerprintSha256: fingerprint,
        changedFiles: files,
        exceptions: [
          {
            id: 'exc_1',
            github_repo_id: 11,
            scope_type: 'pr_override',
            scope_value: { pr_number: 7, files_fingerprint_sha256: fingerprint, head_sha: headSha },
            allow_protected_deletions: true,
            waive_proof: true,
            expires_at: '2026-12-22T00:00:00Z',
            revoked_at: null,
          },
        ],
      }),
    );
    expect(promoted.scopeStatus).toBe('ok');
    expect(promoted.proofStatus).toBe('verified');

    const standing = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        exceptions: [
          {
            id: 'exc_2',
            github_repo_id: 11,
            scope_type: 'paths',
            scope_value: { paths: ['packages/auth/'] },
            allow_protected_deletions: false,
            waive_proof: false,
            expires_at: '2026-12-22T00:00:00Z',
            revoked_at: null,
          },
        ],
      }),
    );
    expect(standing.proofStatus).toBe('pending');
  });

  it('gates Decisions by outcome and overlapping paths even without decision_id', () => {
    const losing = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        headBranch: 'opt-1',
        headSha: 'aaa',
        decisions: [certifiedDecision],
        decisionTreeShaById: { 'D-4': 'tree-decision' },
        evidence: [
          {
            target_type: 'constraint',
            target_id: 'C-1',
            definition_sha256: 'def',
            github_repo_id: 11,
            head_sha: 'abc',
            watch_tree_sha: 'tree-1',
            tier: 'real_surface_verdict',
            kind: 'owner_review',
            result: 'pass',
            seq: 1,
          },
        ],
      }),
    );
    expect(losing.scopeStatus).toBe('fault');
    expect(losing.freezePrincipalId).toBeNull();

    const drifted = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        headBranch: 'opt-2',
        headSha: 'bbb',
        decisions: [certifiedDecision],
        decisionTreeShaById: { 'D-4': 'tree-drifted' },
        evidence: [
          {
            target_type: 'constraint',
            target_id: 'C-1',
            definition_sha256: 'def',
            github_repo_id: 11,
            head_sha: 'abc',
            watch_tree_sha: 'tree-1',
            tier: 'real_surface_verdict',
            kind: 'owner_review',
            result: 'pass',
            seq: 1,
          },
        ],
      }),
    );
    expect(drifted.proofStatus).toBe('pending');
    expect(drifted.diagnosis.join(' ')).toMatch(/CONTENDER_DRIFTED/);
  });

  it('evaluates merge_group proof without constituent_prs', () => {
    const result = evaluateMergeGroupGate({
      enforcementStatus: 'enforced',
      githubRepoId: 11,
      headSha: 'mergegroupsha',
      changedFiles: [{ path: 'packages/auth/login.ts', status: 'modified' }],
      profile: baseGate().profile,
      constraints: [constraint],
      evidence: [],
      watchTreeShaByConstraint: { 'C-1': 'tree-1' },
      decisions: [],
      decisionTreeShaById: {},
      outcomes: [outcome],
    });
    expect(result.proofStatus).toBe('pending');
    expect(result.conclusion).toBe('failure');
  });
});

describe('im command parser', () => {
  it('parses M1 slash-commands and quoted tails', () => {
    expect(parseImCommand("/im verdict C-1 pass sha:abcdef1 'looks good'")).toMatchObject({
      type: 'verdict',
      targetId: 'C-1',
      result: 'pass',
      sha: 'abcdef1',
    });
    expect(parseImCommand("/im except 48h paths:'' 'streaming prototype'")).toMatchObject({
      type: 'except',
      ttlHours: 48,
      paths: [''],
    });
    expect(
      parseImCommand("/im promote sha:abcdef1 allow_protected_deletions waive_proof 'ship it'"),
    ).toMatchObject({
      type: 'promote',
      allowProtectedDeletions: true,
      waiveProof: true,
    });
    expect(parseImCommand("/im unfreeze principal:wrk_1 'budget reset'")).toMatchObject({
      type: 'unfreeze',
      principalId: 'wrk_1',
    });
  });
});

describe('group1 H3 override hardening', () => {
  it('rejects pr_override missing head_sha', () => {
    const files = [{ path: 'packages/auth/index.ts', status: 'removed' as const }];
    const fingerprint = filesFingerprintSha256(files);
    const result = evaluateScopeGate(
      baseGate({
        enforcementStatus: 'enforced',
        prNumber: 7,
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        filesFingerprintSha256: fingerprint,
        changedFiles: files,
        exceptions: [
          {
            id: 'exc_missing',
            github_repo_id: 11,
            scope_type: 'pr_override',
            scope_value: { pr_number: 7, files_fingerprint_sha256: fingerprint },
            allow_protected_deletions: true,
            waive_proof: true,
            expires_at: '2026-12-22T00:00:00Z',
            revoked_at: null,
          },
        ],
      }),
    );
    expect(result.scopeStatus).not.toBe('ok');
  });
});
