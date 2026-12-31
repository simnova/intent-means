import { recordReconcileSuccess } from '@intentmeans/db';
import type { PullRequestFile } from '@intentmeans/github';
import {
  type ChangedFile,
  evaluateMergeGroupGate,
  evaluateScopeGate,
  filesFingerprintSha256,
  filterRepoPrefixes,
  type HardConstraint,
  pathTreeSha,
} from '@intentmeans/kernel';
import { certifiedDecisionTreeSha } from './certified-tree.js';
import { blastRadiusForPaths } from './domain-model.js';
import { enqueuePrincipalPrs, enqueueSiblingPrs } from './events.js';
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
} from './json.js';
import { refreshDefaultBranchProtection } from './repo-health.js';
import { isLegacyNullReviewSurface, reviewSurfaceLegacyCutoffMs } from './review-surface.js';
import { pathLookupFor, type Runtime } from './runtime.js';

const LEASE_MS_SQL = `now() + interval '2 minutes'`;

function backoffSeconds(attempts: number): number {
  return Math.min(30 * 2 ** attempts, 15 * 60);
}

async function leaseEvaluations(runtime: Runtime, leaseOwner: string, limit = 10) {
  return runtime.db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT github_repo_id, pr_number
       FROM pr_evaluations
       WHERE (needs_eval OR publish_pending)
         AND pr_state = 'open'
         AND next_run_at <= now()
         AND (leased_until IS NULL OR leased_until < now())
       ORDER BY next_run_at ASC, github_repo_id ASC, pr_number ASC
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

async function publishRequiredOrAdvisoryCheck(
  runtime: Runtime,
  repo: Record<string, unknown>,
  row: Record<string, unknown>,
  leaseOwner: string,
  headSha: string,
  checkName: string,
  conclusion: string,
  summary: string,
  reusableHint: number | null,
): Promise<number | null> {
  const [owner, name] = asString(repo.repo_full_name).split('/');
  if (!owner || !name) {
    return null;
  }
  const githubRepoId = asNumber(row.github_repo_id);
  const installationId = asNumber(repo.installation_id);
  const tracked = true;
  let commitLeaseAcquired = false;
  let reusableRunId: number | null = reusableHint;
  try {
    if (tracked) {
      await runtime.db.query(
        `INSERT INTO commit_checks (github_repo_id, head_sha, check_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [githubRepoId, headSha, checkName],
      );
      const leased = await runtime.db.query(
        `UPDATE commit_checks
           SET lease_owner = $4, leased_until = now() + interval '2 minutes'
         WHERE github_repo_id = $1 AND head_sha = $2 AND check_name = $3
           AND (lease_owner IS NULL OR leased_until IS NULL OR leased_until < now() OR lease_owner = $4)
         RETURNING check_run_id`,
        [githubRepoId, headSha, checkName, leaseOwner],
      );
      if (leased.length === 0) {
        return null;
      }
      commitLeaseAcquired = true;
      reusableRunId = asNumberOrNull(leased[0]?.check_run_id) ?? reusableHint;
    }
    const checkRunId = await runtime.github.upsertCheckRun(installationId, {
      owner,
      repo: name,
      headSha,
      conclusion: conclusion as 'success' | 'failure' | 'action_required',
      summary,
      checkRunId: reusableRunId,
      checkName,
    });
    if (tracked && commitLeaseAcquired) {
      await runtime.db.query(
        `UPDATE commit_checks SET check_run_id = $4, lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND head_sha = $2 AND check_name = $3`,
        [githubRepoId, headSha, checkName, checkRunId],
      );
    }
    return checkRunId;
  } finally {
    if (tracked && commitLeaseAcquired) {
      await runtime.db.query(
        `UPDATE commit_checks SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND head_sha = $2 AND check_name = $3 AND lease_owner = $4`,
        [githubRepoId, headSha, checkName, leaseOwner],
      );
    }
  }
}

async function evaluateLeasedPr(
  runtime: Runtime,
  row: Record<string, unknown>,
  leaseOwner: string,
): Promise<void> {
  const githubRepoId = asNumber(row.github_repo_id);
  const prNumber = asNumber(row.pr_number);
  const generation = asNumber(row.eval_generation);
  const projectId = asString(row.project_id);
  const repos = await runtime.db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
    [projectId, githubRepoId],
  );
  const repo = repos[0];
  if (!repo) {
    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = false, publish_pending = false, lease_owner = NULL, leased_until = NULL
       WHERE github_repo_id = $1 AND pr_number = $2`,
      [githubRepoId, prNumber],
    );
    return;
  }
  const enforcement = asString(repo.enforcement_status) as
    | 'notify_only'
    | 'enforced'
    | 'unprotected';
  const syncLivePr = async (live: {
    head_sha: string;
    base_branch?: string | null;
    state?: string | null;
    updated_at?: string | null;
  }) => {
    const liveState = live.state === 'closed' || live.state === 'merged' ? live.state : 'open';
    const headChanged = live.head_sha !== asString(row.head_sha);
    // The stored gate result and check run belong to the old head/base (the check
    // name depends on the base branch); never show them for the new one.
    const gateChanged =
      headChanged ||
      (live.base_branch !== null &&
        live.base_branch !== undefined &&
        live.base_branch !== asString(row.base_branch));
    const updated = await runtime.db.query(
      `UPDATE pr_evaluations
       SET head_sha = $3,
           base_branch = COALESCE($4, base_branch),
           pr_state = $5,
           pr_updated_at = COALESCE($6::timestamptz, pr_updated_at),
           head_pushed_at = CASE WHEN $7 THEN now() ELSE head_pushed_at END,
           last_sender_gh_id = CASE WHEN $7 THEN 0 ELSE last_sender_gh_id END,
           check_run_id = CASE WHEN $10 THEN NULL ELSE check_run_id END,
           check_run_head_sha = CASE WHEN $10 THEN NULL ELSE check_run_head_sha END,
           exception_id = CASE WHEN $7 THEN NULL ELSE exception_id END,
           scope_status = CASE WHEN $10 THEN NULL ELSE scope_status END,
           proof_status = CASE WHEN $10 THEN NULL ELSE proof_status END,
           needs_eval = CASE WHEN $5 = 'open' THEN true ELSE false END,
           publish_pending = CASE WHEN $5 = 'open' THEN publish_pending ELSE false END,
           eval_generation = eval_generation + 1,
           next_run_at = now(),
           lease_owner = NULL,
           leased_until = NULL
       WHERE github_repo_id = $1 AND pr_number = $2
         AND eval_generation = $8 AND lease_owner = $9
       RETURNING pr_number`,
      [
        githubRepoId,
        prNumber,
        live.head_sha,
        live.base_branch ?? null,
        liveState,
        live.updated_at ?? null,
        headChanged,
        generation,
        leaseOwner,
        gateChanged,
      ],
    );
    if (updated.length === 0) {
      return;
    }
    await enqueueSiblingPrs(
      runtime.db,
      githubRepoId,
      live.head_sha,
      prNumber,
      asString(repo.default_branch),
      asString(row.head_sha),
    );
    if (liveState === 'open' || asNumberOrNull(row.head_repo_id) !== githubRepoId) {
      return;
    }
    const headBranch = asString(row.head_branch);
    const others = await runtime.db.query(
      `SELECT pr_number FROM pr_evaluations
       WHERE github_repo_id = $1 AND head_branch = $2 AND pr_state = 'open' AND head_repo_id = github_repo_id AND pr_number <> $3`,
      [githubRepoId, headBranch, prNumber],
    );
    if (others.length === 0) {
      await runtime.db.query(
        `UPDATE branch_scopes SET closed_at = now(), closed_by_pr = $4
         WHERE project_id = $1 AND github_repo_id = $2 AND branch = $3 AND closed_at IS NULL`,
        [projectId, githubRepoId, headBranch, prNumber],
      );
    }
  };
  let files: ChangedFile[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let project: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let intent: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let profile: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let principals: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let scopes: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let headRepoId: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let scopeRow: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let exceptions: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let evidence: any;
  let reviewSurfaceCutoff: number | null = null;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let decisionRows: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let decisions: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let lookup: any;
  const watchTreeShaByConstraint: Record<string, string> = {};
  const decisionTreeShaById: Record<string, string> = {};
  try {
    const liveBefore = await runtime.github.getPullRequest(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      prNumber,
    );
    if (!liveBefore) {
      throw new Error('pull request not found');
    }
    if (
      liveBefore.head_sha !== asString(row.head_sha) ||
      (liveBefore.base_branch && liveBefore.base_branch !== asString(row.base_branch)) ||
      liveBefore.state === 'closed' ||
      liveBefore.state === 'merged'
    ) {
      await syncLivePr(liveBefore);
      await runtime.db.query(
        `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
        [githubRepoId, prNumber, leaseOwner],
      );
      return;
    }
    const listed = await runtime.github.listPullRequestFiles(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      prNumber,
    );
    if (listed.length >= 3000) {
      throw new Error('GITHUB_CAP_EXCEEDED');
    }
    const liveAfter = await runtime.github.getPullRequest(
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
      prNumber,
    );
    if (!liveAfter) {
      throw new Error('pull request not found');
    }
    if (
      liveAfter.head_sha !== asString(row.head_sha) ||
      (liveAfter.base_branch && liveAfter.base_branch !== asString(row.base_branch)) ||
      liveAfter.state === 'closed' ||
      liveAfter.state === 'merged'
    ) {
      await syncLivePr(liveAfter);
      await runtime.db.query(
        `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
        [githubRepoId, prNumber, leaseOwner],
      );
      return;
    }
    files = listed.map((file) => ({
      path: file.filename,
      status: file.status,
      ...(file.previous_filename ? { previous_path: file.previous_filename } : {}),
      ...(file.sha ? { sha: file.sha } : {}),
    }));
    const loaded = await loadIntent(runtime, projectId);
    project = loaded.project;
    intent = loaded.intent;
    profile = rowProfile(project);
    principals = await runtime.db.query(`SELECT * FROM principals WHERE project_id = $1`, [
      projectId,
    ]);
    scopes = await runtime.db.query(
      `SELECT s.*, p.github_user_id AS holder_github_user_id
     FROM branch_scopes s
     JOIN principals p ON p.project_id = s.project_id AND p.id = s.holder_id
     WHERE s.project_id = $1 AND s.github_repo_id = $2 AND s.branch = $3 AND s.closed_at IS NULL`,
      [projectId, githubRepoId, asString(row.head_branch)],
    );
    headRepoId = asNumber(row.head_repo_id);
    scopeRow = headRepoId === githubRepoId ? scopes[0] : undefined;
    exceptions = await runtime.db.query(`SELECT * FROM exceptions WHERE project_id = $1`, [
      projectId,
    ]);
    evidence = await runtime.db.query(`SELECT * FROM evidence WHERE project_id = $1`, [projectId]);
    reviewSurfaceCutoff = await reviewSurfaceLegacyCutoffMs(runtime.db);
    decisionRows = await runtime.db.query(`SELECT * FROM decisions WHERE project_id = $1`, [
      projectId,
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: eval state
    decisions = decisionRows.map((item: any) => rowDecision(item));

    lookup = pathLookupFor(
      runtime.github,
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
    );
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

    for (const decision of decisions) {
      const treeSha = await certifiedDecisionTreeSha(runtime, {
        projectId,
        decision,
        constraints: intent.constraints,
        githubRepoId,
        headSha: asString(row.head_sha),
        lookup,
      });
      if (treeSha) {
        decisionTreeShaById[decision.id] = treeSha;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'github unavailable';
    const attempts = asNumber(row.attempts) + 1;
    await runtime.db.query(
      `UPDATE pr_evaluations
       SET attempts = $3,
           last_error = $4,
           next_run_at = now() + ($5 || ' seconds')::interval,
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
    // Guard against a stale pass overwriting a newer verdict (non-blocking note 1).
    const freshGuard = await runtime.db.query(
      `SELECT head_sha, eval_generation, lease_owner FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [githubRepoId, prNumber],
    );
    if (
      !freshGuard[0] ||
      asStringOrNull(freshGuard[0].head_sha) !== asString(row.head_sha) ||
      asStringOrNull(freshGuard[0].lease_owner) !== leaseOwner
    ) {
      await runtime.db.query(
        `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
        [githubRepoId, prNumber, leaseOwner],
      );
      return;
    }
    const freshRepoRows = await runtime.db.query(
      `SELECT enforcement_status FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
      [projectId, githubRepoId],
    );
    const currentEnforcement = asString(freshRepoRows[0]?.enforcement_status ?? enforcement);
    const conclusion = currentEnforcement === 'notify_only' ? 'success' : 'action_required';
    const checkName =
      asString(row.base_branch) === asString(repo.default_branch)
        ? 'IntentMeans / Scope Gate'
        : 'IntentMeans / Scope Gate (advisory)';
    try {
      const checkRunId = await publishRequiredOrAdvisoryCheck(
        runtime,
        repo,
        row,
        leaseOwner,
        asString(row.head_sha),
        checkName,
        conclusion,
        `GITHUB_UNAVAILABLE: ${message}`,
        null,
      );
      if (checkRunId !== null) {
        await runtime.db.query(
          `UPDATE pr_evaluations
           SET check_run_id = $3, check_run_head_sha = $4, lease_owner = NULL, leased_until = NULL
           WHERE github_repo_id = $1 AND pr_number = $2
             AND head_sha = $5 AND eval_generation = $6 AND lease_owner = $7`,
          [
            githubRepoId,
            prNumber,
            checkRunId,
            asString(row.head_sha),
            asString(row.head_sha),
            generation,
            leaseOwner,
          ],
        );
      }
    } catch {
      // Check posting is best-effort after API failure.
    }
    await runtime.db.query(
      `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL
       WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
      [githubRepoId, prNumber, leaseOwner],
    );
    return;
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
          holder_github_user_id: asNumberOrNull(scopeRow.holder_github_user_id),
          outcome_id: asString(scopeRow.outcome_id),
          paths: asJson<string[]>(scopeRow.paths),
          decision_id: asStringOrNull(scopeRow.decision_id),
          contender_id: asStringOrNull(scopeRow.contender_id),
        }
      : null,
    // biome-ignore lint/suspicious/noExplicitAny: eval state
    principals: principals.map((principal: any) => ({
      id: asString(principal.id),
      role: asString(principal.role) as 'owner' | 'worker' | 'delegated_closer',
      github_user_id: asNumberOrNull(principal.github_user_id),
      frozen_at: asIsoOrNull(principal.frozen_at),
      unfrozen_at: asIsoOrNull(principal.unfrozen_at),
      revoked_at: asIsoOrNull(principal.revoked_at),
    })),
    prAuthorGhId: asNumber(row.pr_author_gh_id),
    lastSenderGhId: asNumber(row.last_sender_gh_id),
    // biome-ignore lint/suspicious/noExplicitAny: eval state
    exceptions: exceptions.map((exception: any) => ({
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
    // biome-ignore lint/suspicious/noExplicitAny: eval state
    evidence: evidence.map((item: any) => ({
      target_type: asString(item.target_type),
      target_id: asString(item.target_id),
      definition_sha256: asStringOrNull(item.definition_sha256),
      github_repo_id: asNumberOrNull(item.github_repo_id),
      head_sha: asStringOrNull(item.head_sha),
      watch_tree_sha: asStringOrNull(item.watch_tree_sha),
      review_surface: asStringOrNull(item.review_surface),
      review_surface_legacy: isLegacyNullReviewSurface(item.at, reviewSurfaceCutoff),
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

  const blastRadius = {
    ...(await blastRadiusForPaths(runtime.db, projectId, [
      ...new Set(
        files.flatMap((file) =>
          file.status === 'renamed' && file.previous_path
            ? [file.path, file.previous_path]
            : [file.path],
        ),
      ),
    ])),
    // A rename contributes two paths but is one changed file.
    changed_file_count: files.length,
  };

  const cas = await runtime.db.query(
    `UPDATE pr_evaluations
     SET scope_status = $4,
         proof_status = $5,
         exception_id = $6,
         outcome_id = $7,
         touched_constraints = $8::jsonb,
         details = $9::jsonb,
         needs_eval = $11,
         next_run_at = CASE WHEN $11 THEN head_pushed_at + interval '60 seconds' ELSE next_run_at END,
         publish_pending = true,
         lease_owner = $10,
         leased_until = now() + interval '2 minutes',
         evaluated_at = now(),
         last_error = NULL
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
        blast_radius: blastRadius,
        changed_files: files.map((file) => ({ path: file.path })),
        previous_paths: files
          .filter((file) => file.status === 'renamed' && file.previous_path)
          .map((file) => file.previous_path as string),
      }),
      leaseOwner,
      result.provenancePending,
    ],
  );
  if (cas.length === 0) {
    // Re-read the row before releasing the lease.
    const fresh = await runtime.db.query(
      `SELECT eval_generation, lease_owner, head_sha, base_branch, check_run_id, check_run_head_sha
       FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
      [githubRepoId, prNumber],
    );
    if (!fresh[0]) {
      await runtime.db.query(
        `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
        [githubRepoId, prNumber, leaseOwner],
      );
      return;
    }
    // If another owner holds the lease, or generation unchanged, or head changed, return without publishing.
    if (asStringOrNull(fresh[0].lease_owner) !== leaseOwner) {
      return;
    }
    if (asNumber(fresh[0].eval_generation) === generation) {
      await runtime.db.query(
        `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
        [githubRepoId, prNumber, leaseOwner],
      );
      return;
    }
    if (asStringOrNull(fresh[0].head_sha) !== asString(row.head_sha)) {
      await runtime.db.query(
        `UPDATE pr_evaluations SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
        [githubRepoId, prNumber, leaseOwner],
      );
      return;
    }
    // Prevent a discarded evaluation from leaving a stale passing check in place.
    const [owner, name] = asString(repo.repo_full_name).split('/');
    if (owner && name) {
      try {
        const checkName =
          asString(row.base_branch) === asString(repo.default_branch)
            ? 'IntentMeans / Scope Gate'
            : 'IntentMeans / Scope Gate (advisory)';
        const freshRepoRows = await runtime.db.query(
          `SELECT enforcement_status FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
          [projectId, githubRepoId],
        );
        const currentEnforcement = asString(freshRepoRows[0]?.enforcement_status ?? enforcement);
        const checkRunId = await publishRequiredOrAdvisoryCheck(
          runtime,
          repo,
          row,
          leaseOwner,
          asString(row.head_sha),
          checkName,
          currentEnforcement === 'notify_only' ? 'success' : 'action_required',
          'IntentMeans evaluation was superseded; re-running.',
          null,
        );
        if (checkRunId !== null) {
          await runtime.db.query(
            `UPDATE pr_evaluations SET check_run_id = $3, check_run_head_sha = $4, needs_eval = true
             WHERE github_repo_id = $1 AND pr_number = $2 AND head_sha = $5`,
            [githubRepoId, prNumber, checkRunId, asString(row.head_sha), asString(row.head_sha)],
          );
        }
      } catch {
        // Best-effort.
      }
    }
    await runtime.db.query(
      `UPDATE pr_evaluations SET needs_eval = true, lease_owner = NULL, leased_until = NULL
       WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
      [githubRepoId, prNumber, leaseOwner],
    );
    return;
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
    const checkName =
      asString(row.base_branch) === asString(repo.default_branch)
        ? 'IntentMeans / Scope Gate'
        : 'IntentMeans / Scope Gate (advisory)';
    try {
      // Re-check generation/head before publishing.
      const fresh = await runtime.db.query(
        `SELECT head_sha, eval_generation, lease_owner FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = $2`,
        [githubRepoId, prNumber],
      );
      if (
        !fresh[0] ||
        asStringOrNull(fresh[0].head_sha) !== asString(row.head_sha) ||
        asNumber(fresh[0].eval_generation) !== generation ||
        asString(fresh[0].lease_owner) !== leaseOwner
      ) {
        await runtime.db.query(
          `UPDATE pr_evaluations SET needs_eval = true, publish_pending = true, lease_owner = NULL, leased_until = NULL
           WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
          [githubRepoId, prNumber, leaseOwner],
        );
        return;
      }
      let publishConclusion = result.conclusion;
      const reusableHint: number | null = null;
      if (checkName === 'IntentMeans / Scope Gate') {
        const siblings = await runtime.db.query(
          `SELECT needs_eval, scope_status, details FROM pr_evaluations
           WHERE github_repo_id = $1 AND head_sha = $2 AND base_branch = $3 AND pr_state = 'open'`,
          [githubRepoId, asString(row.head_sha), asString(repo.default_branch)],
        );
        let allPass = siblings.length > 0;
        for (const sibling of siblings) {
          const evaluated = sibling.needs_eval !== true && sibling.scope_status !== null;
          let sibConclusion = 'success';
          try {
            const d =
              typeof sibling.details === 'string' ? JSON.parse(sibling.details) : sibling.details;
            if (d && typeof d.conclusion === 'string') {
              sibConclusion = d.conclusion;
            }
          } catch {
            sibConclusion = 'success';
          }
          if (!evaluated || sibConclusion !== 'success') {
            allPass = false;
          }
        }
        if (enforcement !== 'notify_only') {
          publishConclusion = allPass ? 'success' : 'failure';
        } else {
          publishConclusion = 'success';
        }
      }
      const checkRunId = await publishRequiredOrAdvisoryCheck(
        runtime,
        repo,
        row,
        leaseOwner,
        asString(row.head_sha),
        checkName,
        publishConclusion,
        result.summary,
        reusableHint,
      );
      if (checkRunId === null) {
        await runtime.db.query(
          `UPDATE pr_evaluations SET needs_eval = true, publish_pending = true, lease_owner = NULL, leased_until = NULL
           WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $3`,
          [githubRepoId, prNumber, leaseOwner],
        );
        return;
      }
      if (checkRunId !== null) {
        await runtime.db.query(
          `UPDATE pr_evaluations
           SET check_run_id = $3, check_run_head_sha = $4, publish_pending = false,
               lease_owner = NULL, leased_until = NULL, attempts = 0
           WHERE github_repo_id = $1 AND pr_number = $2 AND head_sha = $5
             AND eval_generation = $6 AND lease_owner = $7`,
          [
            githubRepoId,
            prNumber,
            checkRunId,
            asString(row.head_sha),
            asString(row.head_sha),
            generation,
            leaseOwner,
          ],
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'publish failed';
      await runtime.db.query(
        `UPDATE pr_evaluations
         SET needs_eval = true, publish_pending = true, last_error = $3,
             attempts = attempts + 1,
             next_run_at = now() + ($4 || ' seconds')::interval,
             lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $5`,
        [
          githubRepoId,
          prNumber,
          message,
          String(backoffSeconds(asNumber(row.attempts))),
          leaseOwner,
        ],
      );
    }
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
      const frozenGithubUserId = asNumberOrNull(frozen[0].github_user_id);
      if (frozenGithubUserId !== null) {
        await enqueuePrincipalPrs(runtime.db, projectId, frozenGithubUserId);
      }
    }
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

async function leaseMergeGroups(runtime: Runtime, leaseOwner: string, limit = 10) {
  return runtime.db.transaction(async (tx) => {
    const rows = await tx.query(
      `SELECT github_repo_id, head_sha
       FROM merge_group_evaluations
       WHERE (needs_eval OR publish_pending)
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

async function evaluateLeasedMergeGroup(
  runtime: Runtime,
  row: Record<string, unknown>,
  leaseOwner: string,
): Promise<void> {
  const githubRepoId = asNumber(row.github_repo_id);
  const headSha = asString(row.head_sha);
  const generation = asNumber(row.eval_generation);
  const projectId = asString(row.project_id);
  const repos = await runtime.db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
    [projectId, githubRepoId],
  );
  const repo = repos[0];
  if (!repo) {
    await runtime.db.query(
      `UPDATE merge_group_evaluations SET needs_eval = false, publish_pending = false, lease_owner = NULL, leased_until = NULL
       WHERE github_repo_id = $1 AND head_sha = $2`,
      [githubRepoId, headSha],
    );
    return;
  }
  const enforcement = asString(repo.enforcement_status) as
    | 'notify_only'
    | 'enforced'
    | 'unprotected';
  const baseSha = asStringOrNull(row.base_sha);
  let files: ChangedFile[] = [];
  let rangeGap: string | null = null;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let project: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let intent: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let profile: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let evidence: any;
  let reviewSurfaceCutoff: number | null = null;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let decisions: any;
  // biome-ignore lint/suspicious/noExplicitAny: eval state
  let lookup: any;
  const watchTreeShaByConstraint: Record<string, string> = {};
  const decisionTreeShaById: Record<string, string> = {};
  try {
    const installationId = asNumber(repo.installation_id);
    const repoFullName = asString(repo.repo_full_name);
    let listed: PullRequestFile[];
    if (baseSha) {
      const compared = await runtime.github.compareCommits(
        installationId,
        repoFullName,
        baseSha,
        headSha,
      );
      listed = compared.files;
      if (compared.truncated) {
        rangeGap = `compare ${baseSha}...${headSha} was truncated at ${listed.length} files`;
      }
    } else {
      // Without a base only the tip commit is visible; earlier commits are not.
      listed = await runtime.github.listCommitFiles(installationId, repoFullName, headSha);
      if (listed.length >= 3000) {
        throw new Error('GITHUB_CAP_EXCEEDED');
      }
      rangeGap = 'merge group base is unknown, only the head commit was listed';
    }
    files = listed.map((file) => ({
      path: file.filename,
      status: file.status,
      ...(file.previous_filename ? { previous_path: file.previous_filename } : {}),
      ...(file.sha ? { sha: file.sha } : {}),
    }));

    const loaded = await loadIntent(runtime, projectId);
    project = loaded.project;
    intent = loaded.intent;
    profile = rowProfile(project);
    evidence = await runtime.db.query(`SELECT * FROM evidence WHERE project_id = $1`, [projectId]);
    reviewSurfaceCutoff = await reviewSurfaceLegacyCutoffMs(runtime.db);
    decisions = (
      await runtime.db.query(`SELECT * FROM decisions WHERE project_id = $1`, [projectId])
    ).map((item) => rowDecision(item));
    lookup = pathLookupFor(
      runtime.github,
      asNumber(repo.installation_id),
      asString(repo.repo_full_name),
    );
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
    for (const decision of decisions) {
      const treeSha = await certifiedDecisionTreeSha(runtime, {
        projectId,
        decision,
        constraints: intent.constraints,
        githubRepoId,
        headSha,
        lookup,
      });
      if (treeSha) {
        decisionTreeShaById[decision.id] = treeSha;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'github unavailable';
    const attempts = asNumber(row.attempts) + 1;
    await runtime.db.query(
      `UPDATE merge_group_evaluations
       SET attempts = $3,
           next_run_at = now() + ($4 || ' seconds')::interval,
           needs_eval = true
       WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $5`,
      [githubRepoId, headSha, attempts, String(backoffSeconds(attempts - 1)), leaseOwner],
    );
    const freshGuard = await runtime.db.query(
      `SELECT head_sha, eval_generation, lease_owner FROM merge_group_evaluations WHERE github_repo_id = $1 AND head_sha = $2`,
      [githubRepoId, headSha],
    );
    if (
      !freshGuard[0] ||
      asString(freshGuard[0].head_sha) !== headSha ||
      asString(freshGuard[0].lease_owner) !== leaseOwner
    ) {
      await runtime.db.query(
        `UPDATE merge_group_evaluations SET lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $3`,
        [githubRepoId, headSha, leaseOwner],
      );
      return;
    }
    const [owner, name] = asString(repo.repo_full_name).split('/');
    if (owner && name) {
      try {
        const freshRepoRows = await runtime.db.query(
          `SELECT enforcement_status FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
          [projectId, githubRepoId],
        );
        const currentEnforcement = asString(freshRepoRows[0]?.enforcement_status ?? enforcement);
        const conclusion = currentEnforcement === 'notify_only' ? 'success' : 'action_required';
        const reusableId =
          asStringOrNull(row.check_run_head_sha) === headSha
            ? asNumberOrNull(row.check_run_id)
            : null;
        const checkRunId = await runtime.github.upsertCheckRun(asNumber(repo.installation_id), {
          owner,
          repo: name,
          headSha,
          conclusion,
          summary: `GITHUB_UNAVAILABLE: ${message}`,
          checkRunId: reusableId,
        });
        await runtime.db.query(
          `UPDATE merge_group_evaluations
           SET check_run_id = $3, check_run_head_sha = $4, lease_owner = NULL, leased_until = NULL
           WHERE github_repo_id = $1 AND head_sha = $2
             AND eval_generation = $5 AND lease_owner = $6`,
          [githubRepoId, headSha, checkRunId, headSha, generation, leaseOwner],
        );
      } catch {
        // Check posting is best-effort after API failure.
      }
    }
    await runtime.db.query(
      `UPDATE merge_group_evaluations SET lease_owner = NULL, leased_until = NULL
       WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $3`,
      [githubRepoId, headSha, leaseOwner],
    );
    return;
  }

  const result = evaluateMergeGroupGate({
    enforcementStatus: enforcement,
    githubRepoId,
    headSha,
    changedFiles: files,
    rangeGap,
    profile,
    constraints: intent.constraints,
    // biome-ignore lint/suspicious/noExplicitAny: eval state
    evidence: evidence.map((item: any) => ({
      target_type: asString(item.target_type),
      target_id: asString(item.target_id),
      definition_sha256: asStringOrNull(item.definition_sha256),
      github_repo_id: asNumberOrNull(item.github_repo_id),
      head_sha: asStringOrNull(item.head_sha),
      watch_tree_sha: asStringOrNull(item.watch_tree_sha),
      review_surface: asStringOrNull(item.review_surface),
      review_surface_legacy: isLegacyNullReviewSurface(item.at, reviewSurfaceCutoff),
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

  const mergeBlastRadius = {
    ...(await blastRadiusForPaths(runtime.db, projectId, [
      ...new Set(
        files.flatMap((file) =>
          file.status === 'renamed' && file.previous_path
            ? [file.path, file.previous_path]
            : [file.path],
        ),
      ),
    ])),
    // A rename contributes two paths but is one changed file.
    changed_file_count: files.length,
  };

  const cas = await runtime.db.query(
    `UPDATE merge_group_evaluations
     SET proof_status = $4,
         touched_constraints = $5::jsonb,
         details = $6::jsonb,
         needs_eval = false,
         publish_pending = true,
         lease_owner = $7,
         leased_until = now() + interval '2 minutes',
         evaluated_at = now()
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
        blast_radius: mergeBlastRadius,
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
    const [owner, name] = asString(repo.repo_full_name).split('/');
    if (owner && name) {
      try {
        const reusableId =
          asStringOrNull(row.check_run_head_sha) === headSha
            ? asNumberOrNull(row.check_run_id)
            : null;
        const freshRepoRows = await runtime.db.query(
          `SELECT enforcement_status FROM project_repos WHERE project_id = $1 AND github_repo_id = $2 AND archived_at IS NULL`,
          [projectId, githubRepoId],
        );
        const currentEnforcement = asString(freshRepoRows[0]?.enforcement_status ?? enforcement);
        const checkRunId = await runtime.github.upsertCheckRun(asNumber(repo.installation_id), {
          owner,
          repo: name,
          headSha,
          conclusion: currentEnforcement === 'notify_only' ? 'success' : 'action_required',
          summary: 'IntentMeans evaluation was superseded; re-running.',
          checkRunId: reusableId,
        });
        await runtime.db.query(
          `UPDATE merge_group_evaluations
           SET check_run_id = $3, check_run_head_sha = $4, needs_eval = true
           WHERE github_repo_id = $1 AND head_sha = $2`,
          [githubRepoId, headSha, checkRunId, headSha],
        );
      } catch {
        // Best-effort.
      }
    }
    return;
  }

  const [owner, name] = asString(repo.repo_full_name).split('/');
  if (owner && name) {
    try {
      const fresh = await runtime.db.query(
        `SELECT head_sha, eval_generation, lease_owner FROM merge_group_evaluations WHERE github_repo_id = $1 AND head_sha = $2`,
        [githubRepoId, headSha],
      );
      if (
        !fresh[0] ||
        asString(fresh[0].head_sha) !== headSha ||
        asNumber(fresh[0].eval_generation) !== generation ||
        asString(fresh[0].lease_owner) !== leaseOwner
      ) {
        await runtime.db.query(
          `UPDATE merge_group_evaluations SET needs_eval = true, publish_pending = true, lease_owner = NULL, leased_until = NULL
           WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $3`,
          [githubRepoId, headSha, leaseOwner],
        );
        return;
      }
      const checkRunId = await runtime.github.upsertCheckRun(asNumber(repo.installation_id), {
        owner,
        repo: name,
        headSha,
        conclusion: result.conclusion,
        summary: result.summary,
        checkRunId:
          asStringOrNull(cas[0]?.check_run_head_sha) === headSha
            ? asNumberOrNull(cas[0]?.check_run_id)
            : null,
      });
      await runtime.db.query(
        `UPDATE merge_group_evaluations
         SET check_run_id = $3, check_run_head_sha = $4, publish_pending = false,
             lease_owner = NULL, leased_until = NULL, attempts = 0
         WHERE github_repo_id = $1 AND head_sha = $2
           AND eval_generation = $5 AND lease_owner = $6`,
        [githubRepoId, headSha, checkRunId, headSha, generation, leaseOwner],
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'publish failed';
      await runtime.db.query(
        `UPDATE merge_group_evaluations
         SET needs_eval = true, publish_pending = true, last_error = $3,
             attempts = attempts + 1,
             next_run_at = now() + ($4 || ' seconds')::interval,
             lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $5`,
        [
          githubRepoId,
          headSha,
          message,
          String(backoffSeconds(asNumber(row.attempts))),
          leaseOwner,
        ],
      );
    }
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
  await runtime.db.transaction(async (tx) => {
    const expired = await tx.query(
      `UPDATE exceptions
       SET revoked_at = now()
       WHERE revoked_at IS NULL AND expires_at <= now()
       RETURNING project_id`,
    );
    const projects = new Set(expired.map((row) => asString(row.project_id)));
    for (const projectId of projects) {
      await tx.query(
        `UPDATE pr_evaluations
         SET needs_eval = true, eval_generation = eval_generation + 1, next_run_at = now()
         WHERE project_id = $1 AND pr_state = 'open'`,
        [projectId],
      );
    }
  });
}

export async function reconcileOnce(runtime: Runtime, leaseOwner: string): Promise<number> {
  await expireExceptions(runtime);
  const leased = await leaseEvaluations(runtime, leaseOwner);
  for (const row of leased) {
    try {
      await evaluateLeasedPr(runtime, row, leaseOwner);
    } catch (error) {
      console.error(
        'intentmeans reconcile pr failed',
        error instanceof Error ? error.message : error,
      );
      const githubRepoId = asNumber(row.github_repo_id);
      const prNumber = asNumber(row.pr_number);
      const attempts = asNumber(row.attempts) + 1;
      await runtime.db.query(
        `UPDATE pr_evaluations
         SET needs_eval = true, publish_pending = true, last_error = $3,
             attempts = $4, next_run_at = now() + ($5 || ' seconds')::interval,
             lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND pr_number = $2 AND lease_owner = $6`,
        [
          githubRepoId,
          prNumber,
          error instanceof Error ? error.message : 'reconcile failed',
          attempts,
          String(backoffSeconds(attempts - 1)),
          leaseOwner,
        ],
      );
    }
  }
  const mergeGroups = await leaseMergeGroups(runtime, leaseOwner);
  for (const row of mergeGroups) {
    try {
      await evaluateLeasedMergeGroup(runtime, row, leaseOwner);
    } catch (error) {
      console.error(
        'intentmeans reconcile merge group failed',
        error instanceof Error ? error.message : error,
      );
      const githubRepoId = asNumber(row.github_repo_id);
      const headSha = asString(row.head_sha);
      const attempts = asNumber(row.attempts) + 1;
      await runtime.db.query(
        `UPDATE merge_group_evaluations
         SET needs_eval = true, publish_pending = true, last_error = $3,
             attempts = $4, next_run_at = now() + ($5 || ' seconds')::interval,
             lease_owner = NULL, leased_until = NULL
         WHERE github_repo_id = $1 AND head_sha = $2 AND lease_owner = $6`,
        [
          githubRepoId,
          headSha,
          error instanceof Error ? error.message : 'reconcile failed',
          attempts,
          String(backoffSeconds(attempts - 1)),
          leaseOwner,
        ],
      );
    }
  }
  await runtime.db.query(
    `DELETE FROM webhook_deliveries WHERE received_at < now() - interval '7 days'`,
  );
  await recordReconcileSuccess(runtime.db);
  return leased.length + mergeGroups.length;
}

export async function runEnforcementAudit(runtime: Runtime): Promise<void> {
  const repos = await runtime.db.query(
    `SELECT * FROM project_repos WHERE archived_at IS NULL AND enforcement_status IN ('enforced', 'unprotected') AND workflow_mode <> 'trunk_direct' ORDER BY github_repo_id ASC`,
  );
  const appId = Number(runtime.config.githubAppId ?? '0');
  for (const repo of repos) {
    try {
      const protection = await refreshDefaultBranchProtection(runtime.db, runtime.github, repo);
      const audit = await runtime.github.auditBranchProtection(
        asNumber(repo.installation_id),
        asString(repo.repo_full_name),
        asString(repo.default_branch),
        appId,
      );
      const transient =
        protection.status === 'unknown' ||
        audit.unknown === true ||
        audit.reasons.some((reason) => /unavailable|GitHub branch protection/i.test(reason));
      const failed = !transient && (!audit.ok || protection.status === 'unprotected');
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
    } catch (error) {
      console.error(
        'intentmeans enforcement audit failed',
        error instanceof Error ? error.message : error,
      );
    }
  }
}
