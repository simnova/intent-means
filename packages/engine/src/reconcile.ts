import { recordReconcileSuccess } from '@intentmeans/db';
import {
  type ChangedFile,
  decisionCertifiedPrefixes,
  evaluateMergeGroupGate,
  evaluateScopeGate,
  filesFingerprintSha256,
  filterRepoPrefixes,
  type HardConstraint,
  pathTreeSha,
} from '@intentmeans/kernel';
import { enqueuePrincipalPrs } from './events';
import {
  asBoolean,
  asIso,
  asIsoOrNull,
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
  rowDecision,
  rowIntent,
  rowProfile,
} from './json';
import { refreshDefaultBranchProtection } from './repo-health';
import { pathLookupFor, type Runtime } from './runtime';

const LEASE_MS_SQL = `now() + interval '2 minutes'`;

function backoffSeconds(attempts: number): number {
  return Math.min(30 * 2 ** attempts, 15 * 60);
}

export async function leaseEvaluations(runtime: Runtime, leaseOwner: string, limit = 10) {
  return runtime.db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT github_repo_id, pr_number
       FROM pr_evaluations
       WHERE needs_eval = true
         AND pr_state = 'open'
         AND next_run_at <= now()
         AND (leased_until IS NULL OR leased_until < now())
       ORDER BY next_run_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $1`,
      [limit],
    );
    const leased = [];
    for (const row of rows) {
      const updated = await tx.query(
        `UPDATE pr_evaluations
         SET lease_owner = $3, leased_until = ${LEASE_MS_SQL}
         WHERE github_repo_id = $1 AND pr_number = $2
         RETURNING *`,
        [asNumber(row.github_repo_id), asNumber(row.pr_number), leaseOwner],
      );
      if (updated[0]) {
        leased.push(updated[0]);
      }
    }
    return leased;
  });
}

async function loadIntent(runtime: Runtime, projectId: string) {
  const projects = await runtime.db.query(`SELECT * FROM projects WHERE id = $1`, [projectId]);
  const project = projects[0];
  if (!project) {
    throw new Error('project missing');
  }
  const version = asNumber(project.intent_version);
  if (version === 0) {
    return {
      project,
      intent: {
        version: 0,
        purpose: '',
        end_state: '',
        outcomes: [],
        constraints: [],
        forbidden: [],
        unlocked: [],
      },
    };
  }
  const rows = await runtime.db.query(
    `SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2`,
    [projectId, version],
  );
  return { project, intent: rowIntent(rows[0]!) };
}

export async function evaluateLeasedPr(
  runtime: Runtime,
  row: Record<string, unknown>,
  leaseOwner: string,
): Promise<void> {
  const githubRepoId = asNumber(row.github_repo_id);
  const prNumber = asNumber(row.pr_number);
  const generation = asNumber(row.eval_generation);
  const projectId = asString(row.project_id);
  const repos = await runtime.db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2`,
    [projectId, githubRepoId],
  );
  const repo = repos[0];
  if (!repo) {
    throw new Error('repo missing');
  }
  const enforcement = asString(repo.enforcement_status) as
    | 'notify_only'
    | 'enforced'
    | 'unprotected';
  let files: ChangedFile[] = [];
  try {
    const listed = await runtime.github.listPullRequestFiles(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      prNumber,
    );
    if (listed.length >= 3000) {
      throw new Error('GITHUB_CAP_EXCEEDED');
    }
    files = listed.map((file) => ({
      path: file.filename,
      status: file.status,
      ...(file.previous_filename ? { previous_path: file.previous_filename } : {}),
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'github unavailable';
    const attempts = asNumber(row.attempts) + 1;
    await runtime.db.query(
      `UPDATE pr_evaluations
       SET attempts = $3,
           last_error = $4,
           next_run_at = now() + ($5 || ' seconds')::interval,
           lease_owner = NULL,
           leased_until = NULL,
           needs_eval = true
       WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $6`,
      [githubRepoId, prNumber, attempts, message, String(backoffSeconds(attempts - 1)), leaseOwner],
    );
    if (attempts >= 5) {
      await runtime.db.query(
        `INSERT INTO events (project_id, kind, ref_id, payload) VALUES ($1, 'dead_letter', $2, $3::jsonb)`,
        [projectId, `${githubRepoId}#${prNumber}`, JSON.stringify({ error: message, attempts })],
      );
    }
    const [owner, name] = asString(repo.repo_full_name).split('/');
    if (owner && name) {
      try {
        const conclusion = enforcement === 'notify_only' ? 'success' : 'action_required';
        const checkRunId = await runtime.github.upsertCheckRun(asNumber(repo.installation_id), {
          owner,
          repo: name,
          headSha: asString(row.head_sha),
          conclusion,
          summary: `GITHUB_UNAVAILABLE: ${message}`,
          checkRunId: asNumberOrNull(row.check_run_id),
        });
        await runtime.db.query(
          `UPDATE pr_evaluations SET check_run_id = $3 WHERE github_repo_id = $1 AND pr_number = $2`,
          [githubRepoId, prNumber, checkRunId],
        );
      } catch {
        // Check posting is best-effort after API failure.
      }
    }
    return;
  }

  const { project, intent } = await loadIntent(runtime, projectId);
  const profile = rowProfile(project);
  const principals = await runtime.db.query(`SELECT * FROM principals WHERE project_id = $1`, [
    projectId,
  ]);
  const scopes = await runtime.db.query(
    `SELECT s.*, p.github_user_id AS holder_github_user_id
     FROM branch_scopes s
     JOIN principals p ON p.project_id = s.project_id AND p.id = s.holder_id
     WHERE s.project_id = $1 AND s.github_repo_id = $2 AND s.branch = $3 AND s.closed_at IS NULL`,
    [projectId, githubRepoId, asString(row.head_branch)],
  );
  const headRepoId = asNumber(row.head_repo_id);
  const scopeRow = headRepoId === githubRepoId ? scopes[0] : undefined;
  const exceptions = await runtime.db.query(`SELECT * FROM exceptions WHERE project_id = $1`, [
    projectId,
  ]);
  const evidence = await runtime.db.query(`SELECT * FROM evidence WHERE project_id = $1`, [
    projectId,
  ]);
  const decisionRows = await runtime.db.query(`SELECT * FROM decisions WHERE project_id = $1`, [
    projectId,
  ]);
  const decisions = decisionRows.map((item) => rowDecision(item));

  const lookup = pathLookupFor(
    runtime.github,
    asNumber(repo.installation_id),
    asString(repo.repo_full_name),
  );
  const watchTreeShaByConstraint: Record<string, string> = {};
  for (const constraint of intent.constraints as HardConstraint[]) {
    if (constraint.status !== 'active' || constraint.watch_paths.length === 0) {
      continue;
    }
    if (filterRepoPrefixes(constraint.watch_paths, githubRepoId).length === 0) {
      continue;
    }
    const tree = await pathTreeSha(
      githubRepoId,
      asString(row.head_sha),
      constraint.watch_paths,
      lookup,
    );
    watchTreeShaByConstraint[constraint.id] = tree.sha;
  }

  const decisionTreeShaById: Record<string, string> = {};
  for (const decision of decisions) {
    const winning = await runtime.db.query(
      `SELECT paths FROM branch_scopes
       WHERE project_id = $1 AND decision_id = $2 AND closed_at IS NULL
       ORDER BY id ASC LIMIT 1`,
      [projectId, decision.id],
    );
    const prefixes = decisionCertifiedPrefixes(
      decision,
      intent.constraints,
      githubRepoId,
      winning[0]
        ? asJson<string[]>(winning[0].paths)
        : scopeRow
          ? asJson<string[]>(scopeRow.paths)
          : null,
    );
    if (prefixes.length === 0) {
      continue;
    }
    const tree = await pathTreeSha(githubRepoId, asString(row.head_sha), prefixes, lookup);
    decisionTreeShaById[decision.id] = tree.sha;
  }

  const result = evaluateScopeGate({
    enforcementStatus: enforcement,
    defaultBranch: asString(repo.default_branch),
    baseBranch: asString(row.base_branch),
    githubRepoId,
    headRepoId,
    prNumber,
    headSha: asString(row.head_sha),
    headBranch: asString(row.head_branch),
    filesFingerprintSha256: filesFingerprintSha256(files),
    changedFiles: files,
    profile,
    scope: scopeRow
      ? {
          holder_id: asString(scopeRow.holder_id),
          holder_github_user_id: asNumber(scopeRow.holder_github_user_id),
          outcome_id: asString(scopeRow.outcome_id),
          paths: asJson<string[]>(scopeRow.paths),
          decision_id: asStringOrNull(scopeRow.decision_id),
          contender_id: asStringOrNull(scopeRow.contender_id),
        }
      : null,
    principals: principals.map((principal) => ({
      id: asString(principal.id),
      role: asString(principal.role) as 'owner' | 'worker' | 'delegated_closer',
      github_user_id: asNumber(principal.github_user_id),
      frozen_at: asIsoOrNull(principal.frozen_at),
      unfrozen_at: asIsoOrNull(principal.unfrozen_at),
      revoked_at: asIsoOrNull(principal.revoked_at),
    })),
    prAuthorGhId: asNumber(row.pr_author_gh_id),
    lastSenderGhId: asNumber(row.last_sender_gh_id),
    exceptions: exceptions.map((exception) => ({
      id: asString(exception.id),
      github_repo_id: asNumberOrNull(exception.github_repo_id),
      scope_type: asString(exception.scope_type) as 'pr_override' | 'paths' | 'outcome',
      scope_value: asJson<Record<string, unknown>>(exception.scope_value),
      allow_protected_deletions: asBoolean(exception.allow_protected_deletions),
      waive_proof: asBoolean(exception.waive_proof),
      expires_at: asIso(exception.expires_at),
      revoked_at: asIsoOrNull(exception.revoked_at),
    })),
    outcomes: intent.outcomes,
    constraints: intent.constraints,
    evidence: evidence.map((item) => ({
      target_type: asString(item.target_type),
      target_id: asString(item.target_id),
      definition_sha256: asStringOrNull(item.definition_sha256),
      github_repo_id: asNumberOrNull(item.github_repo_id),
      head_sha: asStringOrNull(item.head_sha),
      watch_tree_sha: asStringOrNull(item.watch_tree_sha),
      tier: asString(item.tier),
      kind: asString(item.kind),
      result: asString(item.result),
      seq: asNumber(item.seq),
    })),
    watchTreeShaByConstraint,
    decisions,
    decisionTreeShaById,
    now: new Date(),
    headPushedAt: new Date(asIso(row.head_pushed_at)),
  });

  const cas = await runtime.db.query(
    `UPDATE pr_evaluations
     SET scope_status = $4,
         proof_status = $5,
         exception_id = $6,
         outcome_id = $7,
         touched_constraints = $8::jsonb,
         details = $9::jsonb,
         needs_eval = false,
         lease_owner = NULL,
         leased_until = NULL,
         evaluated_at = now(),
         last_error = NULL,
         attempts = 0
     WHERE github_repo_id = $1 AND pr_number = $2 AND eval_generation = $3 AND lease_owner = $10
     RETURNING *`,
    [
      githubRepoId,
      prNumber,
      generation,
      result.scopeStatus,
      result.proofStatus,
      result.exceptionId,
      result.outcomeId,
      JSON.stringify(result.touchedConstraints),
      JSON.stringify({
        diagnosis: result.diagnosis,
        summary: result.summary,
        conclusion: result.conclusion,
      }),
      leaseOwner,
    ],
  );
  if (cas.length === 0) {
    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = true, lease_owner = NULL, leased_until = NULL
       WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
      [githubRepoId, prNumber, leaseOwner],
    );
    return;
  }

  if (result.freezePrincipalId) {
    const frozen = await runtime.db.query(
      `UPDATE principals SET frozen_at = now(), freeze_reason = $3
       WHERE project_id = $1 AND id = $2 AND frozen_at IS NULL
       RETURNING github_user_id`,
      [projectId, result.freezePrincipalId, result.diagnosis.join('; ')],
    );
    if (frozen[0]) {
      await runtime.db.query(
        `INSERT INTO events (project_id, kind, ref_id, principal_id, payload)
         VALUES ($1, 'principal_frozen', $2, $3, $4::jsonb)`,
        [
          projectId,
          `${githubRepoId}#${prNumber}`,
          result.freezePrincipalId,
          JSON.stringify({ diagnosis: result.diagnosis }),
        ],
      );
      await enqueuePrincipalPrs(runtime.db, projectId, asNumber(frozen[0].github_user_id));
    }
  }
  if (result.unattributedFault) {
    await runtime.db.query(
      `INSERT INTO events (project_id, kind, ref_id, payload)
       VALUES ($1, 'unattributed_fault', $2, $3::jsonb)`,
      [projectId, `${githubRepoId}#${prNumber}`, JSON.stringify({ diagnosis: result.diagnosis })],
    );
  }

  const [owner, name] = asString(repo.repo_full_name).split('/');
  if (owner && name) {
    const checkRunId = await runtime.github.upsertCheckRun(asNumber(repo.installation_id), {
      owner,
      repo: name,
      headSha: asString(row.head_sha),
      conclusion: result.conclusion,
      summary: result.summary,
      checkRunId: asNumberOrNull(cas[0]?.check_run_id),
    });
    await runtime.db.query(
      `UPDATE pr_evaluations SET check_run_id = $3 WHERE github_repo_id = $1 AND pr_number = $2`,
      [githubRepoId, prNumber, checkRunId],
    );
  }

  await runtime.db.query(
    `INSERT INTO events (project_id, kind, ref_id, payload) VALUES ($1, 'pr_evaluated', $2, $3::jsonb)`,
    [
      projectId,
      `${githubRepoId}#${prNumber}`,
      JSON.stringify({
        scope_status: result.scopeStatus,
        proof_status: result.proofStatus,
        conclusion: result.conclusion,
      }),
    ],
  );
}

export async function leaseMergeGroups(runtime: Runtime, leaseOwner: string, limit = 10) {
  return runtime.db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT github_repo_id, head_sha
       FROM merge_group_evaluations
       WHERE needs_eval = true
         AND next_run_at <= now()
         AND (leased_until IS NULL OR leased_until < now())
       ORDER BY next_run_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $1`,
      [limit],
    );
    const leased = [];
    for (const row of rows) {
      const updated = await tx.query(
        `UPDATE merge_group_evaluations
         SET lease_owner = $3, leased_until = ${LEASE_MS_SQL}
         WHERE github_repo_id = $1 AND head_sha = $2
         RETURNING *`,
        [asNumber(row.github_repo_id), asString(row.head_sha), leaseOwner],
      );
      if (updated[0]) {
        leased.push(updated[0]);
      }
    }
    return leased;
  });
}

export async function evaluateLeasedMergeGroup(
  runtime: Runtime,
  row: Record<string, unknown>,
  leaseOwner: string,
): Promise<void> {
  const githubRepoId = asNumber(row.github_repo_id);
  const headSha = asString(row.head_sha);
  const generation = asNumber(row.eval_generation);
  const projectId = asString(row.project_id);
  const repos = await runtime.db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2`,
    [projectId, githubRepoId],
  );
  const repo = repos[0];
  if (!repo) {
    throw new Error('repo missing');
  }
  const enforcement = asString(repo.enforcement_status) as
    | 'notify_only'
    | 'enforced'
    | 'unprotected';
  let files: ChangedFile[] = [];
  try {
    const listed = await runtime.github.listCommitFiles(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      headSha,
    );
    files = listed.map((file) => ({
      path: file.filename,
      status: file.status,
      ...(file.previous_filename ? { previous_path: file.previous_filename } : {}),
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'github unavailable';
    const attempts = asNumber(row.attempts) + 1;
    await runtime.db.query(
      `UPDATE merge_group_evaluations
       SET attempts = $3,
           next_run_at = now() + ($4 || ' seconds')::interval,
           lease_owner = NULL,
           leased_until = NULL,
           needs_eval = true
       WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $5`,
      [githubRepoId, headSha, attempts, String(backoffSeconds(attempts - 1)), leaseOwner],
    );
    const [owner, name] = asString(repo.repo_full_name).split('/');
    if (owner && name) {
      try {
        const conclusion = enforcement === 'notify_only' ? 'success' : 'action_required';
        const checkRunId = await runtime.github.upsertCheckRun(asNumber(repo.installation_id), {
          owner,
          repo: name,
          headSha,
          conclusion,
          summary: `GITHUB_UNAVAILABLE: ${message}`,
          checkRunId: asNumberOrNull(row.check_run_id),
        });
        await runtime.db.query(
          `UPDATE merge_group_evaluations SET check_run_id = $3 WHERE github_repo_id = $1 AND head_sha = $2`,
          [githubRepoId, headSha, checkRunId],
        );
      } catch {
        // Check posting is best-effort after API failure.
      }
    }
    return;
  }

  const { project, intent } = await loadIntent(runtime, projectId);
  const profile = rowProfile(project);
  const evidence = await runtime.db.query(`SELECT * FROM evidence WHERE project_id = $1`, [
    projectId,
  ]);
  const decisions = (
    await runtime.db.query(`SELECT * FROM decisions WHERE project_id = $1`, [projectId])
  ).map((item) => rowDecision(item));
  const lookup = pathLookupFor(
    runtime.github,
    asNumber(repo.installation_id),
    asString(repo.repo_full_name),
  );
  const watchTreeShaByConstraint: Record<string, string> = {};
  for (const constraint of intent.constraints as HardConstraint[]) {
    if (constraint.status !== 'active' || constraint.watch_paths.length === 0) {
      continue;
    }
    if (filterRepoPrefixes(constraint.watch_paths, githubRepoId).length === 0) {
      continue;
    }
    const tree = await pathTreeSha(githubRepoId, headSha, constraint.watch_paths, lookup);
    watchTreeShaByConstraint[constraint.id] = tree.sha;
  }
  const decisionTreeShaById: Record<string, string> = {};
  for (const decision of decisions) {
    const prefixes = decisionCertifiedPrefixes(decision, intent.constraints, githubRepoId, null);
    if (prefixes.length === 0) {
      continue;
    }
    const tree = await pathTreeSha(githubRepoId, headSha, prefixes, lookup);
    decisionTreeShaById[decision.id] = tree.sha;
  }

  const result = evaluateMergeGroupGate({
    enforcementStatus: enforcement,
    githubRepoId,
    headSha,
    changedFiles: files,
    profile,
    constraints: intent.constraints,
    evidence: evidence.map((item) => ({
      target_type: asString(item.target_type),
      target_id: asString(item.target_id),
      definition_sha256: asStringOrNull(item.definition_sha256),
      github_repo_id: asNumberOrNull(item.github_repo_id),
      head_sha: asStringOrNull(item.head_sha),
      watch_tree_sha: asStringOrNull(item.watch_tree_sha),
      tier: asString(item.tier),
      kind: asString(item.kind),
      result: asString(item.result),
      seq: asNumber(item.seq),
    })),
    watchTreeShaByConstraint,
    decisions,
    decisionTreeShaById,
    outcomes: intent.outcomes,
  });

  const cas = await runtime.db.query(
    `UPDATE merge_group_evaluations
     SET proof_status = $4,
         touched_constraints = $5::jsonb,
         details = $6::jsonb,
         needs_eval = false,
         lease_owner = NULL,
         leased_until = NULL,
         evaluated_at = now(),
         attempts = 0
     WHERE github_repo_id = $1 AND head_sha = $2 AND eval_generation = $3 AND lease_owner = $7
     RETURNING *`,
    [
      githubRepoId,
      headSha,
      generation,
      result.proofStatus,
      JSON.stringify(result.touchedConstraints),
      JSON.stringify({
        diagnosis: result.diagnosis,
        summary: result.summary,
        conclusion: result.conclusion,
      }),
      leaseOwner,
    ],
  );
  if (cas.length === 0) {
    await runtime.db.query(
      `UPDATE merge_group_evaluations SET needs_eval = true, lease_owner = NULL, leased_until = NULL
       WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $3`,
      [githubRepoId, headSha, leaseOwner],
    );
    return;
  }

  const [owner, name] = asString(repo.repo_full_name).split('/');
  if (owner && name) {
    const checkRunId = await runtime.github.upsertCheckRun(asNumber(repo.installation_id), {
      owner,
      repo: name,
      headSha,
      conclusion: result.conclusion,
      summary: result.summary,
      checkRunId: asNumberOrNull(cas[0]?.check_run_id),
    });
    await runtime.db.query(
      `UPDATE merge_group_evaluations SET check_run_id = $3 WHERE github_repo_id = $1 AND head_sha = $2`,
      [githubRepoId, headSha, checkRunId],
    );
  }

  await runtime.db.query(
    `INSERT INTO events (project_id, kind, ref_id, payload) VALUES ($1, 'merge_group_evaluated', $2, $3::jsonb)`,
    [
      projectId,
      `${githubRepoId}@${headSha}`,
      JSON.stringify({ proof_status: result.proofStatus, conclusion: result.conclusion }),
    ],
  );
}

async function expireExceptions(runtime: Runtime): Promise<void> {
  const expired = await runtime.db.query(
    `UPDATE exceptions
     SET revoked_at = now()
     WHERE revoked_at IS NULL AND expires_at <= now()
     RETURNING project_id`,
  );
  const projects = new Set(expired.map((row) => asString(row.project_id)));
  for (const projectId of projects) {
    await runtime.db.query(
      `UPDATE pr_evaluations
       SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
       WHERE project_id = $1 AND pr_state = 'open'`,
      [projectId],
    );
  }
}

export async function reconcileOnce(runtime: Runtime, leaseOwner: string): Promise<number> {
  await expireExceptions(runtime);
  const leased = await leaseEvaluations(runtime, leaseOwner);
  for (const row of leased) {
    await evaluateLeasedPr(runtime, row, leaseOwner);
  }
  const mergeGroups = await leaseMergeGroups(runtime, leaseOwner);
  for (const row of mergeGroups) {
    await evaluateLeasedMergeGroup(runtime, row, leaseOwner);
  }
  await runtime.db.query(
    `DELETE FROM webhook_deliveries WHERE received_at < now() - interval '7 days'`,
  );
  await recordReconcileSuccess(runtime.db);
  return leased.length + mergeGroups.length;
}

export async function runEnforcementAudit(runtime: Runtime): Promise<void> {
  const repos = await runtime.db.query(
    `SELECT * FROM project_repos WHERE archived_at IS NULL AND enforcement_status IN ('enforced', 'unprotected')`,
  );
  const appId = Number(runtime.config.githubAppId ?? '0');
  for (const repo of repos) {
    const protection = await refreshDefaultBranchProtection(runtime.db, runtime.github, repo);
    const audit = await runtime.github.auditBranchProtection(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      asString(repo.default_branch),
      appId,
    );
    const failed = !audit.ok || protection.status !== 'protected';
    if (failed && asString(repo.enforcement_status) === 'enforced') {
      await runtime.db.query(
        `UPDATE project_repos SET enforcement_status = 'unprotected' WHERE id = $1`,
        [asString(repo.id)],
      );
      await runtime.db.query(
        `INSERT INTO events (project_id, kind, ref_id, payload) VALUES ($1, 'enforcement_changed', $2, $3::jsonb)`,
        [
          asString(repo.project_id),
          asString(repo.repo_full_name),
          JSON.stringify({
            enforcement_status: 'unprotected',
            reasons: [
              ...audit.reasons,
              ...(protection.status !== 'protected' ? protection.reasons : []),
            ],
          }),
        ],
      );
    }
  }
}
