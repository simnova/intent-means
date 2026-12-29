import { IntentMeansError } from './errors.js';
import { containsParentSegment, globMatch, pathCoveredByPrefixes } from './paths.js';

type DomainModelStatus = 'active' | 'archived';

export type BoundedContext = {
  context_key: string;
  name: string;
  purpose: string;
  watch_paths: string[];
  owned_concepts: string[];
  upstream_contexts: string[];
  downstream_contexts: string[];
  status: DomainModelStatus;
  created_at?: string;
  updated_at?: string;
};

export type GlossaryTerm = {
  term_key: string;
  canonical_term: string;
  definition: string;
  bounded_context_key: string | null;
  forbidden_aliases: string[];
  examples: string[];
  status: DomainModelStatus;
  created_at?: string;
  updated_at?: string;
};

type CrossedBoundedContext = {
  context_key: string;
  name: string;
  matched_paths: string[];
};

const SLUG = /^[a-z][a-z0-9-]{0,62}$/;
const INVALID_GLOB = /(?:^\/|\/\/|\\|\0|\n|\r|:)/;

export function parseSlug(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SLUG.test(value)) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      `${field} must be a lowercase slug (letters, digits, hyphens)`,
    );
  }
  return value;
}

function parseWatchGlob(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a non-empty glob`);
  }
  if (value.startsWith('./') || containsParentSegment(value) || INVALID_GLOB.test(value)) {
    throw new IntentMeansError('VALIDATION_ERROR', `Invalid watch path glob: ${value}`);
  }
  return value;
}

function parseStringList(value: unknown, field: string, max: number): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a string array`);
  }
  const items = value.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (items.length > max) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} accepts at most ${max} entries`);
  }
  return items;
}

function parseSlugList(value: unknown, field: string, max: number): string[] {
  const items = parseStringList(value, field, max);
  return items.map((entry, index) => parseSlug(entry, `${field}[${index}]`));
}

function parseStatus(value: unknown): DomainModelStatus {
  if (value === undefined || value === null) {
    return 'active';
  }
  if (value === 'active' || value === 'archived') {
    return value;
  }
  throw new IntentMeansError('VALIDATION_ERROR', 'status must be active or archived');
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} is required`);
  }
  return value.trim();
}

export function parseBoundedContextInput(input: unknown): BoundedContext {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'bounded context must be an object');
  }
  const body = input as Record<string, unknown>;
  const watchPaths = parseStringList(body.watch_paths, 'watch_paths', 50).map((entry, index) =>
    parseWatchGlob(entry, `watch_paths[${index}]`),
  );
  return {
    context_key: parseSlug(body.context_key, 'context_key'),
    name: requireText(body.name, 'name'),
    purpose: requireText(body.purpose, 'purpose'),
    watch_paths: watchPaths,
    owned_concepts: parseStringList(body.owned_concepts, 'owned_concepts', 40),
    upstream_contexts: parseSlugList(body.upstream_contexts, 'upstream_contexts', 20),
    downstream_contexts: parseSlugList(body.downstream_contexts, 'downstream_contexts', 20),
    status: parseStatus(body.status),
  };
}

export function parseGlossaryTermInput(input: unknown): GlossaryTerm {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'glossary term must be an object');
  }
  const body = input as Record<string, unknown>;
  let boundedContextKey: string | null = null;
  if (body.bounded_context_key !== undefined && body.bounded_context_key !== null) {
    boundedContextKey = parseSlug(body.bounded_context_key, 'bounded_context_key');
  }
  return {
    term_key: parseSlug(body.term_key, 'term_key'),
    canonical_term: requireText(body.canonical_term, 'canonical_term'),
    definition: requireText(body.definition, 'definition'),
    bounded_context_key: boundedContextKey,
    forbidden_aliases: parseStringList(body.forbidden_aliases, 'forbidden_aliases', 25),
    examples: parseStringList(body.examples, 'examples', 15),
    status: parseStatus(body.status),
  };
}

function pathMatchesWatchGlob(path: string, glob: string): boolean {
  if (globMatch(path, glob) || globMatch(`${path}/`, glob)) {
    return true;
  }
  if (!glob.includes('*')) {
    return pathCoveredByPrefixes(path, [glob]);
  }
  if (glob.endsWith('/**')) {
    const prefix = glob.slice(0, -3);
    return pathCoveredByPrefixes(path, [prefix]);
  }
  return false;
}

function contextMatchesPaths(context: BoundedContext, paths: string[] | undefined): boolean {
  if (!paths || paths.length === 0) {
    return true;
  }
  if (context.watch_paths.length === 0) {
    return false;
  }
  return paths.some((path) => context.watch_paths.some((glob) => pathMatchesWatchGlob(path, glob)));
}

export function rankBoundedContexts(
  contexts: BoundedContext[],
  paths: string[] | undefined,
): BoundedContext[] {
  return [...contexts]
    .filter((context) => context.status === 'active')
    .sort((left, right) => {
      const leftMatched = contextMatchesPaths(left, paths);
      const rightMatched = contextMatchesPaths(right, paths);
      if (paths && paths.length > 0 && leftMatched !== rightMatched) {
        return leftMatched ? -1 : 1;
      }
      return left.context_key.localeCompare(right.context_key);
    });
}

export function rankGlossaryTerms(
  terms: GlossaryTerm[],
  selectedContextKeys: Set<string>,
  pathsProvided: boolean,
): GlossaryTerm[] {
  return [...terms]
    .filter((term) => term.status === 'active')
    .filter((term) => {
      if (!pathsProvided) {
        return true;
      }
      if (term.bounded_context_key === null) {
        return true;
      }
      return selectedContextKeys.has(term.bounded_context_key);
    })
    .sort((left, right) => {
      const leftShared = left.bounded_context_key === null;
      const rightShared = right.bounded_context_key === null;
      if (leftShared !== rightShared) {
        return leftShared ? -1 : 1;
      }
      return left.term_key.localeCompare(right.term_key);
    });
}

export function crossedBoundedContexts(
  paths: string[],
  contexts: BoundedContext[],
): CrossedBoundedContext[] {
  return contexts
    .filter((context) => context.status === 'active')
    .map((context) => ({
      context_key: context.context_key,
      name: context.name,
      matched_paths: paths.filter((path) =>
        context.watch_paths.some((glob) => pathMatchesWatchGlob(path, glob)),
      ),
    }))
    .filter((entry) => entry.matched_paths.length > 0)
    .sort((left, right) => left.context_key.localeCompare(right.context_key));
}

export function publicBoundedContext(context: BoundedContext): Record<string, unknown> {
  return {
    context_key: context.context_key,
    name: context.name,
    purpose: context.purpose,
    watch_paths: context.watch_paths,
    owned_concepts: context.owned_concepts,
    upstream_contexts: context.upstream_contexts,
    downstream_contexts: context.downstream_contexts,
    status: context.status,
  };
}

export function publicGlossaryTerm(term: GlossaryTerm): Record<string, unknown> {
  return {
    term_key: term.term_key,
    canonical_term: term.canonical_term,
    definition: term.definition,
    bounded_context_key: term.bounded_context_key,
    forbidden_aliases: term.forbidden_aliases,
    examples: term.examples,
    status: term.status,
  };
}
