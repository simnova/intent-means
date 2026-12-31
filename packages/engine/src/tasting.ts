import { IntentMeansError, publicDecision } from '@intentmeans/kernel';
import { type AuthPrincipal, requireRole } from './auth.js';
import { asIso, asJson, asNumber, asString, rowDecision, rowIntent, rowProfile } from './json.js';
import type { Runtime } from './runtime.js';

type Json = Record<string, unknown>;

function asObject(input: unknown): Json {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  return input as Json;
}

export async function getTastingFlight(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'delegated_closer']);
  const body = asObject(bodyUnknown ?? {});
  const surfaceFilter = typeof body.surface === 'string' ? body.surface : undefined;
  const projects = await runtime.db.query(`SELECT * FROM projects WHERE id = $1`, [
    principal.projectId,
  ]);
  const project = projects[0];
  if (!project) {
    throw new IntentMeansError('NOT_FOUND', 'Unknown project');
  }
  const profile = rowProfile(project);
  const surfaces = profile.surfaces.filter((surface) =>
    surfaceFilter ? surface.id === surfaceFilter : true,
  );
  if (principal.role === 'delegated_closer') {
    const allowed = new Set(principal.closerScope?.surfaces ?? []);
    for (const surface of surfaces) {
      if (!allowed.has(surface.id)) {
        throw new IntentMeansError('FORBIDDEN_SCOPE', 'surface is outside closer_scope');
      }
    }
  }

  const decisions = (
    await runtime.db.query(
      `SELECT * FROM decisions WHERE project_id = $1 AND status = 'awaiting_real_surface'`,
      [principal.projectId],
    )
  ).map((row) => rowDecision(row));
  const pendingPrs = await runtime.db.query(
    `SELECT * FROM pr_evaluations
     WHERE project_id = $1 AND pr_state = 'open' AND scope_status = 'ok' AND proof_status = 'pending'
     ORDER BY created_at ASC`,
    [principal.projectId],
  );
  const mergeGroups = await runtime.db.query(
    `SELECT * FROM merge_group_evaluations
     WHERE project_id = $1 AND (proof_status = 'pending' OR proof_status IS NULL)
     ORDER BY head_sha ASC`,
    [principal.projectId],
  );
  const evidence = await runtime.db.query(
    `SELECT * FROM evidence WHERE project_id = $1 ORDER BY seq DESC`,
    [principal.projectId],
  );
  const repos = await runtime.db.query(
    `SELECT github_repo_id, repo_full_name FROM project_repos WHERE project_id = $1 AND archived_at IS NULL`,
    [principal.projectId],
  );
  const repoName = new Map(
    repos.map((repo) => [asNumber(repo.github_repo_id), asString(repo.repo_full_name)]),
  );

  const intentVersion = asNumber(project.intent_version);
  const intentRows =
    intentVersion === 0
      ? []
      : await runtime.db.query(
          `SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2`,
          [principal.projectId, intentVersion],
        );
  const constraintSurfaceById = new Map<string, string>();
  if (intentRows[0]) {
    for (const constraint of rowIntent(intentRows[0]).constraints) {
      if (constraint.surface) {
        constraintSurfaceById.set(constraint.id, constraint.surface);
      }
    }
  }
  // Match each pending PR to the surfaces declared on the constraints it touches in the
  // current intent version. A PR with no surface-bound touched constraint falls back to the
  // surface of an awaiting decision whose contender matches its repo and head branch, and
  // otherwise to every returned surface so it is not lost.
  const prSurfaces = pendingPrs.map((row) => {
    const touched = asJson<string[]>(row.touched_constraints ?? []);
    const boundSurfaces = new Set<string>();
    for (const constraintId of touched) {
      const surface = constraintSurfaceById.get(constraintId);
      if (surface) {
        boundSurfaces.add(surface);
      }
    }
    if (boundSurfaces.size > 0) {
      return boundSurfaces;
    }
    const githubRepoId = asNumber(row.github_repo_id);
    const headBranch = asString(row.head_branch);
    const contenderSurfaces = new Set(
      decisions
        .filter((decision) =>
          decision.contenders.some(
            (contender) =>
              Number(contender.github_repo_id) === githubRepoId && contender.ref === headBranch,
          ),
        )
        .map((decision) => decision.surface),
    );
    return contenderSurfaces.size > 0
      ? contenderSurfaces
      : new Set(surfaces.map((surface) => surface.id));
  });

  // Match each pending merge group to the surfaces of the constraints it touches in the
  // current intent version, plus the surface of any awaiting decision that shares a
  // touched constraint (or names none), since such a decision can be what holds the
  // group. A group that has not been evaluated yet (proof_status NULL or needs_eval) and
  // a group with no surface-bound touched constraint and no matching decision fall back
  // to every returned surface so it is not lost.
  const mergeGroupSurfaces = mergeGroups.map((row) => {
    const allSurfaces = new Set(surfaces.map((surface) => surface.id));
    if (row.proof_status == null || row.needs_eval === true) {
      return allSurfaces;
    }
    const touched = asJson<string[]>(row.touched_constraints ?? []);
    const boundSurfaces = new Set<string>();
    for (const constraintId of touched) {
      const surface = constraintSurfaceById.get(constraintId);
      if (surface) {
        boundSurfaces.add(surface);
      }
    }
    for (const decision of decisions) {
      if (
        !decision.constraint_ids?.length ||
        decision.constraint_ids.some((constraintId) => touched.includes(constraintId))
      ) {
        if (decision.surface) {
          boundSurfaces.add(decision.surface);
        }
      }
    }
    return boundSurfaces.size > 0 ? boundSurfaces : allSurfaces;
  });

  const cap = profile.attention_budget.max_pending_prs_per_surface;
  return {
    surfaces: surfaces.map((surface) => {
      const surfaceDecisions = decisions
        .filter((decision) => decision.surface === surface.id)
        .map((decision) => {
          const displayKeys = surface.metrics_schema.slice(0, 3);
          const contender_cards = decision.contenders.map((contender) => {
            const latest = evidence.find((row) => {
              if (asString(row.target_type) !== 'contender') return false;
              if (asString(row.target_id) !== contender.id) return false;
              const metrics =
                row.metrics && typeof row.metrics === 'object'
                  ? asJson<Record<string, unknown>>(row.metrics)
                  : null;
              if (!metrics) return false;
              return displayKeys.some((key) => key in metrics);
            });
            const metrics =
              latest?.metrics && typeof latest.metrics === 'object'
                ? asJson<Record<string, unknown>>(latest.metrics)
                : {};
            return {
              contender_id: contender.id,
              label: contender.label,
              launch_handle: contender.launch_handle ?? null,
              head_sha: latest ? asString(latest.head_sha) || null : null,
              tradeoff_card: displayKeys.map((key) => ({
                key,
                value: metrics[key] ?? null,
              })),
            };
          });
          const first = contender_cards[0];
          return {
            ...publicDecision(decision),
            launch_handle: first?.launch_handle ?? null,
            tradeoff_card: first?.tradeoff_card ?? displayKeys.map((key) => ({ key, value: null })),
            contender_cards,
          };
        });
      const matchingPrs = pendingPrs.filter((_, index) => prSurfaces[index]?.has(surface.id));
      const matchingMergeGroups = mergeGroups.filter((_, index) =>
        mergeGroupSurfaces[index]?.has(surface.id),
      );
      const pending = matchingPrs.slice(0, cap).map((row) => {
        const githubRepoId = asNumber(row.github_repo_id);
        const fullName = repoName.get(githubRepoId) ?? String(githubRepoId);
        return {
          github_repo_id: githubRepoId,
          pr_number: asNumber(row.pr_number),
          head_sha: asString(row.head_sha),
          url: `https://github.com/${fullName}/pull/${asNumber(row.pr_number)}`,
          created_at: asIso(row.created_at),
          launch_handle: `https://github.com/${fullName}/pull/${asNumber(row.pr_number)}`,
        };
      });
      return {
        id: surface.id,
        decisions: surfaceDecisions,
        pending_prs: pending,
        total_pending_prs: matchingPrs.length,
        pending_merge_groups: matchingMergeGroups.map((row) => ({
          github_repo_id: asNumber(row.github_repo_id),
          head_sha: asString(row.head_sha),
          proof_status: row.proof_status,
        })),
      };
    }),
  };
}
