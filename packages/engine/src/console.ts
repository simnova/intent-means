import {
  IntentMeansError,
  pathGroupFor,
  publicDecision,
  verdictMeetsReviewSurface,
} from '@intentmeans/kernel';
import { type AuthPrincipal, requireRole } from './auth.js';
import { blastRadiusForPaths, loadBoundedContexts, loadGlossaryTerms } from './domain-model.js';
import {
  asIso,
  asJson,
  asNumber,
  asNumberOrNull,
  asString,
  asStringOrNull,
  rowDecision,
  rowIntent,
  rowProfile,
} from './json.js';
import { loadProjectPersonas, publicPersonaFromRow } from './personas.js';
import { isLegacyNullReviewSurface, reviewSurfaceLegacyCutoffMs } from './review-surface.js';
import type { Runtime } from './runtime.js';
import { createSettlementProver } from './settlement-proof.js';

type Json = Record<string, unknown>;

function asObject(input: unknown): Json {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  return input as Json;
}

function shortSha(sha: string | null): string | null {
  return sha ? sha.slice(0, 7) : null;
}

function compareDecisionIds(a: { id: string }, b: { id: string }): number {
  const ma = /^D-(\d+)$/.exec(a.id);
  const mb = /^D-(\d+)$/.exec(b.id);
  if (ma && mb) return Number(ma[1]) - Number(mb[1]);
  if (ma) return -1;
  if (mb) return 1;
  return a.id.localeCompare(b.id);
}

export async function getConsoleState(
  runtime: Runtime,
  principal: Pick<AuthPrincipal, 'projectId' | 'principalId' | 'role' | 'closerScope'>,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker', 'delegated_closer']);
  asObject(bodyUnknown);
  const projects = await runtime.db.query(`SELECT * FROM projects WHERE id = $1`, [
    principal.projectId,
  ]);
  const project = projects[0];
  if (!project) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown project');
  }
  const profile = rowProfile(project);
  const intentVersion = asNumber(project.intent_version);
  const intentRows =
    intentVersion === 0
      ? []
      : await runtime.db.query(
          `SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2`,
          [principal.projectId, intentVersion],
        );
  const intent = intentRows[0]
    ? rowIntent(intentRows[0])
    : {
        version: 0,
        purpose: '',
        end_state: '',
        outcomes: [],
        constraints: [],
        forbidden: [],
        unlocked: [],
      };

  const personas = await loadProjectPersonas(runtime.db, principal.projectId);
  const personaByPrincipal = new Map(personas.map((persona) => [persona.principal_id, persona]));
  const principalRows = await runtime.db.query(
    `SELECT id, role, agent_id, display_name, harness, model, personality, capabilities
     FROM principals WHERE project_id = $1 AND revoked_at IS NULL`,
    [principal.projectId],
  );

  const repos = await runtime.db.query(
    `SELECT * FROM project_repos WHERE project_id = $1 AND archived_at IS NULL`,
    [principal.projectId],
  );
  const prs = await runtime.db.query(
    `SELECT * FROM pr_evaluations WHERE project_id = $1 AND pr_state = 'open' ORDER BY pr_number ASC`,
    [principal.projectId],
  );
  const decisions = (
    await runtime.db.query(`SELECT * FROM decisions WHERE project_id = $1`, [principal.projectId])
  )
    .map((row) => rowDecision(row))
    .sort(compareDecisionIds);
  const evidence = await runtime.db.query(
    `SELECT * FROM evidence WHERE project_id = $1 ORDER BY seq DESC`,
    [principal.projectId],
  );
  const legacyCutoff = await reviewSurfaceLegacyCutoffMs(runtime.db);
  const rowLegacyNull = (row: Record<string, unknown>): boolean =>
    isLegacyNullReviewSurface(row.at, legacyCutoff);

  const pullRequests: Array<Record<string, unknown>> = [];
  for (const pr of prs) {
    const githubRepoId = asNumber(pr.github_repo_id);
    const repo = repos.find((row) => asNumber(row.github_repo_id) === githubRepoId);
    const details = pr.details ? asJson<Record<string, unknown>>(pr.details) : {};
    const scopeStatus = asStringOrNull(pr.scope_status);
    const storedChangedFiles =
      scopeStatus !== null && Array.isArray(details.changed_files)
        ? (details.changed_files as Array<{ path?: string }>).map((file) =>
            String(file.path ?? file),
          )
        : null;
    const storedPreviousPaths =
      storedChangedFiles !== null && Array.isArray(details.previous_paths)
        ? (details.previous_paths as unknown[]).map((path) => String(path))
        : [];
    let changedFiles: string[];
    let groupingPaths: string[];
    if (storedChangedFiles !== null) {
      changedFiles = storedChangedFiles;
      groupingPaths = [...new Set([...changedFiles, ...storedPreviousPaths])];
    } else if (repo) {
      try {
        const files = await runtime.github.listPullRequestFiles(
          asNumber(repo.installation_id),
          asString(repo.repo_full_name),
          asNumber(pr.pr_number),
        );
        changedFiles = files.map((file) => file.filename);
        groupingPaths = [
          ...new Set(
            files.flatMap((file) =>
              file.status === 'renamed' && file.previous_filename
                ? [file.filename, file.previous_filename]
                : [file.filename],
            ),
          ),
        ];
      } catch {
        changedFiles = [];
        groupingPaths = [];
      }
    } else {
      changedFiles = [];
      groupingPaths = [];
    }
    const groups = new Map<string, string[]>();
    for (const path of groupingPaths) {
      const group = pathGroupFor(path, profile.scope_gate.path_groups);
      const list = groups.get(group) ?? [];
      list.push(path);
      groups.set(group, list);
    }
    const pathGroups = [...groups.entries()].map(([group, paths]) => ({
      group,
      paths,
      over_limit: groups.size > profile.scope_gate.amber_max_path_groups,
    }));
    const touched = asJson<string[]>(pr.touched_constraints ?? []);
    const triggered = intent.constraints
      .filter((constraint) => touched.includes(constraint.id) || constraint.status === 'active')
      .map((constraint) => ({
        id: constraint.id,
        invariant: constraint.invariant,
        surface: constraint.surface,
        requires_review_surface: constraint.requires_review_surface ?? null,
        accepted_kinds:
          profile.surfaces.find((surface) => surface.id === constraint.surface)?.accepted_kinds ??
          [],
        blocks_merge: constraint.blocks_merge,
        watch_paths: constraint.watch_paths,
        definition_sha256: constraint.definition_sha256,
        touched: touched.includes(constraint.id),
      }));
    const proofStatus = asStringOrNull(pr.proof_status);
    const storedBlast = details.blast_radius;
    const blastRadius =
      storedBlast && typeof storedBlast === 'object'
        ? storedBlast
        : await blastRadiusForPaths(runtime.db, principal.projectId, changedFiles);
    const amber =
      scopeStatus === 'spill' ||
      pathGroups.length > profile.scope_gate.amber_max_path_groups ||
      proofStatus === 'pending';
    const prHeadSha = asString(pr.head_sha);
    let hasShaPinnedPass = false;
    let allTouchedPass = touched.length > 0;
    for (const constraintId of touched) {
      const constraint = intent.constraints.find((item) => item.id === constraintId);
      if (!constraint) {
        allTouchedPass = false;
        break;
      }
      const pathless = !constraint.watch_paths || constraint.watch_paths.length === 0;
      const candidates = evidence.filter(
        (row) =>
          asString(row.target_type) === 'constraint' &&
          asString(row.target_id) === constraintId &&
          asString(row.tier) === 'real_surface_verdict' &&
          asString(row.result) !== 'info' &&
          asStringOrNull(row.definition_sha256) === constraint.definition_sha256 &&
          verdictMeetsReviewSurface(
            asString(row.result),
            constraint.requires_review_surface,
            asStringOrNull(row.review_surface),
            { legacyNull: rowLegacyNull(row) },
          ) &&
          (pathless
            ? asNumberOrNull(row.github_repo_id) === null && asStringOrNull(row.head_sha) === null
            : asNumberOrNull(row.github_repo_id) === githubRepoId &&
              asStringOrNull(row.head_sha) === prHeadSha),
      );
      candidates.sort(
        (left, right) => (asNumberOrNull(right.seq) ?? 0) - (asNumberOrNull(left.seq) ?? 0),
      );
      const latest = candidates[0];
      if (!latest || asString(latest.result) !== 'pass') {
        allTouchedPass = false;
        break;
      }
      if (!pathless) {
        hasShaPinnedPass = true;
      }
    }
    const humanVerdictAttached = allTouchedPass && hasShaPinnedPass;
    pullRequests.push({
      github_repo_id: githubRepoId,
      repo_full_name: repo ? asString(repo.repo_full_name) : String(githubRepoId),
      pr_number: asNumber(pr.pr_number),
      head_sha: asString(pr.head_sha),
      head_sha_short: shortSha(asString(pr.head_sha)),
      head_branch: asString(pr.head_branch),
      base_branch: asString(pr.base_branch),
      scope_status: scopeStatus,
      proof_status: proofStatus,
      changed_files: changedFiles,
      path_groups: pathGroups,
      path_group_limit: profile.scope_gate.amber_max_path_groups,
      triggered_constraints: triggered,
      evaluation_pending: pr.needs_eval === true,
      evaluation_error:
        pr.needs_eval === true && typeof pr.last_error === 'string' && pr.last_error.trim()
          ? { message: pr.last_error, attempts: asNumber(pr.attempts) }
          : null,
      amber,
      cleared: scopeStatus === 'ok' && proofStatus === 'verified' && pr.needs_eval !== true,
      human_verdict_attached: humanVerdictAttached,
      blast_radius: blastRadius,
      details,
    });
  }

  const proveContenders = createSettlementProver({
    runtime,
    profile,
    intent,
    repos,
    openPrs: prs,
    evidence,
    legacyCutoff,
  });
  // Together, so a load does not wait on GitHub once per settled Decision.
  const proofsByDecision = await Promise.all(decisions.map(proveContenders));
  const decisionViews: Array<Record<string, unknown>> = [];
  for (const [decisionIndex, decision] of decisions.entries()) {
    const proofs = proofsByDecision[decisionIndex] ?? [];
    const contenders = decision.contenders.map((contender, index) => {
      const proof = proofs[index];
      const human = proof?.humanVerdict;
      const automated = evidence.filter(
        (row) =>
          asString(row.target_type) === 'contender' &&
          asString(row.target_id) === contender.id &&
          asString(row.tier) === 'agent_harness',
      );
      return {
        ...contender,
        current_head_sha: proof?.currentHeadSha ?? null,
        proof_attached: Boolean(proof?.proof),
        human_verdict: human
          ? {
              result: asString(human.result),
              summary: asStringOrNull(human.summary),
              review_surface: asStringOrNull(human.review_surface),
              environment_tier: asStringOrNull(human.environment_tier),
              actor_id: asString(human.actor_id),
              head_sha: asStringOrNull(human.head_sha),
              persona: personaByPrincipal.get(asString(human.actor_id)) ?? null,
            }
          : null,
        automated_runs: automated.map((row) => ({
          id: asString(row.id),
          result: asString(row.result),
          kind: asString(row.kind),
          review_surface: asStringOrNull(row.review_surface),
          environment_tier: asStringOrNull(row.environment_tier),
          summary: asStringOrNull(row.summary),
          actor_id: asString(row.actor_id),
          persona: personaByPrincipal.get(asString(row.actor_id)) ?? null,
          sealed: false,
        })),
      };
    });
    // Two proven contenders need a human choice, so neither is offered.
    const provenIndexes =
      decision.status === 'awaiting_real_surface'
        ? proofs.flatMap((proof, index) => (proof.verifiedHeadSha ? [index] : []))
        : [];
    const settleIndex = provenIndexes.length === 1 ? provenIndexes[0] : undefined;
    decisionViews.push({
      ...publicDecision(decision),
      contenders,
      proof_attached:
        contenders.some((contender) => contender.proof_attached) ||
        (decision.status === 'certified' && decision.verdict?.result === 'pass'),
      settle_unlocked: settleIndex !== undefined,
      settleable_contender_id:
        settleIndex === undefined ? null : (decision.contenders[settleIndex]?.id ?? null),
      verified_head_sha:
        settleIndex === undefined ? null : (proofs[settleIndex]?.verifiedHeadSha ?? null),
      current_head_sha:
        pullRequests.find((pr) => pr.head_branch === decision.contenders[0]?.ref)?.head_sha ??
        decision.contenders[0]?.ref ??
        null,
    });
  }

  const boundedContexts = await loadBoundedContexts(runtime.db, principal.projectId);
  const glossaryTerms = await loadGlossaryTerms(runtime.db, principal.projectId);

  const settledRows = await runtime.db.query(
    `SELECT ref_id, payload FROM events
     WHERE project_id = $1 AND kind = 'note' AND ref_id LIKE 'SD-%'
     ORDER BY ref_id ASC`,
    [principal.projectId],
  );
  const settledDecisions = settledRows.flatMap((row) => {
    const payload = asJson<Record<string, unknown>>(row.payload ?? {});
    const settled = payload.settled_decision;
    if (settled && typeof settled === 'object' && !Array.isArray(settled)) {
      return [settled as Record<string, unknown>];
    }
    return [];
  });

  const receipts = evidence
    .filter((row) => asString(row.tier) === 'real_surface_verdict')
    .map((row) => ({
      id: asString(row.id),
      target_type: asString(row.target_type),
      target_id: asString(row.target_id),
      definition_sha256: asStringOrNull(row.definition_sha256),
      github_repo_id: row.github_repo_id === null ? null : asNumber(row.github_repo_id),
      result: asString(row.result),
      summary: asStringOrNull(row.summary),
      review_surface: asStringOrNull(row.review_surface),
      environment_tier: asStringOrNull(row.environment_tier),
      actor_id: asString(row.actor_id),
      head_sha: asStringOrNull(row.head_sha),
      created_at: asIso(row.at),
      persona: personaByPrincipal.get(asString(row.actor_id)) ?? null,
    }));

  return {
    project: {
      id: asString(project.id),
      name: asString(project.name),
      intent_version: intentVersion,
    },
    viewer: {
      principal_id: principal.principalId,
      role: principal.role,
      closer_scope: principal.closerScope,
    },
    intent: {
      version: intent.version,
      purpose: intent.purpose,
      end_state: intent.end_state,
      outcomes: intent.outcomes,
      constraints: intent.constraints,
      forbidden: intent.forbidden,
      unlocked: intent.unlocked,
    },
    locked_constraints: intent.constraints.filter((constraint) => constraint.status === 'active'),
    bounded_contexts: boundedContexts,
    ubiquitous_language: glossaryTerms,
    profile,
    personas: principalRows
      .map((row) => publicPersonaFromRow(row))
      .filter((persona) => persona !== null),
    pull_requests: pullRequests,
    decisions: decisionViews,
    settled_decisions: settledDecisions,
    receipts,
  };
}

export async function confirmHumanVerdict(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'delegated_closer']);
  const body = asObject(bodyUnknown);
  const expectedHead =
    typeof body.expected_head_sha === 'string' ? body.expected_head_sha.trim() : '';
  const githubRepoId = body.github_repo_id;
  const prNumber = body.pr_number;
  if (!expectedHead) {
    throw new IntentMeansError('VALIDATION_ERROR', 'expected_head_sha is required');
  }
  if (typeof githubRepoId !== 'number' || !Number.isInteger(githubRepoId) || githubRepoId <= 0) {
    throw new IntentMeansError('VALIDATION_ERROR', 'github_repo_id must be a positive integer');
  }
  if (typeof prNumber !== 'number' || !Number.isInteger(prNumber) || prNumber <= 0) {
    throw new IntentMeansError('VALIDATION_ERROR', 'pr_number must be a positive integer');
  }
  const rows = await runtime.db.query(
    `SELECT head_sha FROM pr_evaluations WHERE project_id = $1 AND github_repo_id = $2 AND pr_number = $3`,
    [principal.projectId, githubRepoId, prNumber],
  );
  const row = rows[0];
  if (!row) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown PR in project');
  }
  const current = asString(row.head_sha);
  if (current !== expectedHead) {
    throw new IntentMeansError(
      'SHA_MISMATCH',
      'STALE_HEAD: a newer commit landed mid-review; verdict blocked',
    );
  }
  return { ok: true, stale: false };
}
