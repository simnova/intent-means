import { IntentMeansError } from './errors.js';
import { sha256Hex } from './hash.js';
import { containsParentSegment, type RepoPath, stripTrailingSlash } from './paths.js';

type GitObjectRef = {
  oid: string;
  typename: string;
};

export type PathTreeLookup = {
  getCommitTreeOid(githubRepoId: number, headSha: string): Promise<string>;
  getObject(githubRepoId: number, expression: string): Promise<GitObjectRef | null>;
};

type PathTreeShaResult = {
  sha: string;
  allMissing: boolean;
  prefixes: string[];
};

const MALFORMED_EXPRESSION = /(?:\/\/|\\|[\0\n\r:])/;
const HEAD_SHA = /^([0-9a-f]{7,40}|[0-9a-f]{64})$/i;

function assertHeadSha(headSha: string): void {
  if (!HEAD_SHA.test(headSha)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Malformed head_sha for path_tree_sha');
  }
}

function selectRepoPrefixes(prefixes: RepoPath[], githubRepoId: number): string[] {
  return prefixes
    .filter((entry) => entry.github_repo_id === githubRepoId)
    .map((entry) => entry.prefix)
    .sort((left, right) => left.localeCompare(right));
}

function graphqlExpression(headSha: string, prefix: string): string {
  assertHeadSha(headSha);
  const normalized = stripTrailingSlash(prefix);
  if (normalized === '') {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'Root prefix does not use a GraphQL path expression',
    );
  }
  if (
    MALFORMED_EXPRESSION.test(normalized) ||
    containsParentSegment(normalized) ||
    normalized.startsWith('/')
  ) {
    throw new IntentMeansError('VALIDATION_ERROR', `Malformed GraphQL expression path: ${prefix}`);
  }
  return `${headSha}:${normalized}`;
}

export async function pathTreeSha(
  githubRepoId: number,
  headSha: string,
  prefixes: RepoPath[],
  lookup: PathTreeLookup,
): Promise<PathTreeShaResult> {
  const selected = selectRepoPrefixes(prefixes, githubRepoId);
  const lines: string[] = [];
  let missingCount = 0;

  for (const prefix of selected) {
    try {
      if (prefix === '') {
        assertHeadSha(headSha);
        const oid = await lookup.getCommitTreeOid(githubRepoId, headSha);
        if (!oid) {
          missingCount += 1;
          lines.push(`${prefix}\0MISSING\n`);
        } else {
          lines.push(`${prefix}\0Tree:${oid.toLowerCase()}\n`);
        }
        continue;
      }

      const expression = graphqlExpression(headSha, prefix);
      const object = await lookup.getObject(githubRepoId, expression);
      if (object === null) {
        missingCount += 1;
        lines.push(`${prefix}\0MISSING\n`);
      } else {
        lines.push(`${prefix}\0${object.typename}:${object.oid.toLowerCase()}\n`);
      }
    } catch (error) {
      if (error instanceof IntentMeansError) {
        throw error;
      }
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `path_tree_sha failed closed for prefix ${prefix}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  return {
    sha: sha256Hex(lines.join('')),
    allMissing: selected.length > 0 && missingCount === selected.length,
    prefixes: selected,
  };
}
