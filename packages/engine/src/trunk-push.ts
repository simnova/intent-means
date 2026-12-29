import type { PullRequestFile } from '@intentmeans/github';
import { anyPathMatches, filterRepoPrefixes, type HardConstraint } from '@intentmeans/kernel';
import { asNumber, asString, rowIntent } from './json.js';
import type { Runtime } from './runtime.js';

type Json = Record<string, unknown>;
type PathSource = 'payload' | 'compare' | 'commit' | 'partial';

function isZeroSha(value: string): boolean {
  return value.length > 0 && /^0+$/.test(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function payloadPaths(payload: Json): string[] {
  const paths: string[] = [];
  if (!Array.isArray(payload.commits)) {
    return paths;
  }
  for (const commit of payload.commits) {
    if (!commit || typeof commit !== 'object' || Array.isArray(commit)) {
      continue;
    }
    const record = commit as Json;
    for (const field of ['added', 'modified', 'removed'] as const) {
      const value = record[field];
      if (isStringArray(value)) {
        paths.push(...value);
      }
    }
  }
  return paths;
}

function trustworthyPayloadPaths(payload: Json, before: string): string[] | null {
  if (payload.forced === true) {
    return null;
  }
  if (!before || isZeroSha(before)) {
    return null;
  }
  const commits = payload.commits;
  if (!Array.isArray(commits) || commits.length === 0 || commits.length >= 2048) {
    return null;
  }
  for (const commit of commits) {
    if (!commit || typeof commit !== 'object' || Array.isArray(commit)) {
      return null;
    }
    const record = commit as Json;
    if (
      !isStringArray(record.added) ||
      !isStringArray(record.modified) ||
      !isStringArray(record.removed)
    ) {
      return null;
    }
  }
  return payloadPaths(payload);
}

function filesToPaths(files: PullRequestFile[]): string[] {
  const paths: string[] = [];
  for (const file of files) {
    paths.push(file.filename);
    if (file.previous_filename) {
      paths.push(file.previous_filename);
    }
  }
  return paths;
}

async function loadCurrentConstraints(
  runtime: Runtime,
  projectId: string,
): Promise<HardConstraint[]> {
  const projects = await runtime.db.query(`SELECT * FROM projects WHERE id = $1`, [projectId]);
  const project = projects[0];
  if (!project) {
    return [];
  }
  const version = asNumber(project.intent_version);
  if (version === 0) {
    return [];
  }
  const rows = await runtime.db.query(
    `SELECT * FROM intent_versions WHERE project_id = $1 AND version = $2`,
    [projectId, version],
  );
  return rows[0] ? rowIntent(rows[0]).constraints : [];
}

export async function evaluateTrunkPush(
  runtime: Runtime,
  repo: Record<string, unknown>,
  payload: Json,
): Promise<void> {
  const projectId = asString(repo.project_id);
  const githubRepoId = asNumber(repo.github_repo_id);
  const installationId = asNumber(repo.installation_id);
  const repoFullName = asString(repo.repo_full_name);
  const before = typeof payload.before === 'string' ? payload.before : '';
  const after = typeof payload.after === 'string' ? payload.after : '';
  const forced = payload.forced === true;
  const known = new Set<string>();
  let evaluationComplete = true;
  let pathSource: PathSource = 'payload';

  const payloadTrusted = trustworthyPayloadPaths(payload, before);
  if (payloadTrusted) {
    for (const path of payloadTrusted) {
      known.add(path);
    }
    pathSource = 'payload';
  } else if (!before || isZeroSha(before)) {
    try {
      const files = await runtime.github.listCommitFiles(installationId, repoFullName, after);
      for (const path of filesToPaths(files)) {
        known.add(path);
      }
      pathSource = 'commit';
      evaluationComplete = false;
    } catch {
      for (const path of payloadPaths(payload)) {
        known.add(path);
      }
      pathSource = 'partial';
      evaluationComplete = false;
    }
  } else {
    try {
      const primary = await runtime.github.compareCommits(
        installationId,
        repoFullName,
        before,
        after,
      );
      for (const path of filesToPaths(primary.files)) {
        known.add(path);
      }
      if (primary.truncated) {
        evaluationComplete = false;
      }
      if (forced) {
        // Three-dot compare misses content dropped by a force push, so also
        // compare in reverse and union the paths.
        try {
          const reverse = await runtime.github.compareCommits(
            installationId,
            repoFullName,
            after,
            before,
          );
          for (const path of filesToPaths(reverse.files)) {
            known.add(path);
          }
          if (reverse.truncated) {
            evaluationComplete = false;
          }
        } catch {
          evaluationComplete = false;
        }
      }
      if (!evaluationComplete) {
        pathSource = 'partial';
        for (const path of payloadPaths(payload)) {
          known.add(path);
        }
      } else {
        pathSource = 'compare';
      }
    } catch {
      evaluationComplete = false;
      pathSource = 'partial';
      for (const path of payloadPaths(payload)) {
        known.add(path);
      }
    }
  }

  const changedPaths = [...known].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const constraints = await loadCurrentConstraints(runtime, projectId);
  const matched: HardConstraint[] = [];
  let watchesTrunkRepoBlocksMerge = false;
  for (const constraint of constraints) {
    if (constraint.status !== 'active') {
      continue;
    }
    const prefixes = filterRepoPrefixes(constraint.watch_paths, githubRepoId);
    // Empty watch_paths is a globally scoped constraint (cf.
    // scope-gate.ts touchedConstraintsFor): it is always touched on a
    // trunk push in this repo. A constraint whose watch_paths are all
    // scoped to another repo also yields no prefixes here, but it is
    // not global and must not match or fail closed for this repo.
    const pathless = constraint.watch_paths.length === 0;
    if (constraint.blocks_merge && (pathless || prefixes.length > 0)) {
      watchesTrunkRepoBlocksMerge = true;
    }
    if (pathless || anyPathMatches(changedPaths, prefixes)) {
      matched.push(constraint);
    }
  }
  const matchedConstraintIds = matched
    .map((c) => c.id)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  // Fail closed: incomplete evaluation is treated as touching a blocking
  // constraint whenever one watches this repo, even if no match is proven.
  const hardConstraintTouched =
    matched.some((c) => c.blocks_merge === true) ||
    (!evaluationComplete && watchesTrunkRepoBlocksMerge);

  await runtime.db.query(
    `INSERT INTO events (project_id, kind, ref_id, payload) VALUES ($1, 'trunk_push_evaluated', $2, $3::jsonb)`,
    [
      projectId,
      after,
      JSON.stringify({
        github_repo_id: githubRepoId,
        before,
        after,
        changed_paths: changedPaths,
        matched_constraint_ids: matchedConstraintIds,
        hard_constraint_touched: hardConstraintTouched,
        evaluation_complete: evaluationComplete,
        path_source: pathSource,
      }),
    ],
  );
}
