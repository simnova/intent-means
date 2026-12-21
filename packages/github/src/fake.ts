import type { PathTreeLookup } from '@intentmeans/kernel';
import type {
  BranchProtectionAudit,
  CheckRunInput,
  GithubClient,
  GithubRepo,
  GithubUser,
  PullRequestFile,
  PullRequestHead,
} from './client';
import type { DefaultBranchProtection, ProtectionStatus } from './protection';

export class FakeGithubClient implements GithubClient, PathTreeLookup {
  users = new Map<string, GithubUser>();
  repos = new Map<number, GithubRepo & { adminUsers: Set<number>; installationId: number }>();
  trees = new Map<string, string>();
  objects = new Map<string, { oid: string; typename: string } | null>();
  files = new Map<string, PullRequestFile[]>();
  commitFiles = new Map<string, PullRequestFile[]>();
  refs = new Map<string, string>();
  pulls = new Map<string, PullRequestHead>();
  comments: Array<{ repo: string; issue: number; body: string }> = [];
  parents = new Map<string, string[]>();
  checkRuns: CheckRunInput[] = [];
  mergedShas = new Set<string>();
  protection: BranchProtectionAudit = { ok: true, reasons: [] };
  defaultBranchProtection: DefaultBranchProtection = {
    status: 'protected',
    checked_at: '2026-12-21T00:00:00.000Z',
    sources: ['classic'],
    reasons: [],
  };
  failGraphql = false;
  failApi = false;
  failProtectionInspect = false;
  nextCheckRunId = 1000;

  setDefaultBranchProtection(status: ProtectionStatus, reasons: string[] = []): void {
    this.defaultBranchProtection = {
      status,
      checked_at: new Date().toISOString(),
      sources: status === 'protected' ? ['classic'] : [],
      reasons,
    };
  }

  seedUser(token: string, user: GithubUser): void {
    this.users.set(token, user);
  }

  seedRepo(repo: GithubRepo & { adminUsers: number[]; installationId: number }): void {
    this.repos.set(repo.id, { ...repo, adminUsers: new Set(repo.adminUsers) });
  }

  async getAuthenticatedUser(oauthToken: string): Promise<GithubUser> {
    const user = this.users.get(oauthToken);
    if (!user) {
      throw new Error('invalid oauth token');
    }
    return user;
  }

  async getRepo(_oauthToken: string, githubRepoId: number): Promise<GithubRepo> {
    const repo = this.repos.get(githubRepoId);
    if (!repo) {
      throw new Error('repo not found');
    }
    return repo;
  }

  async userIsAdmin(oauthToken: string, githubRepoId: number): Promise<boolean> {
    const user = await this.getAuthenticatedUser(oauthToken);
    return this.repos.get(githubRepoId)?.adminUsers.has(user.id) === true;
  }

  async installationOwnsRepo(installationId: number, githubRepoId: number): Promise<boolean> {
    return this.repos.get(githubRepoId)?.installationId === installationId;
  }

  async getCommitTreeOid(githubRepoId: number, headSha: string): Promise<string> {
    if (this.failGraphql) {
      throw new Error('graphql unavailable');
    }
    const oid = this.trees.get(`${githubRepoId}:${headSha}`);
    if (!oid) {
      throw new Error('commit tree missing');
    }
    return oid;
  }

  async getObject(
    githubRepoId: number,
    expression: string,
  ): Promise<{ oid: string; typename: string } | null> {
    if (this.failGraphql) {
      throw new Error('graphql syntax error');
    }
    const key = `${githubRepoId}:${expression}`;
    if (!this.objects.has(key)) {
      return null;
    }
    return this.objects.get(key) ?? null;
  }

  async listPullRequestFiles(
    _installationId: number,
    repoFullName: string,
    prNumber: number,
  ): Promise<PullRequestFile[]> {
    if (this.failApi) {
      throw new Error('github unavailable');
    }
    return this.files.get(`${repoFullName}#${prNumber}`) ?? [];
  }

  async upsertCheckRun(_installationId: number, input: CheckRunInput): Promise<number> {
    this.checkRuns.push(input);
    if (input.checkRunId) {
      return input.checkRunId;
    }
    const id = this.nextCheckRunId;
    this.nextCheckRunId += 1;
    return id;
  }

  async auditBranchProtection(): Promise<BranchProtectionAudit> {
    return this.protection;
  }

  async inspectDefaultBranchProtection(): Promise<DefaultBranchProtection> {
    if (this.failProtectionInspect) {
      return {
        status: 'unknown',
        checked_at: new Date().toISOString(),
        sources: [],
        reasons: ['GitHub branch protection and ruleset APIs were unavailable'],
      };
    }
    return {
      ...this.defaultBranchProtection,
      checked_at: this.defaultBranchProtection.checked_at || new Date().toISOString(),
    };
  }

  async findMergedPullBySha(
    _installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<boolean> {
    if (this.mergedShas.has(sha)) {
      return true;
    }
    const parents = this.parents.get(`${repoFullName}:${sha}`) ?? [];
    return parents.some((parent) => this.mergedShas.has(parent));
  }

  async listCommitFiles(
    _installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<PullRequestFile[]> {
    if (this.failApi) {
      throw new Error('github unavailable');
    }
    return this.commitFiles.get(`${repoFullName}:${sha}`) ?? [];
  }

  async resolveRef(
    _installationId: number,
    repoFullName: string,
    ref: string,
  ): Promise<string | null> {
    return this.refs.get(`${repoFullName}:${ref}`) ?? (/^[0-9a-f]{40}$/i.test(ref) ? ref : null);
  }

  async getPullRequest(
    _installationId: number,
    repoFullName: string,
    prNumber: number,
  ): Promise<PullRequestHead | null> {
    return this.pulls.get(`${repoFullName}#${prNumber}`) ?? null;
  }

  async createIssueComment(
    _installationId: number,
    repoFullName: string,
    issueNumber: number,
    body: string,
  ): Promise<void> {
    this.comments.push({ repo: repoFullName, issue: issueNumber, body });
  }

  async getCommitParents(
    _installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<string[]> {
    return this.parents.get(`${repoFullName}:${sha}`) ?? [];
  }
}
