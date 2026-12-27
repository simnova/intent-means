import { generateKeyPairSync } from 'node:crypto';
import { LiveGithubClient } from '@intentmeans/github';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('LiveGithubClient.compareCommits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls the compare endpoint and reports truncation at 300 files', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const live = new LiveGithubClient('99', pem);
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      urls.push(u);
      const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
      if (u.includes('access_tokens')) return j({ token: 't' });
      if (u.includes('/compare/')) {
        return j({
          files: Array.from({ length: 300 }, (_, i) => ({
            filename: `src/file-${i}.ts`,
            status: 'modified',
          })),
        });
      }
      return j({}, 404);
    });

    const result = await live.compareCommits(1, 'a/b', 'base123', 'head456');
    expect(urls.some((u) => u.includes('/repos/a/b/compare/base123...head456'))).toBe(true);
    expect(result.files).toHaveLength(300);
    expect(result.files[0]?.filename).toBe('src/file-0.ts');
    expect(result.truncated).toBe(true);
  });

  it('reports non-truncated compares and maps renames', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const live = new LiveGithubClient('99', pem);
    vi.stubGlobal('fetch', async (u: string) => {
      const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
      if (u.includes('access_tokens')) return j({ token: 't' });
      return j({
        files: [
          {
            filename: 'src/new.ts',
            status: 'renamed',
            previous_filename: 'src/old.ts',
            sha: 'abc',
          },
        ],
      });
    });

    const result = await live.compareCommits(1, 'a/b', 'base123', 'head456');
    expect(result.truncated).toBe(false);
    expect(result.files).toEqual([
      { filename: 'src/new.ts', status: 'renamed', previous_filename: 'src/old.ts', sha: 'abc' },
    ]);
  });
});
