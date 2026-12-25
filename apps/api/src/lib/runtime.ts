import { createDb, isProductionRuntime, isPublishedHost } from '@intentmeans/db';
import { createRuntime, type Runtime, seedDemoGithub } from '@intentmeans/engine';
import {
  FakeGithubClient,
  type GithubClient,
  LiveGithubClient,
  UnconfiguredGithubClient,
} from '@intentmeans/github';

let runtimePromise: Promise<Runtime> | undefined;

export function githubConfigured(): boolean {
  return Boolean(process.env.GITHUB_APP_ID?.trim() && process.env.GITHUB_APP_PRIVATE_KEY?.trim());
}

function createGithub(): GithubClient {
  const localFake =
    !isPublishedHost() &&
    (process.env.INTENTMEANS_LOCAL_GITHUB_FAKE === '1' ||
      process.env.INTENTMEANS_USE_PGLITE === '1' ||
      process.env.INTENTMEANS_DEV_UI === '1');
  if (localFake && !githubConfigured()) {
    const fake = new FakeGithubClient();
    fake.seedUser('local-oauth', { id: 1, login: 'local-owner' });
    seedDemoGithub(fake);
    const fakeReposRaw = process.env.INTENTMEANS_LOCAL_FAKE_REPOS?.trim();
    if (fakeReposRaw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(fakeReposRaw);
      } catch (error) {
        throw new Error(
          `INTENTMEANS_LOCAL_FAKE_REPOS must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!Array.isArray(parsed)) {
        throw new Error('INTENTMEANS_LOCAL_FAKE_REPOS must be a JSON array');
      }
      const fakeRepos = parsed.map((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`INTENTMEANS_LOCAL_FAKE_REPOS[${index}] must be an object`);
        }
        const repo = entry as Record<string, unknown>;
        if (typeof repo.id !== 'number' || !Number.isSafeInteger(repo.id) || repo.id <= 0) {
          throw new Error(`INTENTMEANS_LOCAL_FAKE_REPOS[${index}].id must be a positive integer`);
        }
        if (typeof repo.full_name !== 'string' || repo.full_name.trim() === '') {
          throw new Error(
            `INTENTMEANS_LOCAL_FAKE_REPOS[${index}].full_name must be a non-empty string`,
          );
        }
        if (
          repo.default_branch !== undefined &&
          (typeof repo.default_branch !== 'string' || repo.default_branch.trim() === '')
        ) {
          throw new Error(
            `INTENTMEANS_LOCAL_FAKE_REPOS[${index}].default_branch must be a non-empty string`,
          );
        }
        if (
          repo.installation_id !== undefined &&
          (typeof repo.installation_id !== 'number' || !Number.isSafeInteger(repo.installation_id))
        ) {
          throw new Error(
            `INTENTMEANS_LOCAL_FAKE_REPOS[${index}].installation_id must be an integer`,
          );
        }
        if (repo.refs !== undefined) {
          if (!repo.refs || typeof repo.refs !== 'object' || Array.isArray(repo.refs)) {
            throw new Error(`INTENTMEANS_LOCAL_FAKE_REPOS[${index}].refs must be an object`);
          }
          for (const [refName, sha] of Object.entries(repo.refs as Record<string, unknown>)) {
            if (typeof sha !== 'string') {
              throw new Error(
                `INTENTMEANS_LOCAL_FAKE_REPOS[${index}].refs.${refName} must be a string`,
              );
            }
          }
        }
        return repo as {
          id: number;
          full_name: string;
          default_branch?: string;
          refs?: Record<string, string>;
          installation_id?: number;
        };
      });
      for (const repo of fakeRepos) {
        const defaultBranch = repo.default_branch ?? 'main';
        fake.seedRepo({
          id: repo.id,
          full_name: repo.full_name,
          default_branch: defaultBranch,
          archived: false,
          adminUsers: [1],
          installationId: repo.installation_id ?? 9001,
        });
        const refs = repo.refs ?? { [defaultBranch]: '1111111111111111111111111111111111111111' };
        for (const [refName, sha] of Object.entries(refs)) {
          fake.refs.set(`${repo.full_name}:${refName}`, String(sha));
        }
      }
    }
    return fake;
  }
  const appId = process.env.GITHUB_APP_ID?.trim();
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (appId && privateKey) {
    return new LiveGithubClient(appId, privateKey);
  }
  return new UnconfiguredGithubClient();
}

function resolveWebhookSecret(
  env: Record<string, string | undefined> = process.env,
  production = isProductionRuntime(env as NodeJS.ProcessEnv),
): string {
  const value = env.GITHUB_WEBHOOK_SECRET?.trim();
  if (value) {
    return value;
  }
  if (!production && env.INTENTMEANS_ALLOW_DEV_WEBHOOK_SECRET === '1') {
    return 'dev-webhook-secret';
  }
  throw new Error('GITHUB_WEBHOOK_SECRET is required');
}

function requiredSecret(name: string, production: boolean): string | undefined {
  const value = process.env[name]?.trim();
  if (value) {
    return value;
  }
  if (production) {
    return undefined;
  }
  return undefined;
}

export async function getRuntime(): Promise<Runtime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const production = isProductionRuntime();
      const webhookSecret = resolveWebhookSecret(process.env, production);
      const db = await createDb();
      return createRuntime(db, createGithub(), {
        webhookSecret,
        operatorSecret: process.env.INTENTMEANS_OPERATOR_SECRET?.trim() || undefined,
        githubAppId: process.env.GITHUB_APP_ID?.trim() || undefined,
        cronSecret: requiredSecret('CRON_SECRET', production),
        requireOperatorSecret: production,
      });
    })().catch((error: unknown) => {
      runtimePromise = undefined;
      throw error;
    });
  }
  return runtimePromise;
}
