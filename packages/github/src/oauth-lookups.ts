import { IntentMeansError } from '@intentmeans/kernel';

export type GithubUser = {
  id: number;
  login: string;
  type?: string;
};

export type GithubRepo = {
  id: number;
  full_name: string;
  default_branch: string;
  archived: boolean;
};

export async function githubFetch(
  url: string,
  token: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(30_000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init?.headers ?? {}),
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

/** Lookups made with the signed-in user's own token, so they need no GitHub App. */
export abstract class OauthLookups {
  async getAuthenticatedUser(oauthToken: string): Promise<GithubUser> {
    const response = await githubFetch('https://api.github.com/user', oauthToken);
    if (!response.ok) {
      throw new Error(`GitHub OAuth user lookup failed: ${response.status}`);
    }
    const body = (await response.json()) as { id: number; login: string; type?: string };
    return { id: body.id, login: body.login, type: body.type };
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
}
