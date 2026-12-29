import { pathGroupFor } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const matches = (path: string, glob: string) => pathGroupFor(path, [glob]) === glob;

describe('pathGroupFor: **/ matches zero or more whole segments', () => {
  it('matches packages/**/index.ts at zero, one and many segments deep', () => {
    expect(matches('packages/index.ts', 'packages/**/index.ts')).toBe(true);
    expect(matches('packages/a/index.ts', 'packages/**/index.ts')).toBe(true);
    expect(matches('packages/a/b/index.ts', 'packages/**/index.ts')).toBe(true);
  });

  it('does not match a partial final segment after **/', () => {
    expect(matches('packages/engine/myindex.ts', 'packages/**/index.ts')).toBe(false);
    expect(matches('packages/myindex.ts', 'packages/**/index.ts')).toBe(false);
    expect(matches('packages/a/myindex.ts', 'packages/**/index.ts')).toBe(false);
  });

  it('matches a leading **/ at zero and deeper segments', () => {
    expect(matches('index.ts', '**/index.ts')).toBe(true);
    expect(matches('a/index.ts', '**/index.ts')).toBe(true);
    expect(matches('a/b/index.ts', '**/index.ts')).toBe(true);
    expect(matches('myindex.ts', '**/index.ts')).toBe(false);
    expect(matches('a/myindex.ts', '**/index.ts')).toBe(false);
  });

  it('matches **/migrations/** only when migrations is a whole segment', () => {
    expect(matches('migrations/x.sql', '**/migrations/**')).toBe(true);
    expect(matches('db/migrations/x.sql', '**/migrations/**')).toBe(true);
    expect(matches('a/b/migrations/deep/x.sql', '**/migrations/**')).toBe(true);
    expect(matches('db/old_migrations/x.sql', '**/migrations/**')).toBe(false);
    expect(matches('db/x_migrations/x.sql', '**/migrations/**')).toBe(false);
    expect(matches('migrations2/x.sql', '**/migrations/**')).toBe(false);
  });
});

describe('pathGroupFor: existing patterns behave as before', () => {
  it('** matches any path', () => {
    expect(matches('file.ts', '**')).toBe(true);
    expect(matches('a/b/c.ts', '**')).toBe(true);
  });

  it('src/** matches everything under src/ only', () => {
    expect(matches('src/a.ts', 'src/**')).toBe(true);
    expect(matches('src/a/b.ts', 'src/**')).toBe(true);
    expect(matches('src2/a.ts', 'src/**')).toBe(false);
  });

  it('* matches within a single segment only', () => {
    expect(matches('apps/web', 'apps/*')).toBe(true);
    expect(matches('apps/web/src/index.ts', 'apps/*')).toBe(false);
    expect(matches('packages/engine/src/index.ts', 'packages/*/src/index.ts')).toBe(true);
    expect(matches('packages/engine/server/src/index.ts', 'packages/*/src/index.ts')).toBe(false);
  });

  it('keeps regex metacharacters escaped', () => {
    expect(matches('packages/engine/src/index.ts', 'packages/*/src/index.ts')).toBe(true);
    expect(matches('packages/engine/src/indexXts', 'packages/*/src/index.ts')).toBe(false);
    expect(matches('src/a+b.ts', 'src/a+b.ts')).toBe(true);
    expect(matches('src/aab.ts', 'src/a+b.ts')).toBe(false);
    expect(matches('src/file?.ts', 'src/file?.ts')).toBe(true);
    expect(matches('src/file1.ts', 'src/file?.ts')).toBe(false);
    expect(matches('src/v[1]/file.ts', 'src/v[1]/file.ts')).toBe(true);
    expect(matches('src/v1/file.ts', 'src/v[1]/file.ts')).toBe(false);
    expect(matches('a/indexXts', '**/*.ts')).toBe(false);
    expect(matches('a/index.ts', '**/*.ts')).toBe(true);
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
