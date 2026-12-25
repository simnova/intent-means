import { FakeGithubClient } from '@intentmeans/github';
import { isIntentMeansError } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

describe('fake github repo lookup', () => {
  it('raises NOT_FOUND IntentMeansError for missing repo', async () => {
    const fake = new FakeGithubClient();
    try {
      await fake.getRepo('token', 999);
      throw new Error('expected throw');
    } catch (error) {
      expect(isIntentMeansError(error)).toBe(true);
      if (isIntentMeansError(error)) {
        expect(error.code).toBe('NOT_FOUND');
        expect(error.status).toBe(404);
      }
    }
  });

  it('accepts 64-hex refs in resolveRef', async () => {
    const fake = new FakeGithubClient();
    const sha = 'c'.repeat(64);
    fake.refs.set('simnova/demo:main', sha);
    expect(await fake.resolveRef(1, 'simnova/demo', 'main')).toBe(sha);
    expect(await fake.resolveRef(1, 'simnova/demo', sha)).toBe(sha);
    expect(await fake.resolveRef(1, 'simnova/demo', 'd'.repeat(50))).toBeNull();
  });
});
