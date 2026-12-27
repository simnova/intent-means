import { existsSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { normalizeOperatingMeans, type OperatingMeansEntry } from './capsule-session.js';

/**
 * Read-only view over a byte copy of the full hierarchical IntentMeans model
 * (a PGLite directory using the `packages/db` schema). The LAN server opens
 * at most one copy, in its own process, lazily on the first model request;
 * the source database is never opened here (the import CLI copies first).
 *
 * Nothing in this module writes to the model database, and no query selects
 * from `tokens` or exposes principal secrets (`github_user_id`, hashes).
 */

export type LanModelApprovalStatus = 'approved' | 'proposal';

export interface LanModelProvenance {
  sourceProjectId: string;
  version: number | null;
  actorId: string | null;
  actorRole: string | null;
  approvalStatus: LanModelApprovalStatus | null;
  /** Approval recorded in model-map.json at import time, when present. */
  importedApprovalStatus?: LanModelApprovalStatus | null;
}

export interface LanModelMapEntry {
  modelProjectId: string;
  repoFullName: string | null;
  provenance?: LanModelProvenance;
}

export interface LanModelMap {
  version: 1;
  projects: Record<string, LanModelMapEntry>;
  importedAt?: string;
}

export const DEFAULT_LAN_MODEL_MAP: LanModelMap = {
  version: 1,
  projects: {
    openclinxr: { modelProjectId: 'prj_openclinxr', repoFullName: null },
    opencloudxr: { modelProjectId: 'prj_openclinxr', repoFullName: 'simnova/open-cloudxr' },
    'intent-means': { modelProjectId: 'prj_intentmeans', repoFullName: null },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function asNumberId(value: unknown): string | number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return value.trim();
  }
  return null;
}

/** Convert driver values (Date, bigint, JSON strings) to JSON-safe data. */
function sanitizeModelValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeModelValue(entry));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = sanitizeModelValue(entry);
    }
    return out;
  }
  return value;
}

function parseJsonColumn(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return sanitizeModelValue(value);
}

function stringArray(value: unknown): string[] {
  const parsed = parseJsonColumn(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * Parse a persisted model map. Accepts the canonical
 * `{ version: 1, projects: { <lanId>: { modelProjectId, repoFullName } } }`
 * shape as well as a bare `<lanId>: string | entry` record.
 */
export function parseLanModelMap(raw: unknown): LanModelMap {
  const source: Record<string, unknown> = isRecord(raw)
    ? isRecord(raw.projects)
      ? (raw.projects as Record<string, unknown>)
      : (raw as Record<string, unknown>)
    : {};
  const projects: Record<string, LanModelMapEntry> = {};
  for (const [lanProjectId, value] of Object.entries(source)) {
    if (lanProjectId === 'version' || lanProjectId === 'importedAt') {
      continue;
    }
    if (typeof value === 'string' && value.trim() !== '') {
      projects[lanProjectId] = { modelProjectId: value.trim(), repoFullName: null };
      continue;
    }
    if (!isRecord(value)) {
      continue;
    }
    const modelProjectId = asString(
      value.modelProjectId ?? value.projectId ?? value.modelId ?? value.id,
    );
    if (modelProjectId === null) {
      continue;
    }
    const repoFullName =
      asString(value.repoFullName ?? value.repo ?? value.repoFilter ?? value.githubRepo) ?? null;
    let provenance: LanModelProvenance | undefined;
    if (isRecord(value.provenance)) {
      const p = value.provenance;
      const status = asString(p.approvalStatus);
      provenance = {
        sourceProjectId: asString(p.sourceProjectId) ?? modelProjectId,
        version: typeof p.version === 'number' && Number.isFinite(p.version) ? p.version : null,
        actorId: asString(p.actorId) ?? asString(p.actor_id),
        actorRole: asString(p.actorRole) ?? asString(p.actor_role),
        approvalStatus: status === 'approved' || status === 'proposal' ? status : null,
      };
    }
    projects[lanProjectId] = {
      modelProjectId,
      repoFullName,
      ...(provenance !== undefined ? { provenance } : {}),
    };
  }
  const importedAt =
    isRecord(raw) && typeof raw.importedAt === 'string' ? raw.importedAt : undefined;
  return { version: 1, projects, ...(importedAt !== undefined ? { importedAt } : {}) };
}

/**
 * Parse `--map openclinxr=prj_openclinxr,opencloudxr=prj_openclinxr@simnova/open-cloudxr`
 * (`@repo` and `:repo` suffixes both accepted).
 */
export function parseLanModelMapFlag(value: string): Record<string, LanModelMapEntry> {
  const projects: Record<string, LanModelMapEntry> = {};
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      throw new Error(
        `Invalid --map entry "${trimmed}": expected <lan-project>=<model-project>[@<repo>]`,
      );
    }
    const lanProjectId = trimmed.slice(0, eq).trim();
    const rest = trimmed.slice(eq + 1).trim();
    let modelProjectId = rest;
    let repoFullName: string | null = null;
    const at = rest.indexOf('@');
    if (at > 0) {
      modelProjectId = rest.slice(0, at).trim();
      repoFullName = rest.slice(at + 1).trim() || null;
    } else {
      const colon = rest.indexOf(':');
      if (colon > 0) {
        modelProjectId = rest.slice(0, colon).trim();
        repoFullName = rest.slice(colon + 1).trim() || null;
      }
    }
    if (lanProjectId === '' || modelProjectId === '') {
      throw new Error(
        `Invalid --map entry "${trimmed}": expected <lan-project>=<model-project>[@<repo>]`,
      );
    }
    projects[lanProjectId] = { modelProjectId, repoFullName };
  }
  return projects;
}

const GITHUB_PR_PATTERN = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;
const GITHUB_PR_EXACT = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+\/?$/;

export function normalizeGithubPullRequestUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().replace(/\/+$/g, '');
  return GITHUB_PR_EXACT.test(trimmed) ? trimmed : null;
}

export function extractGithubPullRequestUrls(...texts: Array<string | null | undefined>): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    if (typeof text !== 'string' || text === '') {
      continue;
    }
    for (const match of text.matchAll(GITHUB_PR_PATTERN)) {
      const url = match[0];
      if (!seen.has(url)) {
        seen.add(url);
        found.push(url);
      }
    }
  }
  return found;
}

export interface LanTaskLinks {
  projectId: string;
  taskId: string;
  outcomeIds: string[];
  decisionIds: string[];
  meansKeys: string[];
  evidenceIds: string[];
  pullRequests: string[];
  codePaths: string[];
  intentLabel: string | null;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

export type LanTaskLinksInput = Partial<
  Pick<
    LanTaskLinks,
    'outcomeIds' | 'decisionIds' | 'meansKeys' | 'evidenceIds' | 'pullRequests' | 'codePaths'
  >
> & { intentLabel?: string | null };

export function emptyLanTaskLinks(projectId: string, taskId: string): LanTaskLinks {
  return {
    projectId,
    taskId,
    outcomeIds: [],
    decisionIds: [],
    meansKeys: [],
    evidenceIds: [],
    pullRequests: [],
    codePaths: [],
    intentLabel: null,
    version: 0,
    updatedAt: '',
    updatedBy: '',
  };
}

export interface LanModelWatchPath {
  prefix: string;
  repoFullName: string | null;
  githubRepoId: string | number | null;
}

export interface LanModelOutcome {
  id: string;
  status: string | null;
  domain: string | null;
  surface: string | null;
  observable: string | null;
  proof: string | null;
  rationale: string | null;
  parentOutcomeId: string | null;
  definitionSha256: string | null;
  watchPaths: LanModelWatchPath[];
  watch_paths: LanModelWatchPath[];
  codePaths: string[];
}

export interface LanModelConstraint {
  id: string;
  status: string | null;
  surface: string | null;
  invariant: string | null;
  rationale: string | null;
  blocksMerge: boolean | null;
  definitionSha256: string | null;
  watchPaths: LanModelWatchPath[];
  watch_paths: LanModelWatchPath[];
  codePaths: string[];
}

export interface LanModelDecision {
  id: string;
  outcomeId: string;
  surface: string | null;
  status: string | null;
  question: string | null;
  constraintIds: string[];
  contenders: unknown[];
  provisionalContenderId: string | null;
  verdict: unknown;
  budget: unknown;
  triggers: unknown[];
  supersedesId: string | null;
  externalRef: string | null;
  version: number | null;
}

export interface LanModelEvidence {
  id: string;
  targetType: string;
  targetId: string;
  tier: string | null;
  kind: string | null;
  uri: string | null;
  result: string | null;
  actorId: string | null;
  at: string | null;
  githubRepoId: string | number | null;
  headSha: string | null;
}

export interface LanModelRepo {
  id: string | null;
  repoFullName: string;
  defaultBranch: string | null;
  enforcementStatus: string | null;
  githubRepoId: string | number | null;
}

export interface LanModelBoundedContext {
  contextKey: string;
  name: string | null;
  purpose: string | null;
  status: string | null;
  watchPaths: string[];
}

export interface LanModelIntent {
  version: number;
  purpose: string;
  endState: string;
  end_state: string;
  forbidden: string[];
  unlocked: string[];
  outcomes: LanModelOutcome[];
  constraints: LanModelConstraint[];
  actorId: string | null;
  actorRole: string | null;
  approvalStatus: LanModelApprovalStatus;
  approved: boolean;
  provenance: LanModelProvenance;
}

export interface LanModelProjectSummary {
  projectId: string;
  modelProjectId: string;
  repoFullName: string | null;
  modelProject: { id: string; name: string | null; intentVersion: number | null };
  intent: LanModelIntent | null;
  approvalStatus: LanModelApprovalStatus | 'none';
  approved: boolean;
  repos: LanModelRepo[];
  boundedContexts: LanModelBoundedContext[];
  counts: {
    outcomes: number;
    constraints: number;
    decisions: number;
    evidence: number;
    boundedContexts: number;
  };
}

export interface LanModelPrEvaluation {
  githubRepoId: string | number | null;
  repoFullName: string | null;
  prNumber: number | null;
  url: string | null;
  prState: string | null;
  outcomeId: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  scopeStatus: string | null;
  proofStatus: string | null;
}

export interface LanModelOutcomeDetail {
  outcome: LanModelOutcome;
  decisions: LanModelDecision[];
  evidence: LanModelEvidence[];
  constraints: LanModelConstraint[];
  prEvaluations: LanModelPrEvaluation[];
  codePaths: string[];
  watchPaths: LanModelWatchPath[];
}

export interface LanModelMeansResult {
  decisions: LanModelDecision[];
  operatingMeans: OperatingMeansEntry[];
}

export interface LanModelEvidenceResult {
  evidence: LanModelEvidence[];
}

/**
 * The surface the LAN server needs from a model store. The production
 * implementation is {@link PgliteLanModelStore}; tests may inject another
 * implementation via `LanTeamServerOptions.modelStore`.
 */
export interface LanModelStoreLike {
  hasMapping(projectId: string): boolean;
  getProjectSummary(projectId: string): Promise<LanModelProjectSummary | null>;
  getOutcome(projectId: string, outcomeId: string): Promise<LanModelOutcomeDetail | null>;
  getMeans(projectId: string): Promise<LanModelMeansResult | null>;
  getEvidence(
    projectId: string,
    filter?: { targetType?: string; targetId?: string },
  ): Promise<LanModelEvidenceResult | null>;
  /** Returns human-readable validation errors (empty when valid). */
  validateLinks(projectId: string, links: LanTaskLinksInput): Promise<string[]>;
  close(): Promise<void>;
}

export class LanModelUnavailableError extends Error {
  readonly code = 'MODEL_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'LanModelUnavailableError';
  }
}

type Row = Record<string, unknown>;

function normalizeWatchPaths(
  raw: unknown,
  reposById: Map<string, LanModelRepo>,
  repoFilter: string | null,
): LanModelWatchPath[] {
  const parsed = parseJsonColumn(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const out: LanModelWatchPath[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string') {
      out.push({ prefix: entry, repoFullName: null, githubRepoId: null });
      continue;
    }
    if (!isRecord(entry)) {
      continue;
    }
    const prefix = asString(entry.prefix ?? entry.path ?? entry.watch_path) ?? '';
    const githubRepoId = asNumberId(entry.github_repo_id ?? entry.githubRepoId ?? entry.repo_id);
    const repo = githubRepoId !== null ? reposById.get(String(githubRepoId)) : undefined;
    out.push({
      prefix,
      repoFullName: repo?.repoFullName ?? asString(entry.repo_full_name ?? entry.repoFullName),
      githubRepoId,
    });
  }
  if (repoFilter !== null && repoFilter !== '') {
    const wanted = repoFilter.toLowerCase();
    return out.filter(
      (entry) => entry.repoFullName === null || entry.repoFullName.toLowerCase() === wanted,
    );
  }
  return out;
}

function publicOutcome(
  raw: Record<string, unknown>,
  reposById: Map<string, LanModelRepo>,
  repoFilter: string | null,
): LanModelOutcome {
  const watchPaths = normalizeWatchPaths(raw.watch_paths, reposById, repoFilter);
  return {
    id: asString(raw.id) ?? '',
    status: asString(raw.status),
    domain: asString(raw.domain),
    surface: asString(raw.surface),
    observable: asString(raw.observable),
    proof: asString(raw.proof),
    rationale: asString(raw.rationale),
    parentOutcomeId: asString(raw.parent_outcome_id ?? raw.parentOutcomeId),
    definitionSha256: asString(raw.definition_sha256 ?? raw.definitionSha256),
    watchPaths,
    watch_paths: watchPaths,
    codePaths: watchPaths.map((entry) => entry.prefix).filter((prefix) => prefix !== ''),
  };
}

function publicConstraint(
  raw: Record<string, unknown>,
  reposById: Map<string, LanModelRepo>,
  repoFilter: string | null,
): LanModelConstraint {
  const watchPaths = normalizeWatchPaths(raw.watch_paths, reposById, repoFilter);
  return {
    id: asString(raw.id) ?? '',
    status: asString(raw.status),
    surface: asString(raw.surface),
    invariant: asString(raw.invariant),
    rationale: asString(raw.rationale),
    blocksMerge: typeof raw.blocks_merge === 'boolean' ? raw.blocks_merge : null,
    definitionSha256: asString(raw.definition_sha256 ?? raw.definitionSha256),
    watchPaths,
    watch_paths: watchPaths,
    codePaths: watchPaths.map((entry) => entry.prefix).filter((prefix) => prefix !== ''),
  };
}

function publicDecision(row: Row): LanModelDecision {
  const contenders = parseJsonColumn(row.contenders);
  const triggers = parseJsonColumn(row.triggers);
  return {
    id: asString(row.id) ?? '',
    outcomeId: asString(row.outcome_id) ?? '',
    surface: asString(row.surface),
    status: asString(row.status),
    question: asString(row.question),
    constraintIds: stringArray(row.constraint_ids),
    contenders: Array.isArray(contenders) ? (contenders as unknown[]) : [],
    provisionalContenderId: asString(row.provisional_contender_id),
    verdict:
      row.verdict === null || row.verdict === undefined ? null : parseJsonColumn(row.verdict),
    budget: row.budget === null || row.budget === undefined ? null : parseJsonColumn(row.budget),
    triggers: Array.isArray(triggers) ? (triggers as unknown[]) : [],
    supersedesId: asString(row.supersedes_id),
    externalRef: asString(row.external_ref),
    version: typeof row.version === 'number' ? row.version : null,
  };
}

function publicEvidence(row: Row): LanModelEvidence {
  return {
    id: asString(row.id) ?? '',
    targetType: asString(row.target_type) ?? '',
    targetId: asString(row.target_id) ?? '',
    tier: asString(row.tier),
    kind: asString(row.kind),
    uri: asString(row.uri),
    result: asString(row.result),
    actorId: asString(row.actor_id),
    at: (() => {
      const value = sanitizeModelValue(row.at);
      return typeof value === 'string' ? value : value === null ? null : String(value);
    })(),
    githubRepoId: asNumberId(row.github_repo_id),
    headSha: asString(row.head_sha),
  };
}

async function withPglite<T>(dataDir: string, fn: (db: PGlite) => Promise<T>): Promise<T> {
  if (!existsSync(dataDir)) {
    throw new LanModelUnavailableError(`Model database directory does not exist: ${dataDir}`);
  }
  const db = new PGlite(dataDir);
  try {
    await db.waitReady;
    return await fn(db);
  } finally {
    await db.close().catch(() => undefined);
  }
}

/** Count rows per public table in a PGLite model directory (opens that copy). */
export async function countLanModelTables(modelDbDir: string): Promise<Record<string, number>> {
  return withPglite(path.resolve(modelDbDir), async (db) => {
    const tables = (
      await db.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' ORDER BY table_name`,
      )
    ).rows;
    const counts: Record<string, number> = {};
    for (const table of tables) {
      const name = table.table_name;
      if (!/^[A-Za-z0-9_]+$/.test(name)) {
        continue;
      }
      const result = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM "${name}"`);
      counts[name] = result.rows[0]?.n ?? 0;
    }
    return counts;
  });
}

/**
 * Compute import provenance for each mapped model project: latest intent
 * version, its actor, and whether that actor is an owner principal in the
 * model project (the only "approved" case). Reads the given copy only.
 */
export async function computeLanModelProvenance(
  modelDbDir: string,
  map: LanModelMap,
): Promise<Record<string, LanModelProvenance>> {
  return withPglite(path.resolve(modelDbDir), async (db) => {
    const out: Record<string, LanModelProvenance> = {};
    for (const [lanProjectId, entry] of Object.entries(map.projects)) {
      const intents = (
        await db.query<Row>(
          `SELECT version, actor_id FROM intent_versions
           WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
          [entry.modelProjectId],
        )
      ).rows;
      const latest = intents[0];
      if (latest === undefined) {
        out[lanProjectId] = {
          sourceProjectId: entry.modelProjectId,
          version: null,
          actorId: null,
          actorRole: null,
          approvalStatus: null,
        };
        continue;
      }
      const actorId = asString(latest.actor_id);
      let actorRole: string | null = null;
      if (actorId !== null) {
        const principals = (
          await db.query<Row>(
            `SELECT role FROM principals WHERE project_id = $1 AND id = $2 LIMIT 1`,
            [entry.modelProjectId, actorId],
          )
        ).rows;
        actorRole = asString(principals[0]?.role);
      }
      out[lanProjectId] = {
        sourceProjectId: entry.modelProjectId,
        version: typeof latest.version === 'number' ? latest.version : null,
        actorId,
        actorRole,
        approvalStatus: actorRole === 'owner' ? 'approved' : 'proposal',
      };
    }
    return out;
  });
}

export class PgliteLanModelStore implements LanModelStoreLike {
  readonly modelDbDir: string;
  readonly map: LanModelMap;
  private db: PGlite | null = null;
  private openPromise: Promise<PGlite> | null = null;

  constructor(modelDbDir: string, map: LanModelMap) {
    this.modelDbDir = path.resolve(modelDbDir);
    this.map = map;
  }

  hasMapping(projectId: string): boolean {
    return this.map.projects[projectId] !== undefined;
  }

  private entryFor(projectId: string): LanModelMapEntry | null {
    return this.map.projects[projectId] ?? null;
  }

  private async ensureOpen(): Promise<PGlite> {
    if (this.db !== null) {
      return this.db;
    }
    this.openPromise ??= (async () => {
      if (!existsSync(this.modelDbDir)) {
        throw new LanModelUnavailableError(
          `Model database directory does not exist: ${this.modelDbDir}`,
        );
      }
      const db = new PGlite(this.modelDbDir);
      try {
        await db.waitReady;
      } catch (error) {
        await db.close().catch(() => undefined);
        throw new LanModelUnavailableError(
          `Failed to open model database: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.db = db;
      return db;
    })();
    try {
      return await this.openPromise;
    } catch (error) {
      this.openPromise = null;
      throw error;
    }
  }

  async close(): Promise<void> {
    const pending = this.openPromise;
    this.openPromise = null;
    const db = this.db;
    this.db = null;
    if (db !== null) {
      await db.close().catch(() => undefined);
    } else if (pending !== null) {
      await pending
        .then(async (opened) => {
          await opened.close().catch(() => undefined);
        })
        .catch(() => undefined);
    }
  }

  private async query(sql: string, params: unknown[] = []): Promise<Row[]> {
    const db = await this.ensureOpen();
    try {
      const result = await db.query<Row>(sql, params);
      return result.rows.map((row) => sanitizeModelValue(row) as Row);
    } catch (error) {
      if (error instanceof LanModelUnavailableError) {
        throw error;
      }
      throw new LanModelUnavailableError(
        `Model database query failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async reposFor(modelProjectId: string): Promise<LanModelRepo[]> {
    const rows = await this.query(
      `SELECT id, github_repo_id, repo_full_name, default_branch, enforcement_status
       FROM project_repos WHERE project_id = $1 ORDER BY repo_full_name`,
      [modelProjectId],
    );
    return rows.map((row) => ({
      id: asString(row.id),
      repoFullName: asString(row.repo_full_name) ?? '',
      defaultBranch: asString(row.default_branch),
      enforcementStatus: asString(row.enforcement_status),
      githubRepoId: asNumberId(row.github_repo_id),
    }));
  }

  private async decisionsFor(
    modelProjectId: string,
    outcomeId?: string,
  ): Promise<LanModelDecision[]> {
    const rows =
      outcomeId !== undefined
        ? await this.query(
            `SELECT id, outcome_id, surface, constraint_ids, status, question, budget,
                    contenders, provisional_contender_id, verdict, triggers,
                    supersedes_id, external_ref, version
             FROM decisions WHERE project_id = $1 AND outcome_id = $2 ORDER BY id`,
            [modelProjectId, outcomeId],
          )
        : await this.query(
            `SELECT id, outcome_id, surface, constraint_ids, status, question, budget,
                    contenders, provisional_contender_id, verdict, triggers,
                    supersedes_id, external_ref, version
             FROM decisions WHERE project_id = $1 ORDER BY id`,
            [modelProjectId],
          );
    return rows.map(publicDecision);
  }

  private async evidenceFor(
    modelProjectId: string,
    filter?: { targetType?: string; targetId?: string; outcomeId?: string; decisionIds?: string[] },
  ): Promise<LanModelEvidence[]> {
    const rows = await this.query(
      `SELECT id, target_type, target_id, tier, kind, uri, result, actor_id, at,
              github_repo_id, head_sha
       FROM evidence WHERE project_id = $1 ORDER BY id`,
      [modelProjectId],
    );
    const all = rows.map(publicEvidence);
    if (filter?.targetType !== undefined || filter?.targetId !== undefined) {
      return all.filter(
        (entry) =>
          (filter.targetType === undefined || entry.targetType === filter.targetType) &&
          (filter.targetId === undefined || entry.targetId === filter.targetId),
      );
    }
    if (filter?.outcomeId !== undefined) {
      const decisionIds = new Set(filter.decisionIds ?? []);
      return all.filter(
        (entry) =>
          (entry.targetType === 'outcome' && entry.targetId === filter.outcomeId) ||
          (entry.targetType === 'contender' &&
            decisionIds.has(entry.targetId.split(':')[0] ?? '')) ||
          (entry.targetType === 'decision' && decisionIds.has(entry.targetId)),
      );
    }
    return all;
  }

  private async boundedContextsFor(modelProjectId: string): Promise<LanModelBoundedContext[]> {
    const rows = await this.query(
      `SELECT context_key, name, purpose, status, watch_paths
       FROM bounded_contexts WHERE project_id = $1 ORDER BY context_key`,
      [modelProjectId],
    ).catch(() => [] as Row[]);
    return rows.map((row) => ({
      contextKey: asString(row.context_key) ?? '',
      name: asString(row.name),
      purpose: asString(row.purpose),
      status: asString(row.status),
      watchPaths: stringArray(row.watch_paths),
    }));
  }

  private async prEvaluationsFor(
    modelProjectId: string,
    reposById: Map<string, LanModelRepo>,
    outcomeId?: string,
  ): Promise<LanModelPrEvaluation[]> {
    const rows = await this.query(
      `SELECT github_repo_id, pr_number, outcome_id, pr_state, head_branch, base_branch,
              scope_status, proof_status
       FROM pr_evaluations WHERE project_id = $1 ORDER BY pr_number`,
      [modelProjectId],
    ).catch(() => [] as Row[]);
    return rows
      .map((row) => {
        const githubRepoId = asNumberId(row.github_repo_id);
        const repoFullName =
          githubRepoId !== null
            ? (reposById.get(String(githubRepoId))?.repoFullName ?? null)
            : null;
        const prNumber = typeof row.pr_number === 'number' ? row.pr_number : null;
        return {
          githubRepoId,
          repoFullName,
          prNumber,
          url:
            repoFullName !== null && prNumber !== null
              ? `https://github.com/${repoFullName}/pull/${prNumber}`
              : null,
          prState: asString(row.pr_state),
          outcomeId: asString(row.outcome_id),
          headBranch: asString(row.head_branch),
          baseBranch: asString(row.base_branch),
          scopeStatus: asString(row.scope_status),
          proofStatus: asString(row.proof_status),
        };
      })
      .filter((entry) => outcomeId === undefined || entry.outcomeId === outcomeId);
  }

  /** Raw chronological means entries (before normalization), for key checks. */
  private async operatingMeansEntries(modelProjectId: string): Promise<OperatingMeansEntry[]> {
    const rows = await this.query(
      `SELECT payload FROM events
       WHERE project_id = $1 AND kind = 'note' AND payload->>'kind' = 'means'
       ORDER BY id ASC LIMIT 1000`,
      [modelProjectId],
    ).catch(async () => {
      // Fallback for copies whose payload is not queryable as JSONB text:
      // select note payloads and filter in-process.
      const all = await this.query(
        `SELECT payload FROM events WHERE project_id = $1 AND kind = 'note' ORDER BY id ASC LIMIT 1000`,
        [modelProjectId],
      );
      return all;
    });
    const entries: OperatingMeansEntry[] = [];
    for (const row of rows) {
      const payload = parseJsonColumn(row.payload);
      if (!isRecord(payload) || payload.kind !== 'means') {
        continue;
      }
      entries.push({
        means_key: asString(payload.means_key) ?? '',
        message: typeof payload.message === 'string' ? payload.message : '',
        source_ref: typeof payload.source_ref === 'string' ? payload.source_ref : '',
        ...(Array.isArray(payload.activities)
          ? { activities: payload.activities.filter((e): e is string => typeof e === 'string') }
          : {}),
        host: asString(payload.host),
        expires_at: asString(payload.expires_at),
        status: asString(payload.status) ?? undefined,
        standing: asString(payload.standing) ?? undefined,
      });
    }
    return entries;
  }

  private async buildIntent(
    modelProjectId: string,
    entry: LanModelMapEntry,
    reposById: Map<string, LanModelRepo>,
  ): Promise<LanModelIntent | null> {
    const rows = await this.query(
      `SELECT version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id
       FROM intent_versions WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
      [modelProjectId],
    );
    const latest = rows[0];
    if (latest === undefined) {
      return null;
    }
    const actorId = asString(latest.actor_id);
    let actorRole: string | null = null;
    if (actorId !== null) {
      const principals = await this.query(
        `SELECT role FROM principals WHERE project_id = $1 AND id = $2 LIMIT 1`,
        [modelProjectId, actorId],
      );
      actorRole = asString(principals[0]?.role);
    }
    const approvalStatus: LanModelApprovalStatus = actorRole === 'owner' ? 'approved' : 'proposal';
    const version = typeof latest.version === 'number' ? latest.version : 0;
    const rawOutcomes = parseJsonColumn(latest.outcomes);
    const rawConstraints = parseJsonColumn(latest.constraints);
    let outcomes = (Array.isArray(rawOutcomes) ? rawOutcomes : [])
      .filter(isRecord)
      .map((outcome) => publicOutcome(outcome, reposById, null));
    if (entry.repoFullName !== null && entry.repoFullName !== '') {
      const wanted = entry.repoFullName.toLowerCase();
      outcomes = outcomes
        .filter((outcome) => {
          if (outcome.watchPaths.length === 0) {
            return true;
          }
          return outcome.watchPaths.some((watch) => watch.repoFullName?.toLowerCase() === wanted);
        })
        .map((outcome) => {
          const watchPaths = outcome.watchPaths.filter(
            (watch) => watch.repoFullName === null || watch.repoFullName.toLowerCase() === wanted,
          );
          return {
            ...outcome,
            watchPaths,
            watch_paths: watchPaths,
            codePaths: watchPaths.map((watch) => watch.prefix).filter((p) => p !== ''),
          };
        });
    }
    const constraints = (Array.isArray(rawConstraints) ? rawConstraints : [])
      .filter(isRecord)
      .map((constraint) => publicConstraint(constraint, reposById, entry.repoFullName));
    const imported = entry.provenance;
    return {
      version,
      purpose: asString(latest.purpose) ?? '',
      endState: asString(latest.end_state) ?? '',
      end_state: asString(latest.end_state) ?? '',
      forbidden: stringArray(latest.forbidden),
      unlocked: stringArray(latest.unlocked),
      outcomes,
      constraints,
      actorId,
      actorRole,
      approvalStatus,
      approved: approvalStatus === 'approved',
      provenance: {
        sourceProjectId: modelProjectId,
        version,
        actorId,
        actorRole,
        approvalStatus,
        ...(imported?.approvalStatus ? { importedApprovalStatus: imported.approvalStatus } : {}),
      },
    };
  }

  async getProjectSummary(projectId: string): Promise<LanModelProjectSummary | null> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      return null;
    }
    const modelProjectId = entry.modelProjectId;
    const projects = await this.query(
      `SELECT id, name, intent_version FROM projects WHERE id = $1 LIMIT 1`,
      [modelProjectId],
    );
    const projectRow = projects[0];
    const repos = await this.reposFor(modelProjectId);
    const reposById = new Map<string, LanModelRepo>();
    for (const repo of repos) {
      if (repo.githubRepoId !== null) {
        reposById.set(String(repo.githubRepoId), repo);
      }
    }
    const intent = await this.buildIntent(modelProjectId, entry, reposById);
    const decisions = await this.decisionsFor(modelProjectId);
    const evidence = await this.evidenceFor(modelProjectId);
    const boundedContexts = await this.boundedContextsFor(modelProjectId);
    return {
      projectId,
      modelProjectId,
      repoFullName: entry.repoFullName,
      modelProject: {
        id: asString(projectRow?.id) ?? modelProjectId,
        name: asString(projectRow?.name),
        intentVersion:
          typeof projectRow?.intent_version === 'number' ? projectRow.intent_version : null,
      },
      intent,
      approvalStatus: intent === null ? 'none' : intent.approvalStatus,
      approved: intent?.approved === true,
      repos,
      boundedContexts,
      counts: {
        outcomes: intent?.outcomes.length ?? 0,
        constraints: intent?.constraints.length ?? 0,
        decisions: decisions.length,
        evidence: evidence.length,
        boundedContexts: boundedContexts.length,
      },
    };
  }

  async getOutcome(projectId: string, outcomeId: string): Promise<LanModelOutcomeDetail | null> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      return null;
    }
    const summary = await this.getProjectSummary(projectId);
    const outcome = summary?.intent?.outcomes.find((entryOutcome) => entryOutcome.id === outcomeId);
    if (summary === null || outcome === undefined) {
      return null;
    }
    const modelProjectId = entry.modelProjectId;
    const reposById = new Map<string, LanModelRepo>();
    for (const repo of summary.repos) {
      if (repo.githubRepoId !== null) {
        reposById.set(String(repo.githubRepoId), repo);
      }
    }
    const decisions = await this.decisionsFor(modelProjectId, outcomeId);
    const evidence = await this.evidenceFor(modelProjectId, {
      outcomeId,
      decisionIds: decisions.map((decision) => decision.id),
    });
    const constraintIds = new Set(decisions.flatMap((decision) => decision.constraintIds));
    const constraints = (summary.intent?.constraints ?? []).filter((constraint) =>
      constraintIds.has(constraint.id),
    );
    const prEvaluations = await this.prEvaluationsFor(modelProjectId, reposById, outcomeId);
    return {
      outcome,
      decisions,
      evidence,
      constraints,
      prEvaluations,
      codePaths: outcome.codePaths,
      watchPaths: outcome.watchPaths,
    };
  }

  async getMeans(projectId: string): Promise<LanModelMeansResult | null> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      return null;
    }
    const decisions = await this.decisionsFor(entry.modelProjectId);
    const entries = await this.operatingMeansEntries(entry.modelProjectId);
    const operatingMeans = normalizeOperatingMeans(entries, new Date().toISOString());
    return { decisions, operatingMeans };
  }

  async getEvidence(
    projectId: string,
    filter?: { targetType?: string; targetId?: string },
  ): Promise<LanModelEvidenceResult | null> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      return null;
    }
    const evidence = await this.evidenceFor(entry.modelProjectId, filter);
    return { evidence };
  }

  async validateLinks(projectId: string, links: LanTaskLinksInput): Promise<string[]> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      return [`Project "${projectId}" is not mapped to a model project`];
    }
    const errors: string[] = [];
    const summary = await this.getProjectSummary(projectId);
    const outcomeIds = new Set((summary?.intent?.outcomes ?? []).map((outcome) => outcome.id));
    for (const outcomeId of links.outcomeIds ?? []) {
      if (!outcomeIds.has(outcomeId)) {
        errors.push(`Unknown outcomeId "${outcomeId}" for model project ${entry.modelProjectId}`);
      }
    }
    const decisions = await this.decisionsFor(entry.modelProjectId);
    const decisionIds = new Set(decisions.map((decision) => decision.id));
    for (const decisionId of links.decisionIds ?? []) {
      if (!decisionIds.has(decisionId)) {
        errors.push(`Unknown decisionId "${decisionId}" for model project ${entry.modelProjectId}`);
      }
    }
    const evidence = await this.evidenceFor(entry.modelProjectId);
    const evidenceIds = new Set(evidence.map((row) => row.id));
    for (const evidenceId of links.evidenceIds ?? []) {
      if (!evidenceIds.has(evidenceId)) {
        errors.push(`Unknown evidenceId "${evidenceId}" for model project ${entry.modelProjectId}`);
      }
    }
    if ((links.meansKeys ?? []).length > 0) {
      const entries = await this.operatingMeansEntries(entry.modelProjectId);
      const keys = new Set(entries.map((item) => item.means_key).filter((key) => key !== ''));
      for (const meansKey of links.meansKeys ?? []) {
        if (!keys.has(meansKey)) {
          errors.push(`Unknown meansKey "${meansKey}" for model project ${entry.modelProjectId}`);
        }
      }
    }
    return errors;
  }
}

export function createPgliteLanModelStore(
  modelDbDir: string,
  map: LanModelMap,
): PgliteLanModelStore {
  return new PgliteLanModelStore(modelDbDir, map);
}
