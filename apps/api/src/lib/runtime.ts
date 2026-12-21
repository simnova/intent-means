import { createDb } from '@intentmeans/db';
import { createRuntime, type Runtime } from '@intentmeans/engine';
import { type GithubClient, LiveGithubClient } from '@intentmeans/github';

let runtimePromise: Promise<Runtime> | undefined;

function createGithub(): GithubClient {
  const appId = process.env.GITHUB_APP_ID;
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (appId && privateKey) {
    return new LiveGithubClient(appId, privateKey);
  }
  return new LiveGithubClient('0', '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----');
}

export async function getRuntime(): Promise<Runtime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const db = await createDb();
      return createRuntime(db, createGithub(), {
        webhookSecret: process.env.GITHUB_WEBHOOK_SECRET ?? 'dev-webhook-secret',
        operatorSecret: process.env.INTENTMEANS_OPERATOR_SECRET,
        githubAppId: process.env.GITHUB_APP_ID,
        cronSecret: process.env.CRON_SECRET,
      });
    })();
  }
  return runtimePromise;
}
