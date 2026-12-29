import { describe, expect, it } from 'vitest';
import { type PullRequestView, pullRequestSearch, selectPullRequest } from '../src/closer-binding';

function pr(repo: number, number: number): PullRequestView {
  return {
    pr_number: number,
    head_sha: 'a'.repeat(40),
    head_sha_short: 'aaaaaaa',
    head_branch: `feat/${number}`,
    github_repo_id: repo,
    repo_full_name: `acme/repo-${repo}`,
    evaluation_pending: false,
    amber: false,
    cleared: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: [],
    changed_files: [],
  } as unknown as PullRequestView;
}

describe('selectPullRequest', () => {
  it('round-trips a valid explicit selection', () => {
    const selected = pr(2, 7);
    const state = { pull_requests: [pr(1, 7), selected] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, pullRequestSearch(selected))).toBe(selected);
  });

  it('selects the matching PR when two repositories share a PR number', () => {
    const repo1 = pr(1, 7);
    const repo2 = pr(2, 7);
    const state = { pull_requests: [repo1, repo2] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, '?repo=1&pr=7')).toBe(repo1);
    expect(selectPullRequest(state as never, '?repo=2&pr=7')).toBe(repo2);
  });

  it('selects the sole open PR when no explicit selection is present', () => {
    const only = pr(9, 3);
    const state = { pull_requests: [only] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, '')).toBe(only);
    expect(selectPullRequest(state as never, '?')).toBe(only);
  });

  it('returns null when no explicit selection is present and multiple PRs are open', () => {
    const state = { pull_requests: [pr(1, 7), pr(2, 7)] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, '')).toBeNull();
  });

  it('rejects a repeated repo parameter, even with a sole open PR', () => {
    const only = pr(1, 7);
    const state = { pull_requests: [only] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, '?repo=1&repo=2&pr=7')).toBeNull();
    expect(selectPullRequest(state as never, '?pr=7&repo=1&repo=2')).toBeNull();
  });

  it('rejects a repeated pr parameter, even with a sole open PR', () => {
    const only = pr(1, 7);
    const state = { pull_requests: [only] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, '?repo=1&pr=7&pr=8')).toBeNull();
    expect(selectPullRequest(state as never, '?pr=7&pr=8&repo=1')).toBeNull();
  });

  it('rejects when repo or pr is missing from an explicit selection', () => {
    const only = pr(1, 7);
    const state = { pull_requests: [only] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, '?repo=1')).toBeNull();
    expect(selectPullRequest(state as never, '?pr=7')).toBeNull();
  });

  it('returns null for an explicit selection that does not match an open PR', () => {
    const state = { pull_requests: [pr(1, 7)] } as { pull_requests: PullRequestView[] };

    expect(selectPullRequest(state as never, '?repo=2&pr=7')).toBeNull();
  });
});
