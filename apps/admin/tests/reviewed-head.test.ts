import { describe, expect, it } from 'vitest';
import { pinReviewedHead, reviewedHead } from '../src/closer-binding.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

function pr(overrides: { github_repo_id: number; pr_number: number; head_sha: string }) {
  // reviewedHead/pinReviewedHead only read these fields.
  return overrides as unknown as import('../src/closer-binding.js').PullRequestView;
}

describe('reviewedHead / pinReviewedHead', () => {
  it('isolates the same PR number across projects', () => {
    const repo1pr7 = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_A });

    pinReviewedHead('project-alpha', repo1pr7, SHA_A);
    pinReviewedHead('project-beta', repo1pr7, SHA_B);

    expect(reviewedHead('project-alpha', repo1pr7)).toEqual({
      pinned: SHA_A,
      current: SHA_A,
      stale: false,
    });
    expect(reviewedHead('project-beta', repo1pr7)).toEqual({
      pinned: SHA_B,
      current: SHA_A,
      stale: true,
    });
  });

  it('isolates the same PR number across repositories', () => {
    const repo1pr7 = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_A });
    const repo2pr7 = pr({ github_repo_id: 2, pr_number: 7, head_sha: SHA_A });

    pinReviewedHead('project-alpha', repo1pr7, SHA_A);
    pinReviewedHead('project-alpha', repo2pr7, SHA_B);

    expect(reviewedHead('project-alpha', repo1pr7)).toEqual({
      pinned: SHA_A,
      current: SHA_A,
      stale: false,
    });
    expect(reviewedHead('project-alpha', repo2pr7)).toEqual({
      pinned: SHA_B,
      current: SHA_A,
      stale: true,
    });
  });

  it('isolates different PR numbers within the same project and repository', () => {
    const pr7 = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_A });
    const pr8 = pr({ github_repo_id: 1, pr_number: 8, head_sha: SHA_A });

    pinReviewedHead('project-alpha', pr7, SHA_A);
    pinReviewedHead('project-alpha', pr8, SHA_B);

    expect(reviewedHead('project-alpha', pr7)).toEqual({
      pinned: SHA_A,
      current: SHA_A,
      stale: false,
    });
    expect(reviewedHead('project-alpha', pr8)).toEqual({
      pinned: SHA_B,
      current: SHA_A,
      stale: true,
    });
  });

  it('marks a moved head stale only for its pinned tuple', () => {
    const repo1pr7 = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_A });
    const repo2pr7 = pr({ github_repo_id: 2, pr_number: 7, head_sha: SHA_A });
    const moved = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_C });

    pinReviewedHead('project-alpha', repo1pr7, SHA_A);
    pinReviewedHead('project-alpha', repo2pr7, SHA_A);

    // Head moved for repo1/pr7 only; repo2/pr7 is still at the pinned SHA.
    expect(reviewedHead('project-alpha', moved)).toEqual({
      pinned: SHA_A,
      current: SHA_C,
      stale: true,
    });
    expect(reviewedHead('project-alpha', repo2pr7)).toEqual({
      pinned: SHA_A,
      current: SHA_A,
      stale: false,
    });
  });

  it('repinning updates one tuple and leaves sibling pins intact', () => {
    const repo1pr7 = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_C });
    const repo2pr7 = pr({ github_repo_id: 2, pr_number: 7, head_sha: SHA_B });

    pinReviewedHead('project-alpha', repo1pr7, SHA_A);
    pinReviewedHead('project-alpha', repo2pr7, SHA_B);

    // Repin only repo1/pr7 to the new head.
    pinReviewedHead('project-alpha', repo1pr7, SHA_C);

    expect(reviewedHead('project-alpha', repo1pr7)).toEqual({
      pinned: SHA_C,
      current: SHA_C,
      stale: false,
    });
    expect(reviewedHead('project-alpha', repo2pr7)).toEqual({
      pinned: SHA_B,
      current: SHA_B,
      stale: false,
    });
  });

  it('invalid writes cannot overwrite a valid pin', () => {
    const target = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_B });

    pinReviewedHead('project-alpha', target, SHA_A);
    pinReviewedHead('project-alpha', target, 'not-a-sha');
    pinReviewedHead('project-alpha', target, '');
    pinReviewedHead('project-alpha', target, 'zzzzzzzzzz');

    expect(reviewedHead('project-alpha', target)).toEqual({
      pinned: SHA_A,
      current: SHA_B,
      stale: true,
    });
  });

  it('falls back to current SHA when the stored value is malformed', () => {
    const target = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_B });
    sessionStorage.setItem('im-reviewed-sha:project-alpha:1:7', 'not-a-sha');

    expect(reviewedHead('project-alpha', target)).toEqual({
      pinned: SHA_B,
      current: SHA_B,
      stale: false,
    });
  });

  it('falls back to current SHA when nothing is pinned', () => {
    const target = pr({ github_repo_id: 1, pr_number: 7, head_sha: SHA_B });

    expect(reviewedHead('project-alpha', target)).toEqual({
      pinned: SHA_B,
      current: SHA_B,
      stale: false,
    });
  });

  it('treats an invalid current head as empty rather than stale against junk', () => {
    const target = pr({ github_repo_id: 1, pr_number: 7, head_sha: 'HEAD' });

    expect(reviewedHead('project-alpha', target)).toEqual({
      pinned: '',
      current: '',
      stale: false,
    });
  });
});
