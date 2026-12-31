import type { SqlClient } from '@intentmeans/db';
import type { GithubClient } from '@intentmeans/github';
import { LiveGithubClient } from '@intentmeans/github';

type RuntimeConfig = {
  webhookSecret: string;
  operatorSecret?: string;
  githubAppId?: string;
  cronSecret?: string;
  autoReconcile?: boolean;
  directPushRetryMs?: number;
  requireOperatorSecret?: boolean;
};

export type Runtime = {
  db: SqlClient;
  github: GithubClient;
  config: RuntimeConfig;
};

export function createRuntime(db: SqlClient, github: GithubClient, config: RuntimeConfig): Runtime {
  return { db, github, config };
}

/** Local development has no real GitHub trees, so a wholly missing path set is tolerated there. */
export function toleratesMissingWatchPaths(): boolean {
  return (
    process.env.INTENTMEANS_LOCAL_GITHUB_FAKE === '1' ||
    process.env.INTENTMEANS_USE_PGLITE === '1' ||
    process.env.INTENTMEANS_DEV_UI === '1'
  );
}

export function pathLookupFor(
  github: GithubClient,
  installationId: number,
  repoFullName: string,
): {
  getCommitTreeOid(githubRepoId: number, headSha: string): Promise<string>;
  getObject(
    githubRepoId: number,
    expression: string,
  ): Promise<{ oid: string; typename: string } | null>;
} {
  if (github instanceof LiveGithubClient) {
    return {
      getCommitTreeOid: (_githubRepoId, headSha) =>
        github.getCommitTreeOidForRepo(installationId, repoFullName, headSha),
      getObject: (_githubRepoId, expression) =>
        github.getObjectForRepo(installationId, repoFullName, expression),
    };
  }
  return github;
}
