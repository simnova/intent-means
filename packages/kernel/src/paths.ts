import { IntentMeansError } from './errors.js';
import { trimEndChars } from './trim-chars.js';

export type RepoPath = {
  github_repo_id: number;
  prefix: string;
};

const INVALID_PATH = /(?:^\/|\/\/|\\|\0|\n|\r|:)/;

/** True only when `..` is a whole path segment, not part of a name like `[...slug]` or `v1..v2.md`. */
export function containsParentSegment(path: string): boolean {
  return path.split('/').includes('..');
}

export function normalizePrefix(prefix: string): string {
  if (prefix === '') {
    return '';
  }
  if (prefix.startsWith('./') || containsParentSegment(prefix) || INVALID_PATH.test(prefix)) {
    throw new IntentMeansError('VALIDATION_ERROR', `Invalid path prefix: ${prefix}`);
  }
  if (prefix.includes('*')) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      `Globs are not allowed in path prefixes: ${prefix}`,
    );
  }
  return prefix;
}

export function stripTrailingSlash(prefix: string): string {
  if (prefix === '') {
    return '';
  }
  return prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
}

function pathMatchesPrefix(path: string, prefix: string): boolean {
  const normalizedPath = trimEndChars(path, '/');
  if (prefix === '') {
    return true;
  }
  const base = stripTrailingSlash(prefix);
  // A prefix without a trailing slash matches both the exact path and its
  // subtree, so directory-like prefixes are never silently disabled.
  return normalizedPath === base || normalizedPath.startsWith(`${base}/`);
}

export function prefixesOverlap(a: string, b: string): boolean {
  return (
    pathMatchesPrefix(stripTrailingSlash(a) || a, b) ||
    pathMatchesPrefix(stripTrailingSlash(b) || b, a)
  );
}

export function anyPathMatches(paths: string[], prefixes: string[]): boolean {
  if (prefixes.length === 0) {
    return false;
  }
  return paths.some((path) => prefixes.some((prefix) => pathMatchesPrefix(path, prefix)));
}

export function pathCoveredByPrefixes(path: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => pathMatchesPrefix(path, prefix));
}

export function filterRepoPrefixes(
  watchPaths: RepoPath[] | undefined,
  githubRepoId: number,
): string[] {
  return (watchPaths ?? [])
    .filter((entry) => entry.github_repo_id === githubRepoId)
    .map((entry) => entry.prefix);
}

export function sortRepoPaths(watchPaths: RepoPath[]): RepoPath[] {
  return [...watchPaths].sort((left, right) => {
    if (left.github_repo_id !== right.github_repo_id) {
      return left.github_repo_id - right.github_repo_id;
    }
    return left.prefix.localeCompare(right.prefix);
  });
}

function globToRegExp(glob: string): RegExp {
  let pattern = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      const atSegmentStart = i === 0 || glob[i - 1] === '/';
      if (atSegmentStart && glob[i + 2] === '/') {
        // "**/" is a whole segment: match zero or more whole directory
        // segments, so what follows must start at a segment boundary.
        pattern += '(?:[^/]+/)*';
        i += 2;
        continue;
      }
      pattern += '.*';
      i += 1;
      continue;
    }
    if (char === '*') {
      pattern += '[^/]*';
      continue;
    }
    if (char && ['.', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'].includes(char)) {
      pattern += `\\${char}`;
      continue;
    }
    pattern += char ?? '';
  }
  return new RegExp(`^${pattern}$`);
}

export function globMatch(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

export function pathGroupFor(path: string, pathGroups: string[]): string {
  for (const group of pathGroups) {
    if (globMatch(path, group) || globMatch(`${path}/`, group)) {
      return group;
    }
  }
  return '_ungrouped';
}
