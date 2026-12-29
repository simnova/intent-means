import { describe, expect, it } from 'vitest';
import type { ConsoleState } from '../src/api';
import { storedReceipt } from '../src/closer-binding';

type Receipt = ConsoleState['receipts'][number];
type PullRequest = ConsoleState['pull_requests'][number];
type Constraint = PullRequest['triggered_constraints'][number];

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_PREFIX_SHARED = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab';

function pr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    pr_number: 7,
    head_sha: SHA,
    head_sha_short: SHA.slice(0, 7),
    head_branch: 'feat/test',
    github_repo_id: 42,
    repo_full_name: 'acme/repo',
    evaluation_pending: false,
    amber: false,
    cleared: false,
    human_verdict_attached: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: [],
    changed_files: [],
    ...overrides,
  } as PullRequest;
}

function constraint(overrides: Partial<Constraint> = {}): Constraint {
  return {
    id: 'C-ONE',
    invariant: 'must hold',
    touched: true,
    surface: 'clinic',
    requires_review_surface: null,
    accepted_kinds: ['walkthrough'],
    watch_paths: ['src/'],
    definition_sha256: 'def-c-one',
    ...overrides,
  } as Constraint;
}

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: 'ev-default',
    target_type: 'constraint',
    target_id: 'C-ONE',
    definition_sha256: 'def-c-one',
    github_repo_id: 42,
    result: 'pass',
    summary: 'ok',
    review_surface: 'clinic',
    environment_tier: null,
    head_sha: SHA,
    actor_id: 'human-1',
    ...overrides,
  } as Receipt;
}

describe('storedReceipt', () => {
  it('skips an info row and lets a newer matching fail supersede an older pass (newest first)', () => {
    const receipts: Receipt[] = [
      receipt({ id: 'ev-info', result: 'info' }),
      receipt({ id: 'ev-fail', result: 'fail', summary: 'newer fail' }),
      receipt({ id: 'ev-pass', result: 'pass', summary: 'older pass' }),
    ];

    expect(storedReceipt(receipts, pr(), constraint(), SHA)).toEqual({
      evidenceId: 'ev-fail',
      result: 'fail',
      summary: 'newer fail',
      reviewSurface: 'clinic',
      environmentTier: null,
      headSha: SHA,
    });
  });

  it('rejects project-wide rows with either repo or SHA populated', () => {
    const projectWide = constraint({ watch_paths: [] });
    const receipts: Receipt[] = [
      receipt({ id: 'ev-repo-populated', github_repo_id: 42, head_sha: null }),
      receipt({ id: 'ev-sha-populated', github_repo_id: null, head_sha: SHA }),
    ];

    expect(storedReceipt(receipts, pr(), projectWide, SHA)).toBeNull();
  });

  it('accepts only matching null/null scope for project-wide constraints and preserves null headSha', () => {
    const projectWide = constraint({ watch_paths: [] });
    const receipts: Receipt[] = [
      receipt({
        id: 'ev-project-wide',
        github_repo_id: null,
        head_sha: null,
        result: 'pass',
        summary: 'project-wide verdict',
      }),
    ];

    expect(storedReceipt(receipts, pr(), projectWide, SHA)).toEqual({
      evidenceId: 'ev-project-wide',
      result: 'pass',
      summary: 'project-wide verdict',
      reviewSurface: 'clinic',
      environmentTier: null,
      headSha: null,
    });
  });

  it('rejects a null/null receipt and a different full SHA sharing the prefix for watched paths', () => {
    const watched = constraint({ watch_paths: ['src/'] });
    const receipts: Receipt[] = [
      receipt({ id: 'ev-null-scope', github_repo_id: null, head_sha: null }),
      receipt({
        id: 'ev-shared-prefix',
        github_repo_id: 42,
        head_sha: SHA_PREFIX_SHARED,
      }),
    ];

    expect(storedReceipt(receipts, pr(), watched, SHA)).toBeNull();
  });
});
