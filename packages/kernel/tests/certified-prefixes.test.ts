import {
  type DecisionVerdict,
  type HardConstraint,
  verdictCertifiedPrefixes,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const REPO = 11;
const constraint: HardConstraint = {
  id: 'C-1',
  definition_sha256: 'c-sha',
  invariant: 'holds',
  watch_paths: [{ github_repo_id: REPO, prefix: 'src/' }],
  surface: 'review',
  blocks_merge: true,
  status: 'active',
};

function verdict(patch: Partial<DecisionVerdict> = {}): DecisionVerdict {
  return {
    winner_id: 'D-1:opt-2',
    github_repo_id: REPO,
    certified_tree_sha: 'tree',
    result: 'pass',
    rationale: 'better',
    assumptions: [],
    tier: 'real_surface_verdict',
    actor_id: 'own',
    at: '2026-12-20T00:00:00Z',
    ...patch,
  };
}

function prefixes(patch: Partial<DecisionVerdict>, constraintIds = ['C-1'], repo = REPO) {
  return verdictCertifiedPrefixes(
    { constraint_ids: constraintIds, verdict: verdict(patch) },
    [constraint],
    repo,
  );
}

describe('verdictCertifiedPrefixes', () => {
  it('uses the recorded prefixes even when the constraints now say otherwise', () => {
    expect(prefixes({ certified_prefixes: ['lib/', 'app/'] })).toEqual([
      { github_repo_id: REPO, prefix: 'lib/' },
      { github_repo_id: REPO, prefix: 'app/' },
    ]);
  });

  it('keeps a recorded empty list instead of re-deriving it', () => {
    expect(prefixes({ certified_prefixes: [] })).toEqual([]);
  });

  it('never applies recorded prefixes to another repo', () => {
    expect(prefixes({ certified_prefixes: ['lib/'] }, ['C-1'], 99)).toEqual([]);
  });

  it('derives from constraints for older verdicts, and is null when they have no paths', () => {
    expect(prefixes({})).toEqual([{ github_repo_id: REPO, prefix: 'src/' }]);
    expect(prefixes({}, [])).toBeNull();
  });
});
