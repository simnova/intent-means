import {
  type ChangedFile,
  DEFAULT_PROFILE,
  type DomainProfile,
  evaluateScopeGate,
  filesFingerprintSha256,
  type Outcome,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

type GateInput = Parameters<typeof evaluateScopeGate>[0];
type GateException = GateInput['exceptions'][number];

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
  watch_paths: [{ github_repo_id: REPO, prefix: 'deps/' }],
  status: 'active',
};

const profile: DomainProfile = {
  ...DEFAULT_PROFILE,
  provenance_policy: { allowlisted_bots: [{ github_user_id: BOT_GH, outcome_id: 'O-1' }] },
};

function principal(
  id: string,
  role: GateInput['principals'][number]['role'],
  githubUserId: number,
): GateInput['principals'][number] {
  return {
    id,
    role,
    github_user_id: githubUserId,
    frozen_at: null,
    unfrozen_at: null,
    revoked_at: null,
  };
}

function modified(...paths: string[]): ChangedFile[] {
  return paths.map((path) => ({ path, status: 'modified' }));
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

function gate(patch: Partial<GateInput> = {}): GateInput {
  return {
    enforcementStatus: 'enforced',
    defaultBranch: 'main',
    baseBranch: 'main',
    githubRepoId: REPO,
    headRepoId: REPO,
    prNumber: 5,
    headSha: HEAD,
    headBranch: 'dependabot/x',
    changedFiles: modified('secrets/x.ts'),
    profile,
    scope: null,
    principals: [principal('own', 'owner', OWNER_GH), principal('wrk', 'worker', WORKER_GH)],
    prAuthorGhId: BOT_GH,
    lastSenderGhId: BOT_GH,
    exceptions: [],
    outcomes: [outcome],
    constraints: [],
    evidence: [],
    watchTreeShaByConstraint: {},
    now: NOW,
    headPushedAt: new Date('2026-12-20T00:00:00Z'),
    ...patch,
  };
}

describe('evaluateScopeGate bot bound outcome', () => {
  it('faults when the allowlisted bot outcome is retired', () => {
    const result = evaluateScopeGate(gate({ outcomes: [{ ...outcome, status: 'retired' }] }));
    expect(result).toMatchObject({
      scopeStatus: 'fault',
      conclusion: 'failure',
      freezePrincipalId: null,
      unattributedFault: false,
    });
    expect(result.diagnosis).toContain('FAULT bound outcome inactive');
  });

  it('faults when the allowlisted bot outcome is missing', () => {
    const result = evaluateScopeGate(gate({ outcomes: [] }));
    expect(result).toMatchObject({
      scopeStatus: 'fault',
      conclusion: 'failure',
      freezePrincipalId: null,
      unattributedFault: false,
    });
    expect(result.diagnosis).toContain('FAULT bound outcome inactive');
  });

  it('does not let a standing exception or a pr_override clear it', () => {
    const files = modified('secrets/x.ts');
    const retired = { outcomes: [{ ...outcome, status: 'retired' as const }] };
    const withStanding = evaluateScopeGate(gate({ ...retired, exceptions: [exception()] }));
    expect(withStanding).toMatchObject({
      scopeStatus: 'fault',
      conclusion: 'failure',
      freezePrincipalId: null,
    });
    expect(withStanding.diagnosis).toContain('FAULT bound outcome inactive');

    const withOverride = evaluateScopeGate(
      gate({ ...retired, changedFiles: files, exceptions: [override(files)] }),
    );
    expect(withOverride).toMatchObject({
      scopeStatus: 'fault',
      conclusion: 'failure',
      freezePrincipalId: null,
    });
    expect(withOverride.diagnosis).toContain('FAULT bound outcome inactive');
  });

  it('keeps an active bot outcome unchanged', () => {
    expect(evaluateScopeGate(gate({ changedFiles: modified('deps/a.ts') }))).toMatchObject({
      scopeStatus: 'ok',
      conclusion: 'success',
      outcomeId: 'O-1',
    });

    const spilled = evaluateScopeGate(gate({ changedFiles: modified('secrets/x.ts') }));
    expect(spilled).toMatchObject({ scopeStatus: 'spill', conclusion: 'failure' });
    expect(spilled.diagnosis).toContain('SPILL outside bot outcome watch_paths');
  });

  it('leaves owner-authored PRs unaffected and keeps notify_only successful', () => {
    const ownerPr = evaluateScopeGate(
      gate({
        prAuthorGhId: OWNER_GH,
        lastSenderGhId: OWNER_GH,
        outcomes: [{ ...outcome, status: 'retired' }],
      }),
    );
    expect(ownerPr).toMatchObject({
      scopeStatus: 'ok',
      conclusion: 'success',
      freezePrincipalId: null,
    });
    expect(ownerPr.diagnosis).not.toContain('FAULT bound outcome inactive');

    const notifyOnly = evaluateScopeGate(gate({ enforcementStatus: 'notify_only', outcomes: [] }));
    expect(notifyOnly).toMatchObject({
      scopeStatus: 'fault',
      conclusion: 'success',
      freezePrincipalId: null,
    });
    expect(notifyOnly.diagnosis).toContain('FAULT bound outcome inactive');
  });
});
