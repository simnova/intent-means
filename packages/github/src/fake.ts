import type { PathTreeLookup } from '@intentmeans/kernel';
import type {
  BranchProtectionAudit,
  CheckRunInput,
  GithubClient,
  GithubRepo,
  GithubUser,
  PullRequestFile,
} from './client';

export class FakeGithubClient implements GithubClient, PathTreeLookup {
  users = new Map<string, GithubUser>();
  repos = new Map<number, GithubRepo & { adminUsers: Set<number>; installationId: number }>();
  trees = new Map<string, string>();
  objects = new Map<string, { oid: string; typename: string } | null>();
  files = new Map<string, PullRequestFile[]>();
  checkRuns: CheckRunInput[] = [];
  mergedShas = new Set<string>();
  protection: BranchProtectionAudit = { ok: true, reasons: [] };
  failGraphql = false;
  failApi = false;
  nextCheckRunId = 1000;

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

  async findMergedPullBySha(
    _installationId: number,
    _repoFullName: string,
    sha: string,
  ): Promise<boolean> {
    return this.mergedShas.has(sha);
  }
}
