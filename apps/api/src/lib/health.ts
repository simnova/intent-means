import { createDb, isProductionRuntime, pingDb } from '@intentmeans/db';
import { githubConfigured } from './runtime';

export type HealthReport = {
  ok: boolean;
  service: 'intentmeans';
  milestone: 'M1.1';
  database: {
    ok: boolean;
    backend: 'postgres' | 'pglite' | 'unconfigured';
    error?: string;
  };
  github: {
    configured: boolean;
  };
  webhook: {
    configured: boolean;
  };
  cron: {
    configured: boolean;
  };
  operator: {
    configured: boolean;
  };
};

export async function getHealth(): Promise<HealthReport> {
  const production = isProductionRuntime();
  const report: HealthReport = {
    ok: false,
    service: 'intentmeans',
    milestone: 'M1.1',
    database: { ok: false, backend: 'unconfigured' },
    github: { configured: githubConfigured() },
    webhook: { configured: Boolean(process.env.GITHUB_WEBHOOK_SECRET?.trim()) },
    cron: { configured: Boolean(process.env.CRON_SECRET?.trim()) },
    operator: { configured: Boolean(process.env.INTENTMEANS_OPERATOR_SECRET?.trim()) },
  };

  try {
    const db = await createDb();
    try {
      await pingDb(db);
      report.database = {
        ok: true,
        backend: process.env.DATABASE_URL?.trim() ? 'postgres' : 'pglite',
      };
    } finally {
      await db.close();
    }
  } catch (error) {
    report.database = {
      ok: false,
      backend: 'unconfigured',
      error: error instanceof Error ? error.message : 'database unavailable',
    };
  }

  const secretsOk =
    !production ||
    (report.webhook.configured && report.cron.configured && report.operator.configured);
  report.ok = report.database.ok && secretsOk;
  return report;
}
