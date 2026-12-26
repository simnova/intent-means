import type { BoundedContext } from './domain-model.js';
import { filterRepoPrefixes, globMatch, pathCoveredByPrefixes } from './paths.js';
import type { HardConstraint } from './types.js';

function watchGlobCovers(glob: string, path: string): boolean {
  if (globMatch(path, glob) || globMatch(`${path}/`, glob)) {
    return true;
  }
  if (!glob.includes('*')) {
    return pathCoveredByPrefixes(path, [glob]);
  }
  if (glob.endsWith('/**')) {
    return pathCoveredByPrefixes(path, [glob.slice(0, -3)]);
  }
  return false;
}

/** Whether a bounded-context watch glob covers a plain path/prefix. */
export function contextCoversPath(context: BoundedContext, path: string): boolean {
  return context.watch_paths.some((glob) => watchGlobCovers(glob, path));
}

function commonSegments(a: string, b: string): number {
  const left = a.split('/').filter((part) => part.length > 0);
  const right = b.split('/').filter((part) => part.length > 0);
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

export type RelatedConstraint = {
  constraint: HardConstraint;
  via: string[];
  depth: number;
  linked: number;
};

/**
 * Active constraints that did not match by path, but have a repo-filtered
 * watch path inside a bounded context the request matched. Purely
 * informational: callers must not feed these into constraints, totals,
 * coverage, decision matching or gates.
 */
export function computeRelatedConstraints(args: {
  constraints: HardConstraint[];
  matchedConstraintIds: ReadonlySet<string>;
  matchedContexts: BoundedContext[];
  paths: string[];
  githubRepoId?: number;
}): RelatedConstraint[] {
  if (args.paths.length === 0 || args.matchedContexts.length === 0) {
    return [];
  }
  const related: RelatedConstraint[] = [];
  for (const constraint of args.constraints) {
    if (constraint.status !== 'active' || args.matchedConstraintIds.has(constraint.id)) {
      continue;
    }
    const prefixes =
      args.githubRepoId === undefined
        ? constraint.watch_paths.map((entry) => entry.prefix)
        : filterRepoPrefixes(constraint.watch_paths, args.githubRepoId);
    const linkedPrefixes = prefixes.filter((prefix) =>
      args.matchedContexts.some((context) => contextCoversPath(context, prefix)),
    );
    if (linkedPrefixes.length === 0) {
      continue;
    }
    const via = args.matchedContexts
      .filter((context) => linkedPrefixes.some((prefix) => contextCoversPath(context, prefix)))
      .map((context) => context.context_key)
      .sort((a, b) => a.localeCompare(b));
    let depth = 0;
    for (const prefix of linkedPrefixes) {
      for (const path of args.paths) {
        depth = Math.max(depth, commonSegments(path, prefix));
      }
    }
    related.push({ constraint, via, depth, linked: linkedPrefixes.length });
  }
  related.sort((left, right) => {
    if (left.depth !== right.depth) {
      return right.depth - left.depth;
    }
    if (left.linked !== right.linked) {
      return right.linked - left.linked;
    }
    return left.constraint.id.localeCompare(right.constraint.id);
  });
  return related;
}

export type RelatedContext = {
  context_key: string;
  direction: 'upstream' | 'downstream';
};

/**
 * Declared neighbours of the matched contexts (upstream/downstream links in
 * both directions), excluding contexts already matched or requested.
 */
export function computeRelatedContexts(args: {
  contexts: BoundedContext[];
  matchedContextKeys: ReadonlySet<string>;
  requestedContextKeys: ReadonlySet<string>;
}): RelatedContext[] {
  const active = args.contexts.filter((context) => context.status === 'active');
  const byKey = new Map(active.map((context) => [context.context_key, context]));
  const found = new Map<string, RelatedContext>();
  const add = (key: string, direction: 'upstream' | 'downstream'): void => {
    if (!byKey.has(key) || args.matchedContextKeys.has(key) || args.requestedContextKeys.has(key)) {
      return;
    }
    const mapKey = `${direction}:${key}`;
    if (!found.has(mapKey)) {
      found.set(mapKey, { context_key: key, direction });
    }
  };
  for (const key of args.matchedContextKeys) {
    const matched = byKey.get(key);
    if (!matched) {
      continue;
    }
    for (const upstream of matched.upstream_contexts) {
      add(upstream, 'upstream');
    }
    for (const downstream of matched.downstream_contexts) {
      add(downstream, 'downstream');
    }
    for (const other of active) {
      if (other.downstream_contexts.includes(key)) {
        add(other.context_key, 'upstream');
      }
      if (other.upstream_contexts.includes(key)) {
        add(other.context_key, 'downstream');
      }
    }
  }
  return [...found.values()].sort((left, right) => {
    if (left.context_key !== right.context_key) {
      return left.context_key.localeCompare(right.context_key);
    }
    return left.direction.localeCompare(right.direction);
  });
}
