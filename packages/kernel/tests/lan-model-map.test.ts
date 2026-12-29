import {
  extractGithubPullRequestUrls,
  normalizeGithubPullRequestUrl,
  parseLanModelMap,
  parseLanModelMapFlag,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

describe('parseLanModelMap', () => {
  it('accepts the canonical shape and the bare record shape', () => {
    const projects = { lan: { modelProjectId: 'prj', repoFullName: 'o/r' } };
    const canonical = { version: 1, importedAt: '2026-01-01', projects };
    expect(parseLanModelMap(canonical)).toEqual(canonical);
    expect(parseLanModelMap({ version: 1, importedAt: 'x', lan: ' prj ' })).toEqual({
      version: 1,
      importedAt: 'x',
      projects: { lan: { modelProjectId: 'prj', repoFullName: null } },
    });
  });

  it('reads field aliases and drops unusable entries', () => {
    expect(
      parseLanModelMap({
        a: { projectId: 'p1', repo: 'o/a' },
        b: { modelId: 'p2', repoFilter: 'o/b' },
        c: { id: 'p3', githubRepo: ' ' },
        d: { repo: 'o/d' },
        e: ' ',
        f: 5,
      }).projects,
    ).toEqual({
      a: { modelProjectId: 'p1', repoFullName: 'o/a' },
      b: { modelProjectId: 'p2', repoFullName: 'o/b' },
      c: { modelProjectId: 'p3', repoFullName: null },
    });
    expect(parseLanModelMap(null)).toEqual({ version: 1, projects: {} });
  });

  it('normalizes provenance and rejects unknown approval states', () => {
    const provenance = (value: object) =>
      parseLanModelMap({ a: { id: 'p', provenance: value } }).projects.a?.provenance;
    expect(
      provenance({
        sourceProjectId: 's',
        version: 3,
        actor_id: 'me',
        actor_role: 'owner',
        approvalStatus: 'approved',
      }),
    ).toEqual({
      sourceProjectId: 's',
      version: 3,
      actorId: 'me',
      actorRole: 'owner',
      approvalStatus: 'approved',
    });
    expect(provenance({ version: '3', approvalStatus: 'sealed' })).toEqual({
      sourceProjectId: 'p',
      version: null,
      actorId: null,
      actorRole: null,
      approvalStatus: null,
    });
  });
});

describe('parseLanModelMapFlag', () => {
  it('parses plain, @repo, and :repo entries', () => {
    expect(parseLanModelMapFlag('a=p1, b=p2@o/r ,c=p3:o/s,,d=p4@')).toEqual({
      a: { modelProjectId: 'p1', repoFullName: null },
      b: { modelProjectId: 'p2', repoFullName: 'o/r' },
      c: { modelProjectId: 'p3', repoFullName: 'o/s' },
      d: { modelProjectId: 'p4', repoFullName: null },
    });
  });

  it.each(['a', '=p', 'a='])('rejects %j', (flag) => {
    expect(() => parseLanModelMapFlag(flag)).toThrow('Invalid --map entry');
  });
});

describe('GitHub pull request URLs', () => {
  const url = 'https://github.com/o/r.x/pull/12';

  it('normalizes only exact pull request URLs', () => {
    expect(normalizeGithubPullRequestUrl(` ${url}/ `)).toBe(url);
    for (const value of [`${url}/files`, 'http://github.com/o/r/pull/1', 'x', 5]) {
      expect(normalizeGithubPullRequestUrl(value)).toBeNull();
    }
  });

  it('extracts distinct URLs from free text', () => {
    expect(extractGithubPullRequestUrls(`see ${url}, ${url}/files`, null, '', undefined)).toEqual([
      url,
    ]);
  });
});
