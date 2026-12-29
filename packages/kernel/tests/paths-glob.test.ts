import { globMatch, pathGroupFor } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

describe('globMatch: **/ matches zero or more whole segments', () => {
  it('matches packages/**/index.ts at zero, one and many segments deep', () => {
    expect(globMatch('packages/index.ts', 'packages/**/index.ts')).toBe(true);
    expect(globMatch('packages/a/index.ts', 'packages/**/index.ts')).toBe(true);
    expect(globMatch('packages/a/b/index.ts', 'packages/**/index.ts')).toBe(true);
  });

  it('does not match a partial final segment after **/', () => {
    expect(globMatch('packages/engine/myindex.ts', 'packages/**/index.ts')).toBe(false);
    expect(globMatch('packages/myindex.ts', 'packages/**/index.ts')).toBe(false);
    expect(globMatch('packages/a/myindex.ts', 'packages/**/index.ts')).toBe(false);
  });

  it('matches a leading **/ at zero and deeper segments', () => {
    expect(globMatch('index.ts', '**/index.ts')).toBe(true);
    expect(globMatch('a/index.ts', '**/index.ts')).toBe(true);
    expect(globMatch('a/b/index.ts', '**/index.ts')).toBe(true);
    expect(globMatch('myindex.ts', '**/index.ts')).toBe(false);
    expect(globMatch('a/myindex.ts', '**/index.ts')).toBe(false);
  });

  it('matches **/migrations/** only when migrations is a whole segment', () => {
    expect(globMatch('migrations/x.sql', '**/migrations/**')).toBe(true);
    expect(globMatch('db/migrations/x.sql', '**/migrations/**')).toBe(true);
    expect(globMatch('a/b/migrations/deep/x.sql', '**/migrations/**')).toBe(true);
    expect(globMatch('db/old_migrations/x.sql', '**/migrations/**')).toBe(false);
    expect(globMatch('db/x_migrations/x.sql', '**/migrations/**')).toBe(false);
    expect(globMatch('migrations2/x.sql', '**/migrations/**')).toBe(false);
  });
});

describe('globMatch: existing patterns behave as before', () => {
  it('** matches any path', () => {
    expect(globMatch('file.ts', '**')).toBe(true);
    expect(globMatch('a/b/c.ts', '**')).toBe(true);
  });

  it('src/** matches everything under src/ only', () => {
    expect(globMatch('src/a.ts', 'src/**')).toBe(true);
    expect(globMatch('src/a/b.ts', 'src/**')).toBe(true);
    expect(globMatch('src2/a.ts', 'src/**')).toBe(false);
    expect(globMatch('src', 'src/**')).toBe(false);
  });

  it('* matches within a single segment only', () => {
    expect(globMatch('apps/web', 'apps/*')).toBe(true);
    expect(globMatch('apps/web/src/index.ts', 'apps/*')).toBe(false);
    expect(globMatch('packages/engine/src/index.ts', 'packages/*/src/index.ts')).toBe(true);
    expect(globMatch('packages/engine/server/src/index.ts', 'packages/*/src/index.ts')).toBe(false);
  });

  it('keeps regex metacharacters escaped', () => {
    expect(globMatch('packages/engine/src/index.ts', 'packages/*/src/index.ts')).toBe(true);
    expect(globMatch('packages/engine/src/indexXts', 'packages/*/src/index.ts')).toBe(false);
    expect(globMatch('src/a+b.ts', 'src/a+b.ts')).toBe(true);
    expect(globMatch('src/aab.ts', 'src/a+b.ts')).toBe(false);
    expect(globMatch('src/file?.ts', 'src/file?.ts')).toBe(true);
    expect(globMatch('src/file1.ts', 'src/file?.ts')).toBe(false);
    expect(globMatch('src/v[1]/file.ts', 'src/v[1]/file.ts')).toBe(true);
    expect(globMatch('src/v1/file.ts', 'src/v[1]/file.ts')).toBe(false);
    expect(globMatch('a/indexXts', '**/*.ts')).toBe(false);
    expect(globMatch('a/index.ts', '**/*.ts')).toBe(true);
  });
});

describe('pathGroupFor: **/ groups use whole-segment matching', () => {
  const groups = ['packages/**/index.ts', '**/migrations/**', 'src/**'];

  it('returns the group for whole-segment matches', () => {
    expect(pathGroupFor('packages/index.ts', groups)).toBe('packages/**/index.ts');
    expect(pathGroupFor('packages/a/b/index.ts', groups)).toBe('packages/**/index.ts');
    expect(pathGroupFor('migrations/x.sql', groups)).toBe('**/migrations/**');
    expect(pathGroupFor('db/migrations/x.sql', groups)).toBe('**/migrations/**');
    expect(pathGroupFor('src/kernel/paths.ts', groups)).toBe('src/**');
  });

  it('returns _ungrouped for partial-segment matches', () => {
    expect(pathGroupFor('packages/engine/myindex.ts', groups)).toBe('_ungrouped');
    expect(pathGroupFor('db/old_migrations/x.sql', groups)).toBe('_ungrouped');
    expect(pathGroupFor('other/file.ts', groups)).toBe('_ungrouped');
  });
});
