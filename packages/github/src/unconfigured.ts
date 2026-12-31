import { IntentMeansError, type PathTreeLookup } from '@intentmeans/kernel';
import type {
  BranchProtectionAudit,
  CheckRunInput,
  GithubClient,
  GithubRepo,
  GithubUser,
  OpenPullRequestListing,
  PullRequestFile,
  PullRequestHead,
} from './client.js';
import type { DefaultBranchProtection } from './protection.js';

async function githubFetch(url: string, token: string): Promise<Response> {
  return fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
}

function isGithubOutageResponse(response: Response): boolean {
  if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
    return true;
  }
  if (response.status !== 403) {
    return false;
  }
  if (response.headers?.get('retry-after')?.trim()) {
    return true;
  }
  return response.headers?.get('x-ratelimit-remaining')?.trim() === '0';
}

function githubUnavailable(status?: number, operation = 'repo lookup'): IntentMeansError {
  return new IntentMeansError(
    'SERVICE_UNAVAILABLE',
    status === undefined
      ? `GitHub ${operation} failed: network error`
      : `GitHub ${operation} failed: ${status}`,
  );
}

function unconfigured(): never {
  throw new IntentMeansError('SERVICE_UNAVAILABLE', 'GitHub App is not configured');
}

export class UnconfiguredGithubClient implements GithubClient, PathTreeLookup {
  async getAuthenticatedUser(oauthToken: string): Promise<GithubUser> {
    const response = await githubFetch('https://api.github.com/user', oauthToken);
    if (!response.ok) {
      throw new Error(`GitHub OAuth user lookup failed: ${response.status}`);
    }
    const body = (await response.json()) as { id: number; login: string };
    return { id: body.id, login: body.login };
  }

  async getUserByLogin(oauthToken: string, login: string): Promise<GithubUser | null> {
    let response: Response;
    try {
      response = await githubFetch(
        `https://api.github.com/users/${encodeURIComponent(login)}`,
        oauthToken,
      );
    } catch {
      throw githubUnavailable(undefined, 'user lookup');
    }
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      if (isGithubOutageResponse(response)) {
        throw githubUnavailable(response.status, 'user lookup');
      }
      throw new Error(`GitHub user lookup failed: ${response.status}`);
    }
    const body = (await response.json()) as { id: number; login: string; type?: string };
    return { id: body.id, login: body.login, type: body.type };
  }

  async getRepo(oauthToken: string, githubRepoId: number): Promise<GithubRepo> {
    let response: Response;
    try {
      response = await githubFetch(
        `https://api.github.com/repositories/${githubRepoId}`,
        oauthToken,
      );
    } catch {
      throw githubUnavailable();
    }
    if (!response.ok) {
      if (isGithubOutageResponse(response)) {
        throw githubUnavailable(response.status);
      }
      throw new Error(`GitHub repo lookup failed: ${response.status}`);
    }
    const body = (await response.json()) as {
      id: number;
      full_name: string;
      default_branch: string;
      archived: boolean;
    };
    return {
      id: body.id,
      full_name: body.full_name,
      default_branch: body.default_branch,
      archived: body.archived,
    };
  }

  async userIsAdmin(oauthToken: string, githubRepoId: number): Promise<boolean> {
    const repo = await this.getRepo(oauthToken, githubRepoId);
    let response: Response;
    try {
      response = await githubFetch(`https://api.github.com/repos/${repo.full_name}`, oauthToken);
    } catch {
      throw githubUnavailable();
    }
    if (!response.ok) {
      if (isGithubOutageResponse(response)) {
        throw githubUnavailable(response.status);
      }
      return false;
    }
    const body = (await response.json()) as { permissions?: { admin?: boolean } };
    return body.permissions?.admin === true;
  }

  async userCanReadRepo(oauthToken: string, githubRepoId: number): Promise<boolean> {
    try {
      await this.getRepo(oauthToken, githubRepoId);
      return true;
    } catch (error) {
      if (error instanceof IntentMeansError && error.code === 'SERVICE_UNAVAILABLE') {
        throw error;
      }
      return false;
    }
  }

  async installationOwnsRepo(): Promise<boolean> {
    unconfigured();
  }

  async getCommitTreeOid(): Promise<string> {
    unconfigured();
  }

  async getObject(): Promise<{ oid: string; typename: string } | null> {
    unconfigured();
  }

  async listPullRequestFiles(): Promise<PullRequestFile[]> {
    unconfigured();
  }

  async listCommitFiles(): Promise<PullRequestFile[]> {
    unconfigured();
  }

  async upsertCheckRun(_installationId: number, _input: CheckRunInput): Promise<number> {
    unconfigured();
  }

  async auditBranchProtection(): Promise<BranchProtectionAudit> {
    unconfigured();
  }

  async inspectDefaultBranchProtection(): Promise<DefaultBranchProtection> {
    unconfigured();
  }

  async findMergedPullBySha(): Promise<boolean> {
    unconfigured();
  }

  async resolveRef(): Promise<string | null> {
    unconfigured();
  }

  async getPullRequest(): Promise<PullRequestHead | null> {
    unconfigured();
  }

  async listOpenPullRequests(): Promise<OpenPullRequestListing> {
    unconfigured();
  }

  async createIssueComment(): Promise<void> {
    unconfigured();
  }

  async getCommitParents(): Promise<string[]> {
    unconfigured();
  }

  async compareCommits(): Promise<{ files: PullRequestFile[]; truncated: boolean }> {
    unconfigured();
  }
}
