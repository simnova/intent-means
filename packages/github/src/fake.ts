import { IntentMeansError, type PathTreeLookup } from '@intentmeans/kernel';
import type {
  BranchProtectionAudit,
  CheckRunInput,
  GithubClient,
  OpenPullRequest,
  OpenPullRequestListing,
  PullRequestFile,
  PullRequestHead,
} from './client.js';
import type { GithubRepo, GithubUser } from './oauth-lookups.js';
import type { DefaultBranchProtection, ProtectionStatus } from './protection.js';

export class FakeGithubClient implements GithubClient, PathTreeLookup {
  users = new Map<string, GithubUser>();
  usersByLogin = new Map<string, GithubUser>();
  repos = new Map<number, GithubRepo & { adminUsers: Set<number>; installationId: number }>();
  trees = new Map<string, string>();
  objects = new Map<string, { oid: string; typename: string } | null>();
  files = new Map<string, PullRequestFile[]>();
  commitFiles = new Map<string, PullRequestFile[]>();
  compares = new Map<string, PullRequestFile[]>();
  refs = new Map<string, string>();
  pulls = new Map<string, PullRequestHead>();
  /** Listing-only facts by PR key. Unset PRs are in-repo with no named author. */
  pullOrigins = new Map<string, Pick<OpenPullRequest, 'head_repo_id' | 'author_id'>>();
  openPullListingComplete = true;
  comments: Array<{ repo: string; issue: number; body: string }> = [];
  parents = new Map<string, string[]>();
  checkRuns: CheckRunInput[] = [];
  latestCheckRuns: Map<string, CheckRunInput> = new Map();
  auditByRepo: Map<string, BranchProtectionAudit> = new Map();
  checkRunHeadShas = new Map<number, string>();
  checkRunNames = new Map<number, string>();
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
  failGetPullRequest = false;
  failListOpenPullRequests = false;
  failListPullRequestFiles = false;
  failListCommitFiles = false;
  failUpsertCheckRun = false;
  failAuditBranchProtection = false;
  failInspectDefaultBranchProtection = false;
  failResolveRef = false;
  failCompareCommits = false;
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
    this.usersByLogin.set(user.login.toLowerCase(), user);
  }

  seedRepo(repo: GithubRepo & { adminUsers: number[]; installationId: number }): void {
    this.repos.set(repo.id, { ...repo, adminUsers: new Set(repo.adminUsers) });
  }

  seedPr(
    repoFullName: string,
    prNumber: number,
    pr: Partial<PullRequestHead> & { head_sha: string; head_branch: string },
  ): void {
    this.pulls.set(`${repoFullName}#${prNumber}`, {
      number: prNumber,
      head_sha: pr.head_sha,
      head_branch: pr.head_branch,
      base_branch: pr.base_branch ?? 'main',
      state: pr.state ?? 'open',
      updated_at: pr.updated_at ?? new Date().toISOString(),
      html_url: pr.html_url ?? `https://example.test/pr/${prNumber}`,
    });
  }

  async getAuthenticatedUser(oauthToken: string): Promise<GithubUser> {
    const user = this.users.get(oauthToken);
    if (!user) {
      throw new Error('invalid oauth token');
    }
    return user;
  }

  async getUserByLogin(_oauthToken: string, login: string): Promise<GithubUser | null> {
    const normalized = login.toLowerCase();
    return this.usersByLogin.get(normalized) ?? null;
  }

  async getRepo(_oauthToken: string, githubRepoId: number): Promise<GithubRepo> {
    const repo = this.repos.get(githubRepoId);
    if (!repo) {
      throw new IntentMeansError('NOT_FOUND', 'repo not found');
    }
    return repo;
  }

  async userIsAdmin(oauthToken: string, githubRepoId: number): Promise<boolean> {
    const user = await this.getAuthenticatedUser(oauthToken);
    return this.repos.get(githubRepoId)?.adminUsers.has(user.id) === true;
  }

  async userCanReadRepo(oauthToken: string, githubRepoId: number): Promise<boolean> {
    await this.getAuthenticatedUser(oauthToken);
    return this.repos.has(githubRepoId);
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
    if (this.failApi || this.failListPullRequestFiles) {
      throw new Error('github unavailable');
    }
    return this.files.get(`${repoFullName}#${prNumber}`) ?? [];
  }

  async upsertCheckRun(_installationId: number, input: CheckRunInput): Promise<number> {
    if (this.failUpsertCheckRun) {
      throw new Error('GitHub check run failed');
    }
    const name = input.checkName ?? 'IntentMeans / Scope Gate';
    if (input.checkRunId) {
      const existingHeadSha = this.checkRunHeadShas.get(input.checkRunId);
      if (!existingHeadSha) {
        throw new Error('GitHub check run update failed: unknown check run');
      }
      const existingName = this.checkRunNames.get(input.checkRunId);
      if (existingName && existingName !== name) {
        throw new Error('GitHub check run update failed: check name mismatch');
      }
      if (existingHeadSha.toLowerCase() !== input.headSha.toLowerCase()) {
        throw new Error('GitHub check run update failed: head_sha mismatch');
      }
      this.checkRunHeadShas.set(input.checkRunId, input.headSha);
      this.checkRunNames.set(input.checkRunId, name);
      this.checkRuns.push(input);
      this.latestCheckRuns.set(`${input.headSha}:${name}`, input);
      return input.checkRunId;
    }
    const id = this.nextCheckRunId;
    this.nextCheckRunId += 1;
    this.checkRunHeadShas.set(id, input.headSha);
    this.checkRunNames.set(id, name);
    this.checkRuns.push(input);
    this.latestCheckRuns.set(`${input.headSha}:${name}`, input);
    return id;
  }

  async auditBranchProtection(
    _installationId: number,
    repoFullName: string,
    _defaultBranch: string,
    _appId: number,
  ): Promise<BranchProtectionAudit> {
    if (this.failAuditBranchProtection) {
      throw new Error('github unavailable');
    }
    return this.auditByRepo.get(repoFullName) ?? this.protection;
  }

  async inspectDefaultBranchProtection(): Promise<DefaultBranchProtection> {
    if (this.failProtectionInspect || this.failInspectDefaultBranchProtection) {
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
    _repoFullName: string,
    sha: string,
  ): Promise<boolean> {
    return this.mergedShas.has(sha);
  }

  async listCommitFiles(
    _installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<PullRequestFile[]> {
    if (this.failApi || this.failListCommitFiles) {
      throw new Error('github unavailable');
    }
    return this.commitFiles.get(`${repoFullName}:${sha}`) ?? [];
  }

  async resolveRef(
    _installationId: number,
    repoFullName: string,
    ref: string,
  ): Promise<string | null> {
    if (this.failResolveRef) {
      throw new Error('github unavailable');
    }
    return (
      this.refs.get(`${repoFullName}:${ref}`) ??
      (/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref) ? ref : null)
    );
  }

  async getPullRequest(
    _installationId: number,
    repoFullName: string,
    prNumber: number,
  ): Promise<PullRequestHead | null> {
    if (this.failGetPullRequest) {
      throw new Error('github unavailable');
    }
    return this.pulls.get(`${repoFullName}#${prNumber}`) ?? null;
  }

  async listOpenPullRequests(
    _installationId: number,
    repoFullName: string,
  ): Promise<OpenPullRequestListing> {
    if (this.failListOpenPullRequests) {
      throw new Error('github unavailable');
    }
    const repo = [...this.repos.values()].find((item) => item.full_name === repoFullName);
    const pulls: OpenPullRequest[] = [];
    for (const [key, pull] of this.pulls) {
      if (key !== `${repoFullName}#${pull.number}` || (pull.state ?? 'open') !== 'open') {
        continue;
      }
      const origin = this.pullOrigins.get(key);
      pulls.push({
        number: pull.number,
        head_sha: pull.head_sha,
        head_branch: pull.head_branch,
        head_repo_id: origin ? origin.head_repo_id : (repo?.id ?? null),
        base_branch: pull.base_branch ?? 'main',
        author_id: origin?.author_id ?? null,
        updated_at: pull.updated_at ?? null,
      });
    }
    return { pulls, complete: this.openPullListingComplete };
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

  async compareCommits(
    _installationId: number,
    repoFullName: string,
    base: string,
    head: string,
  ): Promise<{ files: PullRequestFile[]; truncated: boolean }> {
    if (this.failCompareCommits) {
      throw new Error('github unavailable');
    }
    const files = this.compares.get(`${repoFullName}:${base}...${head}`);
    if (!files) {
      throw new Error('github compare missing');
    }
    return { files: [...files], truncated: files.length >= 300 };
  }
}
