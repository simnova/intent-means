import { describe, expect, it } from 'vitest';
import { blastRadius } from './blast-radius';
import { buildCapsule } from './capsule';
import { constraintDefinitionSha256, outcomeDefinitionSha256 } from './intent';
import { graphqlExpression, type PathTreeLookup, pathTreeSha } from './path-tree-sha';
import { globMatch, pathMatchesPrefix, stripTrailingSlash } from './paths';
import { evaluateScopeGate, type ScopeGateInput } from './scope-gate';
import { DEFAULT_PROFILE, type HardConstraint, type Outcome } from './types';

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
