import { contextCoversPath } from './capsule-related.js';
import type { BoundedContext } from './domain-model.js';
import { prefixesOverlap } from './paths.js';

export type CapsuleScope = {
  github_repo_id: number;
  branch: string;
  holder_id: string;
  outcome_id: string;
  paths: string[];
  advisory_paths?: string[];
  external_ref?: string | null;
  claimed_at?: string | null;
  expires_at?: string | null;
  base_sha?: string | null;
  host?: string | null;
};

export type ActiveWorkEntry = {
  branch: string;
  holder_id?: string;
  external_ref?: string;
  host?: string;
  base_sha?: string;
  expires_at?: string;
  mine: boolean;
  shared?: string[];
  shared_omitted?: number;
  stale?: boolean;
};

function stripTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

function sharedPathsFor(requestPaths: string[], scopePaths: string[]): string[] {
  const shared: string[] = [];
  for (const requestPath of requestPaths) {
    for (const scopePath of scopePaths) {
      if (!prefixesOverlap(requestPath, scopePath)) {
        continue;
      }
      // The more specific (longer) string names the shared file or folder.
      const candidate =
        stripTrailingSlash(requestPath).length >= stripTrailingSlash(scopePath).length
          ? requestPath
          : scopePath;
      if (!shared.includes(candidate)) {
        shared.push(candidate);
      }
    }
  }
  shared.sort((left, right) => {
    const byLength = stripTrailingSlash(right).length - stripTrailingSlash(left).length;
    return byLength !== 0 ? byLength : left.localeCompare(right);
  });
  return shared;
}

function specificity(entry: ActiveWorkEntry): number {
  return (entry.shared ?? []).reduce(
    (max, path) => Math.max(max, stripTrailingSlash(path).length),
    0,
  );
}

/**
 * Open branch scopes overlapping the requested paths (via claimed paths or
 * advisory paths on the scope side). Scopes sharing only a bounded context
 * are counted, not listed; that count covers peers only, never the viewer's
 * own scopes. Advisory paths are coordination-only: they are read here and
 * nowhere in any gate.
 */
export function computeActiveWork(args: {
  scopes: CapsuleScope[];
  paths: string[];
  viewerPrincipalId?: string;
  nowIso?: string;
  matchedContexts: BoundedContext[];
}): {
  activeWork: ActiveWorkEntry[];
  /** Repo id per active_work entry, aligned by index; internal matching only. */
  activeWorkRepoIds: number[];
  contextOnlyCount: number;
} {
  const nowMs = args.nowIso ? Date.parse(args.nowIso) : Number.NaN;
  const wrapped: Array<{ entry: ActiveWorkEntry; githubRepoId: number }> = [];
  let contextOnlyCount = 0;
  for (const scope of args.scopes) {
    const allScopePaths = [...scope.paths, ...(scope.advisory_paths ?? [])];
    const shared = sharedPathsFor(args.paths, allScopePaths);
    if (shared.length === 0) {
      const sharesContext = allScopePaths.some((path) =>
        args.matchedContexts.some((context) => contextCoversPath(context, path)),
      );
      if (sharesContext && scope.holder_id !== args.viewerPrincipalId) {
        contextOnlyCount += 1;
      }
      continue;
    }
    const entry: ActiveWorkEntry = {
      branch: scope.branch,
      holder_id: scope.holder_id,
      mine: args.viewerPrincipalId !== undefined && scope.holder_id === args.viewerPrincipalId,
      shared,
    };
    if (scope.external_ref) {
      entry.external_ref = scope.external_ref;
    }
    if (scope.host) {
      entry.host = scope.host;
    }
    if (scope.base_sha) {
      entry.base_sha = scope.base_sha;
    }
    if (scope.expires_at) {
      entry.expires_at = scope.expires_at;
      if (!Number.isNaN(nowMs) && Date.parse(scope.expires_at) <= nowMs) {
        entry.stale = true;
      }
    }
    wrapped.push({ entry, githubRepoId: scope.github_repo_id });
  }
  wrapped.sort((left, right) => {
    const bySpecificity = specificity(right.entry) - specificity(left.entry);
    if (bySpecificity !== 0) {
      return bySpecificity;
    }
    if ((left.entry.shared?.length ?? 0) !== (right.entry.shared?.length ?? 0)) {
      return (right.entry.shared?.length ?? 0) - (left.entry.shared?.length ?? 0);
    }
    return left.entry.branch.localeCompare(right.entry.branch);
  });
  // Limit peer payloads: the viewer's own entry carries only identity
  // flags, and peer entries show at most five shared paths.
  const limited = wrapped.map(({ entry, githubRepoId }) => {
    let limitedEntry: ActiveWorkEntry = entry;
    if (entry.mine) {
      limitedEntry = {
        branch: entry.branch,
        mine: true,
        ...(entry.stale ? { stale: true } : {}),
      };
    } else if ((entry.shared?.length ?? 0) > 5) {
      limitedEntry = {
        ...entry,
        shared: (entry.shared ?? []).slice(0, 5),
        shared_omitted: (entry.shared?.length ?? 0) - 5,
      };
    }
    return { entry: limitedEntry, githubRepoId };
  });
  return {
    activeWork: limited.map((row) => row.entry),
    activeWorkRepoIds: limited.map((row) => row.githubRepoId),
    contextOnlyCount,
  };
}
