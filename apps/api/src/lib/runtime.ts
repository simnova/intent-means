import { createDb, isProductionRuntime, isPublishedHost } from '@intentmeans/db';
import { createRuntime, type Runtime } from '@intentmeans/engine';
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
  if (!isPublishedHost() && process.env.INTENTMEANS_LOCAL_GITHUB_FAKE === '1') {
    const fake = new FakeGithubClient();
    fake.seedUser('local-oauth', { id: 1, login: 'local-owner' });
    return fake;
  }
  const appId = process.env.GITHUB_APP_ID?.trim();
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (appId && privateKey) {
    return new LiveGithubClient(appId, privateKey);
  }
  return new UnconfiguredGithubClient();
}

export function resolveWebhookSecret(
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

export async function resetRuntimeForTests(): Promise<void> {
  runtimePromise = undefined;
}
