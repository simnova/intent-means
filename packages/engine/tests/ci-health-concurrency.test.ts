import { createDb, type SqlClient } from '@intentmeans/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyDefaultBranchCiEvent } from '../src/repo-health.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PREVIOUS_GREEN_SHA = '0000000000000000000000000000000000000000';

type RepoRow = {
  ci_health_status: string;
  ci_last_green_sha: string | null;
  ci_last_checked_sha: string | null;
  ci_consecutive_red_count: number;
  ci_failing_checks: Array<{ name: string; url?: string }>;
};

describe('default-branch CI health under concurrent webhooks', () => {
  let db: SqlClient;
  // The row as both webhook deliveries loaded it before either was applied.
  let staleRepo: Record<string, unknown>;

  beforeEach(async () => {
    db = await createDb({ usePglite: true });
    await db.query(`INSERT INTO projects (id, name, profile) VALUES ($1, $2, $3::jsonb)`, [
      'proj-1',
      'Demo',
      '{}',
    ]);
    await db.query(
      `INSERT INTO project_repos
         (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch, ci_last_green_sha)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      ['repo-1', 'proj-1', 11, 22, 'simnova/demo', 'main', PREVIOUS_GREEN_SHA],
    );
    const rows = await db.query(`SELECT * FROM project_repos WHERE id = $1`, ['repo-1']);
    staleRepo = rows[0] as Record<string, unknown>;
  });

  afterEach(async () => {
    await db.close();
  });

  it('keeps a failing check when a success for another check arrives from the same stale row', async () => {
    const first = await applyDefaultBranchCiEvent(db, staleRepo, {
      headBranch: 'main',
      headSha: SHA,
      conclusion: 'failure',
      checkName: 'Check A',
      checkUrl: 'https://example.test/checks/a',
    });
    expect(first.alert).toBe('flipped_red');
    expect(first.health.default_branch_ci.status).toBe('red');

    const second = await applyDefaultBranchCiEvent(db, staleRepo, {
      headBranch: 'main',
      headSha: SHA,
      conclusion: 'success',
      checkName: 'Check B',
      checkUrl: 'https://example.test/checks/b',
    });
    expect(second.alert).toBeNull();
    expect(second.health.default_branch_ci.status).toBe('red');
    expect(second.health.default_branch_ci.failing_checks).toEqual([
      { name: 'Check A', url: 'https://example.test/checks/a' },
    ]);
    expect(second.health.default_branch_ci.last_green_sha).toBe(PREVIOUS_GREEN_SHA);

    const row = await loadRow();
    expect(row.ci_health_status).toBe('red');
    expect(row.ci_failing_checks).toEqual([
      { name: 'Check A', url: 'https://example.test/checks/a' },
    ]);
    expect(row.ci_last_green_sha).toBe(PREVIOUS_GREEN_SHA);
    expect(row.ci_last_checked_sha).toBe(SHA);
  });

  it('keeps both failing checks, counts one consecutive red, and emits one flipped_red alert', async () => {
    const first = await applyDefaultBranchCiEvent(db, staleRepo, {
      headBranch: 'main',
      headSha: SHA,
      conclusion: 'failure',
      checkName: 'Check A',
      checkUrl: 'https://example.test/checks/a',
    });
    const second = await applyDefaultBranchCiEvent(db, staleRepo, {
      headBranch: 'main',
      headSha: SHA,
      conclusion: 'failure',
      checkName: 'Check B',
      checkUrl: 'https://example.test/checks/b',
    });
    expect(first.alert).toBe('flipped_red');
    expect(second.alert).toBeNull();

    const row = await loadRow();
    expect(row.ci_health_status).toBe('red');
    expect(row.ci_failing_checks).toEqual([
      { name: 'Check A', url: 'https://example.test/checks/a' },
      { name: 'Check B', url: 'https://example.test/checks/b' },
    ]);
    expect(row.ci_consecutive_red_count).toBe(1);
    expect(row.ci_last_checked_sha).toBe(SHA);

    const alerts = await db.query(
      `SELECT payload FROM events WHERE kind = 'ci_health_alert' ORDER BY id ASC`,
    );
    expect(alerts).toHaveLength(1);
    expect((alerts[0]?.payload as { alert: string } | undefined)?.alert).toBe('flipped_red');
  });

  it('still ignores other-branch, missing-SHA, IntentMeans, and unrecognized-conclusion events', async () => {
    const events = [
      {
        headBranch: 'feat-auth',
        headSha: SHA,
        conclusion: 'failure',
        checkName: 'Check A',
      },
      { headBranch: 'main', headSha: null, conclusion: 'failure', checkName: 'Check A' },
      {
        headBranch: 'main',
        headSha: SHA,
        conclusion: 'failure',
        checkName: 'IntentMeans / scope',
      },
      { headBranch: 'main', headSha: SHA, conclusion: 'cancelled', checkName: 'Check A' },
    ];
    for (const event of events) {
      const result = await applyDefaultBranchCiEvent(db, staleRepo, event);
      expect(result.alert).toBeNull();
      expect(result.health.default_branch_ci.status).toBe('unknown');
    }

    const row = await loadRow();
    expect(row.ci_health_status).toBe('unknown');
    expect(row.ci_last_checked_sha).toBeNull();
    expect(row.ci_failing_checks).toEqual([]);
    const alerts = await db.query(`SELECT payload FROM events WHERE kind = 'ci_health_alert'`);
    expect(alerts).toHaveLength(0);
  });

  async function loadRow(): Promise<RepoRow> {
    const rows = await db.query(`SELECT * FROM project_repos WHERE id = $1`, ['repo-1']);
    return rows[0] as RepoRow;
  }
});
