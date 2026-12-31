import { FakeGithubClient } from '@intentmeans/github';
import { describe, expect, it } from 'vitest';

function seededClient(): FakeGithubClient {
  const client = new FakeGithubClient();
  client.seedUser('token-1', { id: 11, login: 'Octo' });
  client.seedRepo({
    id: 42,
    full_name: 'acme/widgets',
    default_branch: 'main',
    archived: false,
    adminUsers: [11],
    installationId: 5,
  });
  return client;
}

describe('FakeGithubClient users and repos', () => {
  it('resolves seeded users by token and login (case-insensitive)', async () => {
    const client = seededClient();
    await expect(client.getAuthenticatedUser('token-1')).resolves.toEqual({
      id: 11,
      login: 'Octo',
    });
    await expect(client.getAuthenticatedUser('nope')).rejects.toThrow('invalid oauth token');
    await expect(client.getUserByLogin('token-1', 'octo')).resolves.toEqual({
      id: 11,
      login: 'Octo',
    });
    await expect(client.getUserByLogin('token-1', 'ghost')).resolves.toBeNull();
  });

  it('resolves seeded repos and derives admin/read/ownership facts', async () => {
    const client = seededClient();
    await expect(client.getRepo('token-1', 42)).resolves.toMatchObject({
      full_name: 'acme/widgets',
    });
    await expect(client.getRepo('token-1', 999)).rejects.toThrow('repo not found');
    await expect(client.userIsAdmin('token-1', 42)).resolves.toBe(true);
    await expect(client.userIsAdmin('token-1', 999)).resolves.toBe(false);
    await expect(client.userCanReadRepo('token-1', 42)).resolves.toBe(true);
    await expect(client.userCanReadRepo('token-1', 999)).resolves.toBe(false);
    await expect(client.installationOwnsRepo(5, 42)).resolves.toBe(true);
    await expect(client.installationOwnsRepo(6, 42)).resolves.toBe(false);
  });
});

describe('FakeGithubClient trees and objects', () => {
  it('returns seeded trees and objects, null for unknown expressions', async () => {
    const client = seededClient();
    client.trees.set('42:abc1234', 'tree-oid');
    await expect(client.getCommitTreeOid(42, 'abc1234')).resolves.toBe('tree-oid');
    await expect(client.getCommitTreeOid(42, 'missing')).rejects.toThrow('commit tree missing');

    client.objects.set('42:HEAD', { oid: 'o1', typename: 'Commit' });
    client.objects.set('42:blobby', null);
    await expect(client.getObject(42, 'HEAD')).resolves.toEqual({ oid: 'o1', typename: 'Commit' });
    await expect(client.getObject(42, 'blobby')).resolves.toBeNull();
    await expect(client.getObject(42, 'unknown')).resolves.toBeNull();

    client.failGraphql = true;
    await expect(client.getCommitTreeOid(42, 'abc1234')).rejects.toThrow('graphql unavailable');
    await expect(client.getObject(42, 'HEAD')).rejects.toThrow('graphql syntax error');
  });
});

describe('FakeGithubClient files, pulls, refs, and comments', () => {
  it('serves seeded PR/commit files and honors failure flags', async () => {
    const client = seededClient();
    client.files.set('acme/widgets#12', [{ filename: 'src/a.ts', status: 'modified' }]);
    client.commitFiles.set('acme/widgets:abc1234', [{ filename: 'src/b.ts', status: 'added' }]);
    await expect(client.listPullRequestFiles(5, 'acme/widgets', 12)).resolves.toHaveLength(1);
    await expect(client.listPullRequestFiles(5, 'acme/widgets', 99)).resolves.toEqual([]);
    await expect(client.listCommitFiles(5, 'acme/widgets', 'abc1234')).resolves.toHaveLength(1);
    await expect(client.listCommitFiles(5, 'acme/widgets', 'nope')).resolves.toEqual([]);

    client.failListPullRequestFiles = true;
    await expect(client.listPullRequestFiles(5, 'acme/widgets', 12)).rejects.toThrow(
      'github unavailable',
    );
    client.failListPullRequestFiles = false;
    client.failApi = true;
    await expect(client.listCommitFiles(5, 'acme/widgets', 'abc1234')).rejects.toThrow(
      'github unavailable',
    );
  });

  it('seeds and returns pull requests', async () => {
    const client = seededClient();
    client.seedPr('acme/widgets', 12, { head_sha: 'abc1234', head_branch: 'feat/x' });
    await expect(client.getPullRequest(5, 'acme/widgets', 12)).resolves.toMatchObject({
      number: 12,
      head_sha: 'abc1234',
      head_branch: 'feat/x',
      base_branch: 'main',
      state: 'open',
    });
    await expect(client.getPullRequest(5, 'acme/widgets', 99)).resolves.toBeNull();

    client.failGetPullRequest = true;
    await expect(client.getPullRequest(5, 'acme/widgets', 12)).rejects.toThrow(
      'github unavailable',
    );
  });

  it('resolves refs, passes SHA-shaped refs through, and records comments', async () => {
    const client = seededClient();
    client.refs.set('acme/widgets:main', 'deadbeef');
    await expect(client.resolveRef(5, 'acme/widgets', 'main')).resolves.toBe('deadbeef');
    const sha40 = 'a'.repeat(40);
    await expect(client.resolveRef(5, 'acme/widgets', sha40)).resolves.toBe(sha40);
    await expect(client.resolveRef(5, 'acme/widgets', 'missing-branch')).resolves.toBeNull();

    client.failResolveRef = true;
    await expect(client.resolveRef(5, 'acme/widgets', 'main')).rejects.toThrow(
      'github unavailable',
    );

    await client.createIssueComment(5, 'acme/widgets', 12, 'looks good');
    expect(client.comments).toEqual([{ repo: 'acme/widgets', issue: 12, body: 'looks good' }]);
  });

  it('matches merged SHAs exactly and returns commit parents', async () => {
    const client = seededClient();
    client.mergedShas.add('parent1');
    client.parents.set('acme/widgets:abc1234', ['parent1', 'other']);
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'parent1')).resolves.toBe(true);
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'abc1234')).resolves.toBe(false);
    await expect(client.findMergedPullBySha(5, 'acme/widgets', 'unrelated')).resolves.toBe(false);
    await expect(client.getCommitParents(5, 'acme/widgets', 'abc1234')).resolves.toEqual([
      'parent1',
      'other',
    ]);
    await expect(client.getCommitParents(5, 'acme/widgets', 'nope')).resolves.toEqual([]);
  });

  it('returns seeded compares and flags truncation at 300 files', async () => {
    const client = seededClient();
    client.compares.set('acme/widgets:base...head', [{ filename: 'src/a.ts', status: 'modified' }]);
    await expect(client.compareCommits(5, 'acme/widgets', 'base', 'head')).resolves.toEqual({
      files: [{ filename: 'src/a.ts', status: 'modified' }],
      truncated: false,
    });
    await expect(client.compareCommits(5, 'acme/widgets', 'x', 'y')).rejects.toThrow(
      'github compare missing',
    );

    const many = Array.from({ length: 300 }, (_, i) => ({
      filename: `src/f${i}.ts`,
      status: 'modified' as const,
    }));
    client.compares.set('acme/widgets:base...big', many);
    const big = await client.compareCommits(5, 'acme/widgets', 'base', 'big');
    expect(big.truncated).toBe(true);

    client.failCompareCommits = true;
    await expect(client.compareCommits(5, 'acme/widgets', 'base', 'head')).rejects.toThrow(
      'github unavailable',
    );
  });
});

describe('FakeGithubClient check runs and branch protection', () => {
  const input = {
    owner: 'acme',
    repo: 'widgets',
    headSha: 'ABC1234',
    conclusion: 'success' as const,
    summary: 'ok',
  };

  it('creates check runs with sequential ids and updates them by id', async () => {
    const client = seededClient();
    const id = await client.upsertCheckRun(5, input);
    expect(id).toBe(1000);
    expect(client.latestCheckRuns.get('ABC1234:IntentMeans / Scope Gate')).toMatchObject({
      summary: 'ok',
    });

    const updated = await client.upsertCheckRun(5, {
      ...input,
      checkRunId: id,
      headSha: 'abc1234',
      summary: 'ok2',
    });
    expect(updated).toBe(1000);
    expect(client.checkRuns).toHaveLength(2);
  });

  it('rejects unknown check-run ids, name mismatches, and head-sha mismatches on update', async () => {
    const client = seededClient();
    await expect(client.upsertCheckRun(5, { ...input, checkRunId: 4242 })).rejects.toThrow(
      'unknown check run',
    );
    const id = await client.upsertCheckRun(5, input);
    await expect(
      client.upsertCheckRun(5, { ...input, checkRunId: id, checkName: 'Other Check' }),
    ).rejects.toThrow('check name mismatch');
    await expect(
      client.upsertCheckRun(5, { ...input, checkRunId: id, headSha: 'different1' }),
    ).rejects.toThrow('head_sha mismatch');

    client.failUpsertCheckRun = true;
    await expect(client.upsertCheckRun(5, input)).rejects.toThrow('GitHub check run failed');
  });

  it('serves seeded branch-protection audits and default-branch protection', async () => {
    const client = seededClient();
    await expect(client.auditBranchProtection(5, 'acme/widgets', 'main', 99)).resolves.toEqual({
      ok: true,
      reasons: [],
    });
    client.auditByRepo.set('acme/widgets', { ok: false, reasons: ['nope'] });
    await expect(client.auditBranchProtection(5, 'acme/widgets', 'main', 99)).resolves.toEqual({
      ok: false,
      reasons: ['nope'],
    });
    client.failAuditBranchProtection = true;
    await expect(client.auditBranchProtection(5, 'acme/widgets', 'main', 99)).rejects.toThrow(
      'github unavailable',
    );
    client.failAuditBranchProtection = false;

    const protection = await client.inspectDefaultBranchProtection();
    expect(protection.status).toBe('protected');

    client.setDefaultBranchProtection('unprotected', ['direct pushes allowed']);
    await expect(client.inspectDefaultBranchProtection()).resolves.toMatchObject({
      status: 'unprotected',
      sources: [],
      reasons: ['direct pushes allowed'],
    });

    client.failProtectionInspect = true;
    const unknown = await client.inspectDefaultBranchProtection();
    expect(unknown.status).toBe('unknown');
    expect(unknown.reasons[0]).toContain('unavailable');
  });
});

describe('FakeGithubClient open pull request listing', () => {
  const head = { head_sha: 'a'.repeat(40), head_branch: 'feat' };

  it('lists only the open PRs of the named repo, in-repo and unattributed by default', async () => {
    const client = seededClient();
    client.seedPr('acme/widgets', 1, { ...head, updated_at: '2026-12-30T00:00:00Z' });
    client.seedPr('acme/widgets', 2, { ...head, state: 'closed' });
    client.seedPr('acme/other', 3, head);
    await expect(client.listOpenPullRequests(5, 'acme/widgets')).resolves.toEqual({
      complete: true,
      pulls: [
        {
          number: 1,
          ...head,
          head_repo_id: 42,
          base_branch: 'main',
          author_id: null,
          updated_at: '2026-12-30T00:00:00Z',
        },
      ],
    });
  });

  it('reports seeded fork, deleted-fork and author facts', async () => {
    const client = seededClient();
    client.seedPr('acme/widgets', 1, head);
    client.seedPr('acme/widgets', 2, head);
    client.pullOrigins.set('acme/widgets#1', { head_repo_id: 77, author_id: 9 });
    client.pullOrigins.set('acme/widgets#2', { head_repo_id: null, author_id: null });
    const { pulls } = await client.listOpenPullRequests(5, 'acme/widgets');
    expect(pulls.map((pull) => [pull.head_repo_id, pull.author_id])).toEqual([
      [77, 9],
      [null, null],
    ]);
  });

  it('can report a capped listing or fail like an outage', async () => {
    const client = seededClient();
    client.openPullListingComplete = false;
    await expect(client.listOpenPullRequests(5, 'acme/widgets')).resolves.toEqual({
      complete: false,
      pulls: [],
    });
    client.failListOpenPullRequests = true;
    await expect(client.listOpenPullRequests(5, 'acme/widgets')).rejects.toThrow(
      'github unavailable',
    );
  });
});
