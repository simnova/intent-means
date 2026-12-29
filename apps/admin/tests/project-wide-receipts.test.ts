import { describe, expect, it } from 'vitest';
import type { PullRequestView, TriggeredConstraint } from '../src/closer-binding.js';
import { storedReceipt } from '../src/closer-binding.js';

const SHA = 'a'.repeat(40);

function pr(): PullRequestView {
  return {
    pr_number: 7,
    head_sha: SHA,
    head_sha_short: SHA.slice(0, 7),
    head_branch: 'feat/x',
    github_repo_id: 99,
    repo_full_name: 'acme/repo',
    evaluation_pending: false,
    amber: false,
    cleared: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: [],
    changed_files: [],
  } as unknown as PullRequestView;
}

function constraint(watchPaths: string[]): TriggeredConstraint {
  return {
    id: 'C-WIDE',
    invariant: 'must hold',
    touched: true,
    surface: 'clinic',
    requires_review_surface: null,
    accepted_kinds: ['walkthrough'],
    watch_paths: watchPaths,
    definition_sha256: 'def-wide',
  } as unknown as TriggeredConstraint;
}

type Receipt = Parameters<typeof storedReceipt>[0][number];

function receipt(overrides: Partial<Receipt> & { id: string }): Receipt {
  return {
    target_type: 'constraint',
    target_id: 'C-WIDE',
    definition_sha256: 'def-wide',
    github_repo_id: null,
    result: 'pass',
    summary: 'ok',
    review_surface: 'clinic',
    environment_tier: null,
    head_sha: null,
    actor_id: 'closer',
    ...overrides,
  } as Receipt;
}

describe('storedReceipt project-wide matching', () => {
  it('project-wide constraint picks matching null/null receipt over newer scoped rows', () => {
    // Newest first: scoped rows (repo only, sha only, both) come before the matching null/null row.
    const receipts: Receipt[] = [
      receipt({ id: 'EV-REPO-ONLY', github_repo_id: 99, head_sha: null }),
      receipt({ id: 'EV-SHA-ONLY', github_repo_id: null, head_sha: SHA }),
      receipt({ id: 'EV-BOTH', github_repo_id: 99, head_sha: SHA }),
      receipt({ id: 'EV-PROJECT-WIDE', github_repo_id: null, head_sha: null }),
    ];

    const selected = storedReceipt(receipts, pr(), constraint([]), SHA);

    expect(selected).not.toBeNull();
    expect(selected?.evidenceId).toBe('EV-PROJECT-WIDE');
    expect(selected?.headSha).toBeNull();
  });

  it('project-wide constraint returns null when only scoped rows exist', () => {
    const receipts: Receipt[] = [
      receipt({ id: 'EV-REPO-ONLY', github_repo_id: 99, head_sha: null }),
      receipt({ id: 'EV-SHA-ONLY', github_repo_id: null, head_sha: SHA }),
      receipt({ id: 'EV-BOTH', github_repo_id: 99, head_sha: SHA }),
    ];

    const selected = storedReceipt(receipts, pr(), constraint([]), SHA);

    expect(selected).toBeNull();
  });

  it('watched constraint ignores null/null rows', () => {
    const receipts: Receipt[] = [
      receipt({ id: 'EV-PROJECT-WIDE', github_repo_id: null, head_sha: null }),
      receipt({ id: 'EV-SCOPED', github_repo_id: 99, head_sha: SHA }),
    ];

    const selected = storedReceipt(receipts, pr(), constraint(['apps/admin/']), SHA);

    expect(selected).not.toBeNull();
    expect(selected?.evidenceId).toBe('EV-SCOPED');
    expect(selected?.headSha).toBe(SHA);
  });
});
