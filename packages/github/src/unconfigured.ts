import { IntentMeansError, type PathTreeLookup } from '@intentmeans/kernel';
import type {
  BranchProtectionAudit,
  CheckRunInput,
  GithubClient,
  OpenPullRequestListing,
  PullRequestFile,
  PullRequestHead,
} from './client.js';
import { OauthLookups } from './oauth-lookups.js';
import type { DefaultBranchProtection } from './protection.js';

function unconfigured(): never {
  throw new IntentMeansError('SERVICE_UNAVAILABLE', 'GitHub App is not configured');
}

export class UnconfiguredGithubClient extends OauthLookups implements GithubClient, PathTreeLookup {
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
