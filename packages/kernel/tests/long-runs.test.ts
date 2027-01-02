import { normalizeGithubPullRequestUrl, prefixesOverlap } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

describe('long runs of one character', () => {
  it('trims only the trailing slashes of a pull request link', () => {
    expect(normalizeGithubPullRequestUrl(' https://github.com/a/b/pull/1// ')).toBe(
      'https://github.com/a/b/pull/1',
    );
    expect(normalizeGithubPullRequestUrl('////')).toBeNull();
  });

  it('reads the run once', () => {
    const slashes = `${'/'.repeat(200_000)}x`;
    const started = performance.now();
    expect(normalizeGithubPullRequestUrl(slashes)).toBeNull();
    expect(prefixesOverlap(slashes, 'src')).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
