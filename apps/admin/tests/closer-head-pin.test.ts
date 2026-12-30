import { beforeEach, describe, expect, it } from 'vitest';
import { type PullRequestView, pinReviewedHead, reviewedHead } from '../src/closer-binding.js';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function pr(repo: number, number: number, head: string): PullRequestView {
  return { github_repo_id: repo, pr_number: number, head_sha: head } as PullRequestView;
}

describe('closer head pin', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('pins A, then reports stale with A preserved when head advances to B', () => {
    const scope = pr(10, 7, SHA_A);
    pinReviewedHead('proj-1', scope, SHA_A);

    const moved = reviewedHead('proj-1', pr(10, 7, SHA_B));
    expect(moved).toEqual({ pinned: SHA_A, current: SHA_B, stale: true });
  });

  it('isolates pins by project ID while repo and PR stay the same', () => {
    pinReviewedHead('proj-1', pr(10, 7, SHA_A), SHA_A);

    const otherProject = reviewedHead('proj-2', pr(10, 7, SHA_B));
    expect(otherProject).toEqual({ pinned: SHA_B, current: SHA_B, stale: false });

    const original = reviewedHead('proj-1', pr(10, 7, SHA_B));
    expect(original.pinned).toBe(SHA_A);
  });

  it('isolates pins by repo ID while project and PR stay the same', () => {
    pinReviewedHead('proj-1', pr(10, 7, SHA_A), SHA_A);

    const otherRepo = reviewedHead('proj-1', pr(99, 7, SHA_B));
    expect(otherRepo).toEqual({ pinned: SHA_B, current: SHA_B, stale: false });

    const original = reviewedHead('proj-1', pr(10, 7, SHA_B));
    expect(original.pinned).toBe(SHA_A);
  });

  it('isolates pins by PR number while project and repo stay the same', () => {
    pinReviewedHead('proj-1', pr(10, 7, SHA_A), SHA_A);

    const otherPr = reviewedHead('proj-1', pr(10, 8, SHA_B));
    expect(otherPr).toEqual({ pinned: SHA_B, current: SHA_B, stale: false });

    const original = reviewedHead('proj-1', pr(10, 7, SHA_B));
    expect(original.pinned).toBe(SHA_A);
  });

  it('does not overwrite a pinned SHA with an invalid write', () => {
    pinReviewedHead('proj-1', pr(10, 7, SHA_A), SHA_A);

    pinReviewedHead('proj-1', pr(10, 7, SHA_A), 'not-a-sha');
    pinReviewedHead('proj-1', pr(10, 7, SHA_A), '');
    pinReviewedHead('proj-1', pr(10, 7, SHA_A), 'abc'); // too short
    pinReviewedHead('proj-1', pr(10, 7, SHA_A), 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'); // non-hex

    const state = reviewedHead('proj-1', pr(10, 7, SHA_B));
    expect(state).toEqual({ pinned: SHA_A, current: SHA_B, stale: true });
  });

  it('falls back to current when the stored value is malformed', () => {
    sessionStorage.setItem('im-reviewed-sha:proj-1:10:7', 'garbage-not-a-sha');

    const state = reviewedHead('proj-1', pr(10, 7, SHA_B));
    expect(state).toEqual({ pinned: SHA_B, current: SHA_B, stale: false });
  });
});
