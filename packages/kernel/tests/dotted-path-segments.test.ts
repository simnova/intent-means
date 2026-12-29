import {
  normalizePrefix,
  type PathTreeLookup,
  parseBoundedContextInput,
  pathTreeSha,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const PARENT_SEGMENT_PATHS = ['..', '../x', 'a/../b', 'a/..'];

function boundedContextWithWatchPath(watchPath: string) {
  return parseBoundedContextInput({
    context_key: 'web-routes',
    name: 'Web Routes',
    purpose: 'Next.js catch-all routes',
    watch_paths: [watchPath],
  });
}

describe('path names containing two dots', () => {
  it('normalizePrefix accepts dotted names unchanged', () => {
    expect(normalizePrefix('app/[...slug]/')).toBe('app/[...slug]/');
    expect(normalizePrefix('app/[[...slug]]/page.tsx')).toBe('app/[[...slug]]/page.tsx');
    expect(normalizePrefix('docs/v1..v2.md')).toBe('docs/v1..v2.md');
  });

  it('parseBoundedContextInput accepts a catch-all watch glob', () => {
    const context = boundedContextWithWatchPath('app/[...slug]/**');
    expect(context.watch_paths).toEqual(['app/[...slug]/**']);
  });

  it('pathTreeSha looks up the catch-all prefix without the trailing slash', async () => {
    const expressions: string[] = [];
    const lookup: PathTreeLookup = {
      async getCommitTreeOid() {
        return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      },
      async getObject(_githubRepoId, expression) {
        expressions.push(expression);
        return { oid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', typename: 'Tree' };
      },
    };
    const result = await pathTreeSha(
      11,
      'ddddddd',
      [{ github_repo_id: 11, prefix: 'app/[...slug]/' }],
      lookup,
    );
    expect(expressions).toEqual(['ddddddd:app/[...slug]']);
    expect(result.prefixes).toEqual(['app/[...slug]/']);
  });

  it('all three validators still reject a whole ".." segment', async () => {
    const lookup: PathTreeLookup = {
      async getCommitTreeOid() {
        return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      },
      async getObject() {
        return { oid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', typename: 'Tree' };
      },
    };
    for (const path of PARENT_SEGMENT_PATHS) {
      expect(() => normalizePrefix(path), path).toThrow();
      expect(() => boundedContextWithWatchPath(path), path).toThrow();
      await expect(
        pathTreeSha(11, 'ddddddd', [{ github_repo_id: 11, prefix: path }], lookup),
        path,
      ).rejects.toThrow();
    }
  });

  it('keeps the other malformed-path checks', async () => {
    const lookup: PathTreeLookup = {
      async getCommitTreeOid() {
        return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      },
      async getObject() {
        return { oid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', typename: 'Tree' };
      },
    };
    const malformed = ['/abs/path', 'a//b', 'a\\b', 'a:b', 'a\0b', 'a\nb'];
    for (const path of malformed) {
      expect(() => normalizePrefix(path), path).toThrow();
      expect(() => boundedContextWithWatchPath(path), path).toThrow();
      await expect(
        pathTreeSha(11, 'ddddddd', [{ github_repo_id: 11, prefix: path }], lookup),
        path,
      ).rejects.toThrow();
    }
    // normalizePrefix additionally rejects globs.
    expect(() => normalizePrefix('app/[...slug]/**')).toThrow();
    expect(() => normalizePrefix('packages/*')).toThrow();
  });
});
