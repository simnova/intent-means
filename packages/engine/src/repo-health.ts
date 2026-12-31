import type { SqlClient } from '@intentmeans/db';
import type { DefaultBranchProtection, GithubClient } from '@intentmeans/github';
import type { WorkflowMode } from '@intentmeans/kernel';
import { asIsoOrNull, asJson, asNumber, asString, asStringOrNull } from './json.js';

type CiHealthStatus = 'green' | 'red' | 'unknown';

type FailingCheck = {
  name: string;
  url?: string;
};

export type RepoHealth = {
  github_repo_id: number;
  repo_full_name: string;
  default_branch: string;
  enforcement_status: string;
  workflow_mode: WorkflowMode;
  default_branch_protection: {
    status: 'protected' | 'unprotected' | 'unknown';
    checked_at: string | null;
    degraded: boolean;
  };
  default_branch_ci: {
    status: CiHealthStatus;
    last_green_sha: string | null;
    last_checked_sha: string | null;
    consecutive_red_count: number;
    failing_checks: FailingCheck[];
    updated_at: string | null;
  };
};

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

function repoHealthFromRow(row: Record<string, unknown>): RepoHealth {
  const protection = asString(row.default_branch_protection ?? 'unknown');
  const ciStatus = asString(row.ci_health_status ?? 'unknown');
  const workflowMode: WorkflowMode =
    asString(row.workflow_mode ?? 'pr_gated') === 'trunk_direct' ? 'trunk_direct' : 'pr_gated';
  const protectionStatus =
    protection === 'protected' || protection === 'unprotected' ? protection : 'unknown';
  return {
    github_repo_id: asNumber(row.github_repo_id),
    repo_full_name: asString(row.repo_full_name),
    default_branch: asString(row.default_branch),
    enforcement_status: asString(row.enforcement_status),
    workflow_mode: workflowMode,
    default_branch_protection: {
      status: protectionStatus,
      checked_at: asIsoOrNull(row.default_branch_protection_checked_at),
      // In trunk_direct an unprotected default branch is expected, not degraded.
      degraded: protectionStatus === 'unprotected' && workflowMode === 'pr_gated',
    },
    default_branch_ci: {
      status: ciStatus === 'green' || ciStatus === 'red' ? ciStatus : 'unknown',
      last_green_sha:
        ciStatus === 'red' && row.ci_last_green_sha === row.ci_last_checked_sha
          ? null
          : asStringOrNull(row.ci_last_green_sha),
      last_checked_sha: asStringOrNull(row.ci_last_checked_sha),
      consecutive_red_count: asNumber(row.ci_consecutive_red_count ?? 0),
      failing_checks: asJson<FailingCheck[]>(row.ci_failing_checks ?? []),
      updated_at: asIsoOrNull(row.ci_health_updated_at),
    },
  };
}

async function persistDefaultBranchProtection(
  db: SqlClient,
  repoId: string,
  protection: DefaultBranchProtection,
): Promise<void> {
  await db.query(
    `UPDATE project_repos
     SET default_branch_protection = $2,
         default_branch_protection_checked_at = $3
     WHERE id = $1`,
    [repoId, protection.status, protection.checked_at],
  );
}

export async function refreshDefaultBranchProtection(
  db: SqlClient,
  github: GithubClient,
  repo: Record<string, unknown>,
): Promise<DefaultBranchProtection> {
  let protection: DefaultBranchProtection;
  try {
    protection = await github.inspectDefaultBranchProtection(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      asString(repo.default_branch),
    );
  } catch {
    protection = {
      status: 'unknown',
      checked_at: new Date().toISOString(),
      sources: [],
      reasons: ['GitHub branch protection inspection failed'],
    };
  }
  await persistDefaultBranchProtection(db, asString(repo.id), protection);
  return protection;
}

export async function loadProjectRepoHealth(
  db: SqlClient,
  projectId: string,
  githubRepoId?: number,
): Promise<RepoHealth[]> {
  const rows = await db.query(
    githubRepoId === undefined
      ? `SELECT * FROM project_repos WHERE project_id = $1 AND archived_at IS NULL ORDER BY repo_full_name ASC`
      : `SELECT * FROM project_repos WHERE project_id = $1 AND archived_at IS NULL AND github_repo_id = $2`,
    githubRepoId === undefined ? [projectId] : [projectId, githubRepoId],
  );
  return rows.map((row) => repoHealthFromRow(row));
}

function conclusionHealth(conclusion: string | null): 'green' | 'red' | null {
  if (!conclusion) {
    return null;
  }
  if (FAILING_CONCLUSIONS.has(conclusion)) {
    return 'red';
  }
  if (PASSING_CONCLUSIONS.has(conclusion)) {
    return 'green';
  }
  return null;
}

function upsertFailingCheck(checks: FailingCheck[], next: FailingCheck): FailingCheck[] {
  const without = checks.filter((check) => check.name !== next.name);
  return [...without, next].sort((left, right) => left.name.localeCompare(right.name));
}

function removeFailingCheck(checks: FailingCheck[], name: string): FailingCheck[] {
  return checks.filter((check) => check.name !== name);
}

function timeOrNull(value: string | null): number | null {
  const time = value === null ? Number.NaN : Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

export async function applyDefaultBranchCiEvent(
  db: SqlClient,
  repo: Record<string, unknown>,
  event: {
    headBranch: string | null;
    headSha: string | null;
    headCommittedAt: string | null;
    conclusion: string | null;
    checkName: string;
    checkUrl?: string;
  },
): Promise<{ alert: 'flipped_red' | 'consecutive_red' | null; health: RepoHealth }> {
  // Re-read the row under a row lock inside one transaction: concurrent
  // webhooks for the same SHA may have been dispatched with the same stale
  // `repo` row, so state must be computed from the fresh row, not the argument.
  return db.transaction(async (tx) => {
    const rows = await tx.query(`SELECT * FROM project_repos WHERE id = $1 FOR UPDATE`, [
      asString(repo.id),
    ]);
    const freshRepo = rows[0];
    if (!freshRepo) {
      return { alert: null, health: repoHealthFromRow(repo) };
    }
    const current = repoHealthFromRow(freshRepo);
    if (!event.headSha || event.headBranch !== current.default_branch) {
      return { alert: null, health: current };
    }
    if (event.checkName.startsWith('IntentMeans /')) {
      return { alert: null, health: current };
    }
    const observed = conclusionHealth(event.conclusion);
    if (!observed) {
      return { alert: null, health: current };
    }

    const sameSha = current.default_branch_ci.last_checked_sha === event.headSha;
    const storedCommitTime = timeOrNull(asIsoOrNull(freshRepo.ci_last_checked_commit_at));
    const eventCommitTime = timeOrNull(event.headCommittedAt);
    if (
      !sameSha &&
      storedCommitTime !== null &&
      eventCommitTime !== null &&
      eventCommitTime < storedCommitTime &&
      event.headSha !== asStringOrNull(freshRepo.default_branch_tip_sha)
    ) {
      // A late result for an older commit says nothing about the newer one.
      return { alert: null, health: current };
    }
    const commitTime = eventCommitTime ?? (sameSha ? storedCommitTime : null);
    let failing = sameSha ? [...current.default_branch_ci.failing_checks] : [];
    if (observed === 'red') {
      failing = upsertFailingCheck(failing, {
        name: event.checkName,
        ...(event.checkUrl ? { url: event.checkUrl } : {}),
      });
    } else {
      failing = removeFailingCheck(failing, event.checkName);
    }
    const nextStatus: CiHealthStatus = failing.length > 0 || observed === 'red' ? 'red' : 'green';
    // A fast pass is provisional. Every rerun uses the same pre-commit history.
    // For legacy rows, subtract the current red once and discard a self-green SHA.
    const ci = current.default_branch_ci;
    const hasBaseline = sameSha && freshRepo.ci_prior_red_count != null;
    const priorGreen = hasBaseline
      ? asStringOrNull(freshRepo.ci_prior_green_sha)
      : ci.last_green_sha === event.headSha
        ? null
        : ci.last_green_sha;
    const priorRed = hasBaseline
      ? asNumber(freshRepo.ci_prior_red_count)
      : Math.max(0, ci.consecutive_red_count - (sameSha ? 1 : 0));
    const consecutive = nextStatus === 'red' ? priorRed + 1 : 0;
    const lastGreen = nextStatus === 'green' ? event.headSha : priorGreen;
    await tx.query(
      `UPDATE project_repos
       SET ci_health_status = $2,
           ci_last_green_sha = $3,
           ci_last_checked_sha = $4,
           ci_consecutive_red_count = $5,
           ci_failing_checks = $6::jsonb,
           ci_last_checked_commit_at = $7,
           ci_prior_green_sha = $8,
           ci_prior_red_count = $9,
           ci_health_updated_at = now()
       WHERE id = $1`,
      [
        asString(freshRepo.id),
        nextStatus,
        lastGreen,
        event.headSha,
        consecutive,
        JSON.stringify(failing),
        commitTime === null ? null : new Date(commitTime).toISOString(),
        priorGreen,
        priorRed,
      ],
    );

    const updatedRows = await tx.query(`SELECT * FROM project_repos WHERE id = $1`, [
      asString(freshRepo.id),
    ]);
    const health = repoHealthFromRow(updatedRows[0] ?? freshRepo);
    if (nextStatus === 'green' || (sameSha && ci.status === 'red')) {
      return { alert: null, health };
    }
    const alert = consecutive > 1 ? 'consecutive_red' : 'flipped_red';
    // The repository lock serializes this check across fail/pass/fail reruns.
    const inserted = await tx.query(
      `INSERT INTO events (project_id, kind, ref_id, payload)
         SELECT $1, 'ci_health_alert', $2, $3::jsonb
         WHERE NOT EXISTS (
           SELECT 1 FROM events
           WHERE project_id = $1 AND kind = 'ci_health_alert' AND ref_id = $2
             AND payload->'github_repo_id' = $3::jsonb->'github_repo_id'
             AND payload->'default_branch' = $3::jsonb->'default_branch'
             AND payload->'alert' = $3::jsonb->'alert'
         ) RETURNING id`,
      [
        asString(freshRepo.project_id),
        event.headSha,
        JSON.stringify({
          github_repo_id: asNumber(freshRepo.github_repo_id),
          default_branch: current.default_branch,
          alert,
          status: nextStatus,
          consecutive_red_count: health.default_branch_ci.consecutive_red_count,
          failing_checks: health.default_branch_ci.failing_checks,
          last_checked_sha: event.headSha,
        }),
      ],
    );
    return { alert: inserted.length ? alert : null, health };
  });
}
