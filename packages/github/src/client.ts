import { createPrivateKey, createSign } from 'node:crypto';
import { IntentMeansError, type PathTreeLookup } from '@intentmeans/kernel';
import {
  type BranchRule,
  type ClassicBranchProtection,
  type DefaultBranchProtection,
  evaluateDefaultBranchProtection,
  type FetchOutcome,
  parseBranchRules,
  parseClassicBranchProtection,
  parseRepositoryRulesets,
  type RepositoryRuleset,
  requiredCheckPinned,
} from './protection.js';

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

export type PullRequestFile = {
  filename: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  previous_filename?: string;
  sha?: string;
};

export type CheckRunInput = {
  owner: string;
  repo: string;
  headSha: string;
  conclusion: 'success' | 'failure' | 'action_required';
  summary: string;
  checkRunId?: number | null;
  checkName?: string;
};

export type BranchProtectionAudit = {
  ok: boolean;
  reasons: string[];
  unknown?: boolean;
};

export type PullRequestHead = {
  number: number;
  head_sha: string;
  head_branch: string;
  base_branch?: string;
  state?: string;
  updated_at?: string | null;
  html_url: string;
};

export type OpenPullRequest = {
  number: number;
  head_sha: string;
  head_branch: string;
  /** Null when the fork that held the head branch was deleted. */
  head_repo_id: number | null;
  base_branch: string;
  /** Null when GitHub does not name an author. */
  author_id: number | null;
  updated_at: string | null;
};

export type OpenPullRequestListing = {
  pulls: OpenPullRequest[];
  /** False when the page cap was reached before the last page. */
  complete: boolean;
};

const MAX_OPEN_PULL_PAGES = 30;

export interface GithubClient extends PathTreeLookup {
  getAuthenticatedUser(oauthToken: string): Promise<GithubUser>;
  getUserByLogin(oauthToken: string, login: string): Promise<GithubUser | null>;
  getRepo(oauthToken: string, githubRepoId: number): Promise<GithubRepo>;
  userIsAdmin(oauthToken: string, githubRepoId: number): Promise<boolean>;
  userCanReadRepo(oauthToken: string, githubRepoId: number): Promise<boolean>;
  installationOwnsRepo(installationId: number, githubRepoId: number): Promise<boolean>;
  listPullRequestFiles(
    installationId: number,
    repoFullName: string,
    prNumber: number,
  ): Promise<PullRequestFile[]>;
  listCommitFiles(
    installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<PullRequestFile[]>;
  upsertCheckRun(installationId: number, input: CheckRunInput): Promise<number>;
  auditBranchProtection(
    installationId: number,
    repoFullName: string,
    defaultBranch: string,
    appId: number,
  ): Promise<BranchProtectionAudit>;
  inspectDefaultBranchProtection(
    installationId: number,
    repoFullName: string,
    defaultBranch: string,
  ): Promise<DefaultBranchProtection>;
  /** True only when `sha` itself is a merged PR's `merge_commit_sha`; parents are never consulted. */
  findMergedPullBySha(installationId: number, repoFullName: string, sha: string): Promise<boolean>;
  resolveRef(installationId: number, repoFullName: string, ref: string): Promise<string | null>;
  getPullRequest(
    installationId: number,
    repoFullName: string,
    prNumber: number,
  ): Promise<PullRequestHead | null>;
  /** Reads every page of open PRs, up to a page cap. Throws when any page cannot be read. */
  listOpenPullRequests(
    installationId: number,
    repoFullName: string,
  ): Promise<OpenPullRequestListing>;
  createIssueComment(
    installationId: number,
    repoFullName: string,
    issueNumber: number,
    body: string,
  ): Promise<void>;
  getCommitParents(installationId: number, repoFullName: string, sha: string): Promise<string[]>;
  compareCommits(
    installationId: number,
    repoFullName: string,
    base: string,
    head: string,
  ): Promise<{ files: PullRequestFile[]; truncated: boolean }>;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function createGithubAppJwt(
  appId: string,
  privateKeyPem: string,
  now = Math.floor(Date.now() / 1000),
): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      iat: now - 30,
      exp: now + 540,
      iss: appId,
    }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(createPrivateKey(privateKeyPem));
  return `${header}.${payload}.${base64url(signature)}`;
}

async function githubFetch(url: string, token: string, init?: RequestInit): Promise<Response> {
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

export class LiveGithubClient implements GithubClient {
  constructor(
    private readonly appId: string,
    private readonly privateKeyPem: string,
  ) {}

  private jwt(): string {
    return createGithubAppJwt(this.appId, this.privateKeyPem);
  }

  private async installationToken(installationId: number): Promise<string> {
    const response = await githubFetch(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      this.jwt(),
      { method: 'POST' },
    );
    if (!response.ok) {
      throw new Error(`GitHub installation token failed: ${response.status}`);
    }
    const body = (await response.json()) as { token: string };
    return body.token;
  }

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

  async installationOwnsRepo(installationId: number, githubRepoId: number): Promise<boolean> {
    const token = await this.installationToken(installationId);
    const maxPages = 1000;
    for (let page = 1; page <= maxPages; page += 1) {
      const response = await githubFetch(
        `https://api.github.com/installation/repositories?per_page=100&page=${page}`,
        token,
      );
      if (!response.ok) {
        return false;
      }
      const body = (await response.json()) as { repositories?: Array<{ id: number }> };
      const repositories = body.repositories ?? [];
      if (repositories.some((repo) => repo.id === githubRepoId)) {
        return true;
      }
      if (repositories.length < 100) {
        return false;
      }
    }
    throw new Error(
      `GitHub installation repositories paging exceeded ${maxPages} pages for installation ${installationId}`,
    );
  }

  async getCommitTreeOid(githubRepoId: number, headSha: string): Promise<string> {
    throw new Error(
      `LiveGithubClient.getCommitTreeOid requires installation context for repo ${githubRepoId} ${headSha}`,
    );
  }

  async getObject(
    githubRepoId: number,
    expression: string,
  ): Promise<{ oid: string; typename: string } | null> {
    throw new Error(
      `LiveGithubClient.getObject requires installation context for repo ${githubRepoId} ${expression}`,
    );
  }

  async getCommitTreeOidForRepo(
    installationId: number,
    repoFullName: string,
    headSha: string,
  ): Promise<string> {
    if (!/^([0-9a-f]{7,40}|[0-9a-f]{64})$/i.test(headSha)) {
      throw new Error('Malformed head_sha for commit lookup');
    }
    const token = await this.installationToken(installationId);
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/git/commits/${headSha}`,
      token,
    );
    if (!response.ok) {
      throw new Error(`GitHub commit lookup failed: ${response.status}`);
    }
    const body = (await response.json()) as { tree: { sha: string } };
    return body.tree.sha;
  }

  async getObjectForRepo(
    installationId: number,
    repoFullName: string,
    expression: string,
  ): Promise<{ oid: string; typename: string } | null> {
    const token = await this.installationToken(installationId);
    const [owner, name] = repoFullName.split('/');
    const response = await githubFetch('https://api.github.com/graphql', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `query($owner:String!, $name:String!, $expression:String!) {
          repository(owner:$owner, name:$name) {
            object(expression:$expression) { oid __typename }
          }
        }`,
        variables: { owner, name, expression },
      }),
    });
    if (!response.ok) {
      throw new Error(`GitHub GraphQL failed: ${response.status}`);
    }
    const body = (await response.json()) as {
      errors?: unknown;
      data?: { repository?: { object?: { oid: string; __typename: string } | null } };
    };
    if (body.errors) {
      throw new Error('GitHub GraphQL returned errors');
    }
    const object = body.data?.repository?.object;
    if (!object) {
      return null;
    }
    return { oid: object.oid, typename: object.__typename };
  }

  async listPullRequestFiles(
    installationId: number,
    repoFullName: string,
    prNumber: number,
  ): Promise<PullRequestFile[]> {
    const token = await this.installationToken(installationId);
    const files: PullRequestFile[] = [];
    for (let page = 1; page <= 30; page += 1) {
      const response = await githubFetch(
        `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/files?per_page=100&page=${page}`,
        token,
      );
      if (!response.ok) {
        throw new Error(`GitHub PR files failed: ${response.status}`);
      }
      const batch = (await response.json()) as Array<{
        filename: string;
        status: PullRequestFile['status'];
        previous_filename?: string;
        sha?: string;
      }>;
      files.push(
        ...batch.map((file) => ({
          filename: file.filename,
          status: file.status,
          ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
          ...(file.sha ? { sha: file.sha } : {}),
        })),
      );
      if (batch.length < 100) {
        break;
      }
      if (files.length >= 3000) {
        break;
      }
    }
    return files;
  }

  async upsertCheckRun(installationId: number, input: CheckRunInput): Promise<number> {
    const token = await this.installationToken(installationId);
    const checkName = input.checkName ?? 'IntentMeans / Scope Gate';
    const payload = {
      name: checkName,
      head_sha: input.headSha,
      status: 'completed',
      conclusion: input.conclusion,
      output: {
        title: checkName,
        summary: input.summary,
      },
    };
    if (input.checkRunId) {
      const response = await githubFetch(
        `https://api.github.com/repos/${input.owner}/${input.repo}/check-runs/${input.checkRunId}`,
        token,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!response.ok) {
        throw new Error(`GitHub check run update failed: ${response.status}`);
      }
      return input.checkRunId;
    }
    const response = await githubFetch(
      `https://api.github.com/repos/${input.owner}/${input.repo}/check-runs`,
      token,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub check run create failed: ${response.status}`);
    }
    const body = (await response.json()) as { id: number };
    return body.id;
  }

  private async fetchClassicProtection(
    token: string,
    repoFullName: string,
    defaultBranch: string,
  ): Promise<FetchOutcome<ClassicBranchProtection | null> & { raw?: Record<string, unknown> }> {
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/branches/${encodeURIComponent(defaultBranch)}/protection`,
      token,
    );
    if (response.status === 404) {
      return { kind: 'missing' };
    }
    if (!response.ok) {
      return { kind: 'unavailable', status: response.status };
    }
    const raw = (await response.json()) as Record<string, unknown>;
    return { kind: 'ok', value: parseClassicBranchProtection(raw), raw };
  }

  private async fetchBranchRules(
    token: string,
    repoFullName: string,
    defaultBranch: string,
  ): Promise<FetchOutcome<BranchRule[]>> {
    const rules: BranchRule[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const response = await githubFetch(
        `https://api.github.com/repos/${repoFullName}/rules/branches/${encodeURIComponent(defaultBranch)}?per_page=100&page=${page}`,
        token,
      );
      if (response.status === 404) {
        return page === 1 ? { kind: 'ok', value: [] } : { kind: 'ok', value: rules };
      }
      if (!response.ok) {
        return { kind: 'unavailable', status: response.status };
      }
      const batch = parseBranchRules(await response.json());
      rules.push(...batch);
      if (batch.length < 100) {
        break;
      }
    }
    return { kind: 'ok', value: rules };
  }

  private async fetchRepositoryRulesets(
    token: string,
    repoFullName: string,
  ): Promise<FetchOutcome<RepositoryRuleset[]>> {
    const listed: RepositoryRuleset[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const response = await githubFetch(
        `https://api.github.com/repos/${repoFullName}/rulesets?per_page=100&page=${page}`,
        token,
      );
      if (response.status === 404) {
        return { kind: 'ok', value: listed };
      }
      if (!response.ok) {
        return { kind: 'unavailable', status: response.status };
      }
      const batch = parseRepositoryRulesets(await response.json());
      for (const summary of batch) {
        if (typeof summary.id !== 'number') {
          listed.push(summary);
          continue;
        }
        const detail = await githubFetch(
          `https://api.github.com/repos/${repoFullName}/rulesets/${summary.id}`,
          token,
        );
        if (!detail.ok) {
          listed.push(summary);
          continue;
        }
        listed.push(parseRepositoryRulesets([await detail.json()])[0] ?? summary);
      }
      if (batch.length < 100) {
        break;
      }
    }
    return { kind: 'ok', value: listed };
  }

  async inspectDefaultBranchProtection(
    installationId: number,
    repoFullName: string,
    defaultBranch: string,
  ): Promise<DefaultBranchProtection> {
    const token = await this.installationToken(installationId);
    const [classic, rules, rulesets] = await Promise.all([
      this.fetchClassicProtection(token, repoFullName, defaultBranch),
      this.fetchBranchRules(token, repoFullName, defaultBranch),
      this.fetchRepositoryRulesets(token, repoFullName),
    ]);
    return evaluateDefaultBranchProtection({
      classic:
        classic.kind === 'ok'
          ? { kind: 'ok', value: classic.value }
          : classic.kind === 'missing'
            ? { kind: 'missing' }
            : { kind: 'unavailable', status: classic.status },
      rules,
      rulesets,
      defaultBranch,
    });
  }

  async auditBranchProtection(
    installationId: number,
    repoFullName: string,
    defaultBranch: string,
    appId: number,
  ): Promise<BranchProtectionAudit> {
    const token = await this.installationToken(installationId);
    const [classic, rules, rulesets] = await Promise.all([
      this.fetchClassicProtection(token, repoFullName, defaultBranch),
      this.fetchBranchRules(token, repoFullName, defaultBranch),
      this.fetchRepositoryRulesets(token, repoFullName),
    ]);
    const protection = evaluateDefaultBranchProtection({
      classic:
        classic.kind === 'ok'
          ? { kind: 'ok', value: classic.value }
          : classic.kind === 'missing'
            ? { kind: 'missing' }
            : { kind: 'unavailable', status: classic.status },
      rules,
      rulesets,
      defaultBranch,
    });
    const reasons: string[] = [];
    if (protection.status !== 'protected') {
      reasons.push(...protection.reasons);
    }

    const classicBody =
      classic.kind === 'ok' && classic.raw
        ? (classic.raw as {
            required_status_checks?: {
              strict?: boolean;
              checks?: Array<{ context: string; app_id?: number }>;
            };
            required_pull_request_reviews?: unknown;
            enforce_admins?: { enabled?: boolean };
            allow_force_pushes?: { enabled?: boolean };
            allow_deletions?: { enabled?: boolean };
          })
        : null;
    const effectiveRules = [...(rules.kind === 'ok' ? rules.value : [])];
    const pinned = requiredCheckPinned({
      classic: classic.kind === 'ok' ? classic.value : null,
      rules: effectiveRules,
      checkName: 'IntentMeans / Scope Gate',
      appId,
    });
    if (!pinned) {
      reasons.push('required check IntentMeans / Scope Gate is not pinned to this app_id');
    }

    let unknown =
      classic.kind === 'unavailable' ||
      rules.kind === 'unavailable' ||
      (rulesets !== undefined && rulesets.kind === 'unavailable');

    const classicHasPrReviews = classicBody?.required_pull_request_reviews != null;
    const rulesetHasPrRule = effectiveRules.some((rule) => rule.type === 'pull_request');
    if (!classicHasPrReviews && !rulesetHasPrRule) {
      reasons.push('required pull request reviews must be enabled');
    }

    const classicStrict = classicBody?.required_status_checks?.strict === true;
    const rulesetStrict = effectiveRules.some(
      (rule) =>
        rule.type === 'required_status_checks' &&
        rule.parameters?.strict_required_status_checks_policy === true,
    );

    const pinnedClassic =
      (classic.kind === 'ok' &&
        (classic.value?.required_status_checks?.checks ?? []).some(
          (check) => check.context === 'IntentMeans / Scope Gate' && check.app_id === appId,
        )) === true;
    const pinnedRulesetIds = new Set<number>();
    const pinnedRulesetStrict = new Map<number, boolean>();
    let missingRulesetId = false;
    for (const rule of effectiveRules) {
      if (rule.type !== 'required_status_checks') continue;
      const checks = rule.parameters?.required_status_checks;
      if (!Array.isArray(checks)) continue;
      if (
        checks.some(
          (check: unknown) =>
            typeof check === 'object' &&
            check !== null &&
            (check as { context?: unknown }).context === 'IntentMeans / Scope Gate' &&
            (check as { integration_id?: unknown }).integration_id === appId,
        )
      ) {
        if (typeof rule.ruleset_id !== 'number') {
          missingRulesetId = true;
          unknown = true;
          reasons.push('ruleset id missing');
          continue;
        }
        pinnedRulesetIds.add(rule.ruleset_id);
        const strict = rule.parameters?.strict_required_status_checks_policy === true;
        const prev = pinnedRulesetStrict.get(rule.ruleset_id);
        pinnedRulesetStrict.set(rule.ruleset_id, prev === undefined ? strict : prev && strict);
      }
    }
    if (pinnedClassic && !classicStrict) {
      reasons.push('branches must be up to date');
    }
    for (const id of pinnedRulesetIds) {
      if (pinnedRulesetStrict.get(id) !== true) {
        reasons.push('branches must be up to date');
      }
    }
    if (!pinnedClassic && pinnedRulesetIds.size === 0 && !missingRulesetId) {
      if (!classicStrict && !rulesetStrict) {
        reasons.push('branches must be up to date');
      }
    }

    const classicAdmins = classicBody?.enforce_admins?.enabled === true;
    if (pinnedClassic && !classicAdmins) {
      reasons.push('enforce_admins must be enabled');
    }

    if (rulesets?.kind === 'ok') {
      for (const id of pinnedRulesetIds) {
        const rs = rulesets.value.find((r) => r.id === id);
        if (!rs) {
          unknown = true;
          reasons.push('ruleset details unavailable');
          continue;
        }
        if (!Array.isArray(rs.bypass_actors)) {
          unknown = true;
          reasons.push('ruleset bypass_actors must be present');
          continue;
        }
        if (rs.bypass_actors.length > 0) {
          reasons.push('ruleset bypass_actors must be empty');
        }
      }
    } else if (pinnedRulesetIds.size > 0) {
      unknown = true;
    }

    const classicForceBlocked =
      classicBody !== null && classicBody.allow_force_pushes?.enabled !== true;
    const rulesetForceBlocked = effectiveRules.some((rule) => rule.type === 'non_fast_forward');
    if (!classicForceBlocked && !rulesetForceBlocked) {
      reasons.push('force pushes must be blocked');
    }

    const classicDeleteBlocked =
      classicBody !== null && classicBody.allow_deletions?.enabled !== true;
    const rulesetDeleteBlocked = effectiveRules.some((rule) => rule.type === 'deletion');
    if (!classicDeleteBlocked && !rulesetDeleteBlocked) {
      reasons.push('branch deletions must be blocked');
    }

    if (!classicBody && effectiveRules.length === 0 && protection.status !== 'protected') {
      reasons.push('branch protection missing');
    }
    return { ok: reasons.length === 0, reasons, unknown };
  }

  async findMergedPullBySha(
    installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<boolean> {
    const token = await this.installationToken(installationId);
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/commits/${sha}/pulls`,
      token,
    );
    if (!response.ok) {
      if (response.status === 404 || response.status === 422) {
        return false;
      }
      throw new Error(`GitHub merged pull lookup failed: ${response.status}`);
    }
    const pulls = (await response.json()) as Array<{
      merged_at: string | null;
      merge_commit_sha: string | null;
    }>;
    return pulls.some((pull) => pull.merged_at !== null && pull.merge_commit_sha === sha);
  }

  async listCommitFiles(
    installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<PullRequestFile[]> {
    const token = await this.installationToken(installationId);
    const files: PullRequestFile[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= 30; page += 1) {
      const response = await githubFetch(
        `https://api.github.com/repos/${repoFullName}/commits/${sha}?per_page=100&page=${page}`,
        token,
      );
      if (!response.ok) {
        throw new Error(`GitHub commit files failed: ${response.status}`);
      }
      const body = (await response.json()) as {
        files?: Array<{
          filename: string;
          status: PullRequestFile['status'];
          previous_filename?: string;
          sha?: string;
        }>;
      };
      const batch = body.files ?? [];
      let added = 0;
      for (const file of batch) {
        const key = `${file.status}:${file.previous_filename ?? ''}:${file.filename}:${file.sha ?? ''}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        files.push({
          filename: file.filename,
          status: file.status,
          ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
          ...(file.sha ? { sha: file.sha } : {}),
        });
        added += 1;
      }
      if (batch.length < 100 || added === 0) {
        break;
      }
    }
    return files;
  }

  async resolveRef(
    installationId: number,
    repoFullName: string,
    ref: string,
  ): Promise<string | null> {
    const token = await this.installationToken(installationId);
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/commits/${encodeURIComponent(ref)}`,
      token,
    );
    if (!response.ok) {
      if (response.status === 404 || response.status === 422) {
        return null;
      }
      throw new IntentMeansError(
        'SERVICE_UNAVAILABLE',
        `GitHub ref resolution failed: ${response.status}`,
      );
    }
    const body = (await response.json()) as { sha?: string };
    return typeof body.sha === 'string' ? body.sha : null;
  }

  async getPullRequest(
    installationId: number,
    repoFullName: string,
    prNumber: number,
  ): Promise<PullRequestHead | null> {
    const token = await this.installationToken(installationId);
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}`,
      token,
    );
    if (!response.ok) {
      throw new Error(`GitHub pull request lookup failed: ${response.status}`);
    }
    const body = (await response.json()) as {
      number: number;
      html_url: string;
      state?: string;
      base?: { ref?: string };
      updated_at?: string;
      head: { sha: string; ref: string };
    };
    return {
      number: body.number,
      head_sha: body.head.sha,
      head_branch: body.head.ref,
      base_branch: body.base?.ref,
      state: body.state,
      updated_at: body.updated_at ?? null,
      html_url: body.html_url,
    };
  }

  async listOpenPullRequests(
    installationId: number,
    repoFullName: string,
  ): Promise<OpenPullRequestListing> {
    const token = await this.installationToken(installationId);
    // A PR that moves between pages while they are read can be listed twice.
    const pulls = new Map<number, OpenPullRequest>();
    for (let page = 1; page <= MAX_OPEN_PULL_PAGES; page += 1) {
      // Oldest first, so a PR opened meanwhile lands at the end instead of shifting pages.
      const response = await githubFetch(
        `https://api.github.com/repos/${repoFullName}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`,
        token,
      );
      if (!response.ok) {
        throw new Error(`GitHub open pull requests failed: ${response.status}`);
      }
      const batch = (await response.json()) as Array<{
        number: number;
        updated_at?: string;
        user: { id: number } | null;
        head: { sha: string; ref: string; repo: { id: number } | null };
        base: { ref: string };
      }>;
      for (const pull of batch) {
        pulls.set(pull.number, {
          number: pull.number,
          head_sha: pull.head.sha,
          head_branch: pull.head.ref,
          head_repo_id: pull.head.repo?.id ?? null,
          base_branch: pull.base.ref,
          author_id: pull.user?.id ?? null,
          updated_at: pull.updated_at ?? null,
        });
      }
      if (batch.length < 100) {
        return { pulls: [...pulls.values()], complete: true };
      }
    }
    return { pulls: [...pulls.values()], complete: false };
  }

  async createIssueComment(
    installationId: number,
    repoFullName: string,
    issueNumber: number,
    body: string,
  ): Promise<void> {
    const token = await this.installationToken(installationId);
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/issues/${issueNumber}/comments`,
      token,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub issue comment failed: ${response.status}`);
    }
  }

  async getCommitParents(
    installationId: number,
    repoFullName: string,
    sha: string,
  ): Promise<string[]> {
    const token = await this.installationToken(installationId);
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/commits/${sha}`,
      token,
    );
    if (!response.ok) {
      if (response.status === 404 || response.status === 422) {
        return [];
      }
      throw new Error(`GitHub commit parents lookup failed: ${response.status}`);
    }
    const body = (await response.json()) as { parents?: Array<{ sha: string }> };
    return (body.parents ?? []).map((parent) => parent.sha);
  }

  async compareCommits(
    installationId: number,
    repoFullName: string,
    base: string,
    head: string,
  ): Promise<{ files: PullRequestFile[]; truncated: boolean }> {
    const token = await this.installationToken(installationId);
    const response = await githubFetch(
      `https://api.github.com/repos/${repoFullName}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      token,
    );
    if (!response.ok) {
      throw new Error(`GitHub compare failed: ${response.status}`);
    }
    const body = (await response.json()) as {
      files?: Array<{
        filename: string;
        status: PullRequestFile['status'];
        previous_filename?: string;
        sha?: string;
      }>;
    };
    const files = (body.files ?? []).map((file) => ({
      filename: file.filename,
      status: file.status,
      ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
      ...(file.sha ? { sha: file.sha } : {}),
    }));
    // GitHub returns at most 300 compare files, only on page 1.
    return { files, truncated: files.length >= 300 };
  }
}
