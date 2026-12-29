import {
  getDb,
  isProductionRuntime,
  pingDb,
  readLastReconcileAt,
  resolveDatabaseTarget,
} from '@intentmeans/db';
import { githubConfigured } from './runtime';

export type HealthReport = {
  ok: boolean;
  service: 'intentmeans';
  milestone: 'M1.1';
  commit: string | null;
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
  reconcile: {
    last_success_at: string | null;
  };
};

export async function getHealth(): Promise<HealthReport> {
  const production = isProductionRuntime();
  const report: HealthReport = {
    ok: false,
    service: 'intentmeans',
    milestone: 'M1.1',
    commit: process.env.INTENTMEANS_COMMIT?.trim() ? process.env.INTENTMEANS_COMMIT.trim() : null,
    database: { ok: false, backend: 'unconfigured' },
    github: { configured: githubConfigured() },
    webhook: { configured: Boolean(process.env.GITHUB_WEBHOOK_SECRET?.trim()) },
    cron: { configured: Boolean(process.env.CRON_SECRET?.trim()) },
    operator: { configured: Boolean(process.env.INTENTMEANS_OPERATOR_SECRET?.trim()) },
    reconcile: { last_success_at: null },
  };

  try {
    const db = await getDb();
    await pingDb(db);
    report.database = {
      ok: true,
      backend: resolveDatabaseTarget().kind,
    };
    report.reconcile.last_success_at = await readLastReconcileAt(db);
  } catch (error) {
    console.error(
      'intentmeans health database check failed',
      error instanceof Error ? error.message : error,
    );
    report.database = {
      ok: false,
      backend: 'unconfigured',
      error: 'database unavailable',
    };
  }

  const secretsOk =
    !production ||
    (report.webhook.configured && report.cron.configured && report.operator.configured);
  report.ok = report.database.ok && secretsOk;
  return report;
}
