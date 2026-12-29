import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { normalizeOperatingMeans, type OperatingMeansEntry } from './capsule-session.js';

/**
 * Writable view over the LAN-owned copy of the full hierarchical IntentMeans
 * model (a PGLite directory using the `packages/db` schema). The LAN server
 * opens at most one copy, in its own process, lazily on the first model
 * request, and is the single authoritative writable store for that copy:
 * all writes are serialized through an internal promise queue and wrapped
 * in SQL transactions inside that one process. The source database used for
 * import is never opened here (the import CLI copies first).
 *
 * No query selects from `tokens` or exposes principal secrets
 * (`github_user_id`, hashes).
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
> & {
  intentLabel?: string | null;
  /** Additive union merge (existing entries preserved) instead of replace. */
  mode?: 'merge' | 'replace' | 'add' | 'append' | string;
  merge?: boolean;
};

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
  definitionSha256?: string | null;
  contentSha256?: string | null;
  metrics?: Record<string, unknown> | null;
  reviewSurface?: string | null;
  environmentTier?: string | null;
}

/** Authenticated LAN principal performing a model write. */
export interface LanModelActor {
  role: 'owner' | 'agent-worker';
  nodeId: string;
}

export type LanModelDecisionStatus =
  'open' | 'awaiting_real_surface' | 'certified' | 'revisit_flagged' | 'retired';

export interface LanModelContenderInput {
  id: string;
  label?: string;
  github_repo_id?: string | number;
  githubRepoId?: string | number;
  ref?: string;
  ref_verified?: boolean;
  refVerified?: boolean;
  launch_handle?: string;
  launchHandle?: string;
  summary?: string;
  code_paths?: string[];
  codePaths?: string[];
  pr_urls?: string[];
  prUrls?: string[];
  [key: string]: unknown;
}

export interface LanModelDecisionCreateInput {
  id?: string;
  outcomeId?: string;
  outcome_id?: string;
  surface?: string | null;
  constraintIds?: string[];
  constraint_ids?: string[];
  status?: string;
  question?: string;
  budget?: Record<string, unknown> | null;
  contenders?: LanModelContenderInput[];
  provisionalContenderId?: string | null;
  provisional_contender_id?: string | null;
  verdict?: unknown;
  triggers?: unknown[];
  supersedesId?: string | null;
  supersedes_id?: string | null;
  externalRef?: string | null;
  external_ref?: string | null;
  [key: string]: unknown;
}

export interface LanModelDecisionUpdateInput extends LanModelDecisionCreateInput {
  expectedVersion?: number;
  expected_version?: number;
}

export type LanModelEvidenceTargetType = 'outcome' | 'constraint' | 'decision' | 'contender';

export interface LanModelEvidenceCreateInput {
  id?: string;
  targetType?: string;
  target_type?: string;
  targetId?: string;
  target_id?: string;
  tier?: string;
  kind?: string;
  uri?: string;
  contentSha256?: string | null;
  content_sha256?: string | null;
  headSha?: string | null;
  head_sha?: string | null;
  repoFullName?: string | null;
  repo_full_name?: string | null;
  githubRepoId?: string | number | null;
  github_repo_id?: string | number | null;
  metrics?: Record<string, unknown>;
  result?: string;
  reviewSurface?: string | null;
  review_surface?: string | null;
  environmentTier?: string | null;
  environment_tier?: string | null;
  envTier?: string | null;
  [key: string]: unknown;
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
  createDecision(
    projectId: string,
    input: LanModelDecisionCreateInput,
    actor: LanModelActor,
  ): Promise<LanModelDecision>;
  updateDecision(
    projectId: string,
    decisionId: string,
    input: LanModelDecisionUpdateInput,
    actor: LanModelActor,
  ): Promise<LanModelDecision>;
  recordEvidence(
    projectId: string,
    input: LanModelEvidenceCreateInput,
    actor: LanModelActor,
  ): Promise<LanModelEvidence>;
  close(): Promise<void>;
}

export class LanModelUnavailableError extends Error {
  readonly code = 'MODEL_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'LanModelUnavailableError';
  }
}

export class LanModelValidationError extends Error {
  readonly code = 'VALIDATION_ERROR';
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'LanModelValidationError';
  }
}

export class LanModelForbiddenError extends Error {
  readonly code = 'FORBIDDEN';
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'LanModelForbiddenError';
  }
}

export class LanModelConflictError extends Error {
  readonly code = 'VERSION_CONFLICT';
  readonly status = 409;
  readonly currentVersion?: number;
  constructor(message: string, currentVersion?: number) {
    super(message);
    this.name = 'LanModelConflictError';
    this.currentVersion = currentVersion;
  }
}

export class LanModelNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = 'LanModelNotFoundError';
  }
}

const LAN_PROPOSAL_HINT =
  'Workers may not make this change directly; submit a proposal via POST /intent-proposals (proposalKind "high_risk_means" with targetDecisionId for decision changes, or proposalKind "intent" for intent changes) for human owner approval.';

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
  const metricsRaw = row.metrics === undefined ? undefined : parseJsonColumn(row.metrics);
  const metrics = isRecord(metricsRaw) ? (metricsRaw as Record<string, unknown>) : null;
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
    definitionSha256: asString(row.definition_sha256 ?? row.definitionSha256),
    contentSha256: asString(row.content_sha256 ?? row.contentSha256),
    metrics,
    reviewSurface:
      asString(row.review_surface ?? row.reviewSurface) ??
      (typeof metrics?.reviewSurface === 'string' ? metrics.reviewSurface : null),
    environmentTier:
      asString(row.environment_tier ?? row.environmentTier) ??
      (typeof metrics?.environmentTier === 'string' ? metrics.environmentTier : null),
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

type TxQuery = (sql: string, params?: unknown[]) => Promise<Row[]>;

const LAN_DECISION_STATUSES: ReadonlySet<string> = new Set([
  'open',
  'awaiting_real_surface',
  'certified',
  'revisit_flagged',
  'retired',
]);
const LAN_WORKER_DECISION_STATUSES: ReadonlySet<string> = new Set([
  'open',
  'awaiting_real_surface',
  'revisit_flagged',
]);
const LAN_EVIDENCE_TIERS: ReadonlySet<string> = new Set(['agent_harness', 'real_surface_verdict']);
const LAN_EVIDENCE_RESULTS: ReadonlySet<string> = new Set(['pass', 'fail', 'partial', 'info']);
const LAN_REVIEW_SURFACES: ReadonlySet<string> = new Set([
  'web_reviewed',
  'headset_worn',
  'automated',
]);
const LAN_ENVIRONMENT_TIERS: ReadonlySet<string> = new Set([
  'offline_ci',
  'local_gpu',
  'headset_live',
]);
const LAN_EVIDENCE_TARGET_TYPES: ReadonlySet<string> = new Set([
  'outcome',
  'constraint',
  'decision',
  'contender',
]);

function pickField<T>(record: Record<string, unknown>, keys: readonly string[]): T | undefined {
  for (const key of keys) {
    if (Object.hasOwn(record, key) && record[key] !== undefined) {
      return record[key] as T;
    }
  }
  return undefined;
}

function hasField(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((key) => Object.hasOwn(record, key) && record[key] !== undefined);
}

function syntheticGithubUserId(seed: string): number {
  const digest = createHash('sha256').update(seed).digest('hex');
  const value = BigInt(`0x${digest.slice(0, 12)}`) % 8_000_000_000n;
  return Number(9_000_000_000n + value);
}

function sanitizePrincipalSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned === '' ? 'unknown' : cleaned.slice(0, 96);
}

export class PgliteLanModelStore implements LanModelStoreLike {
  readonly modelDbDir: string;
  readonly map: LanModelMap;
  private db: PGlite | null = null;
  private openPromise: Promise<PGlite> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private columnsCache: Map<string, Set<string>> | null = null;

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
    // Drain queued writes before closing the single PGLite handle.
    await this.writeChain.catch(() => undefined);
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
    // SELECT * tolerates byte copies imported before the review-surface /
    // environment-tier / metrics columns existed (writes add them lazily).
    const rows = await this.query(`SELECT * FROM evidence WHERE project_id = $1 ORDER BY id`, [
      modelProjectId,
    ]);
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

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private txQuery(tx: unknown): TxQuery {
    const queryable = tx as {
      query: (sql: string, params: unknown[]) => Promise<{ rows: Row[] }>;
    };
    return async (sql: string, params: unknown[] = []) => {
      const result = await queryable.query(sql, params);
      return result.rows.map((row) => sanitizeModelValue(row) as Row);
    };
  }

  private async columnsFor(q: TxQuery): Promise<Map<string, Set<string>>> {
    const rows = await q(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'`,
    );
    const out = new Map<string, Set<string>>();
    for (const row of rows) {
      const table = asString(row.table_name);
      const column = asString(row.column_name);
      if (table === null || column === null) {
        continue;
      }
      const set = out.get(table) ?? new Set<string>();
      set.add(column);
      out.set(table, set);
    }
    return out;
  }

  /** Lazily add additive columns so older byte copies accept full writes. */
  private async ensureWritableColumns(q: TxQuery): Promise<Map<string, Set<string>>> {
    const statements = [
      `ALTER TABLE evidence ADD COLUMN IF NOT EXISTS definition_sha256 TEXT`,
      `ALTER TABLE evidence ADD COLUMN IF NOT EXISTS content_sha256 TEXT`,
      `ALTER TABLE evidence ADD COLUMN IF NOT EXISTS metrics JSONB NOT NULL DEFAULT '{}'`,
      `ALTER TABLE evidence ADD COLUMN IF NOT EXISTS review_surface TEXT
         CHECK (review_surface IN ('web_reviewed', 'headset_worn', 'automated'))`,
      `ALTER TABLE evidence ADD COLUMN IF NOT EXISTS environment_tier TEXT
         CHECK (environment_tier IN ('offline_ci', 'local_gpu', 'headset_live'))`,
      `ALTER TABLE events ADD COLUMN IF NOT EXISTS principal_id TEXT`,
    ];
    for (const sql of statements) {
      await q(sql);
    }
    this.columnsCache = await this.columnsFor(q);
    return this.columnsCache;
  }

  private insertSql(
    table: string,
    values: Record<string, unknown>,
    cols: Map<string, Set<string>>,
    returning = false,
  ): { sql: string; params: unknown[] } {
    const available = cols.get(table) ?? new Set<string>();
    const entries = Object.entries(values).filter(([column]) => available.has(column));
    if (entries.length === 0) {
      throw new LanModelValidationError(`Table "${table}" has no writable columns`);
    }
    const placeholders = entries.map((_, index) => `$${index + 1}`);
    const sql = `INSERT INTO ${table} (${entries.map(([column]) => column).join(', ')})
                 VALUES (${placeholders.join(', ')})${returning ? ' RETURNING *' : ''}`;
    return { sql, params: entries.map(([, value]) => value) };
  }

  private cloneValue<T>(value: T, field: string): T {
    try {
      const serialized = JSON.stringify(value) as string | undefined;
      if (serialized === undefined) {
        throw new Error('not serializable');
      }
      return JSON.parse(serialized) as T;
    } catch {
      throw new LanModelValidationError(`${field} must be JSON-serializable`);
    }
  }

  private stringRecordArray(
    value: unknown,
    field: string,
  ): Array<Record<string, unknown>> | undefined {
    if (value === undefined) {
      return undefined;
    }
    let parsed: unknown = value;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed) as unknown;
      } catch {
        throw new LanModelValidationError(`${field} must be a JSON array`);
      }
    }
    if (!Array.isArray(parsed)) {
      throw new LanModelValidationError(`${field} must be an array`);
    }
    return parsed.map((entry, index) => {
      if (!isRecord(entry)) {
        throw new LanModelValidationError(`${field}[${index}] must be an object`);
      }
      const id = asString(entry.id);
      if (id === null) {
        throw new LanModelValidationError(`${field}[${index}].id is required`);
      }
      return this.cloneValue(entry, `${field}[${index}]`) as Record<string, unknown>;
    });
  }

  private validateContenders(
    value: unknown,
    field: string,
  ): Array<Record<string, unknown>> | undefined {
    const contenders = this.stringRecordArray(value, field);
    if (contenders === undefined) {
      return undefined;
    }
    const seen = new Set<string>();
    for (const contender of contenders) {
      const id = asString(contender.id) ?? '';
      if (seen.has(id)) {
        throw new LanModelValidationError(`${field} contains duplicate contender id "${id}"`);
      }
      seen.add(id);
    }
    return contenders;
  }

  private validateStringList(value: unknown, field: string): string[] | undefined {
    if (value === undefined) {
      return undefined;
    }
    let parsed: unknown = value;
    if (typeof parsed === 'string') {
      parsed = parsed
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
    }
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
      throw new LanModelValidationError(`${field} must be an array of strings`);
    }
    return [...new Set((parsed as string[]).map((entry) => entry.trim()).filter((e) => e !== ''))];
  }

  private validateBudget(value: unknown): Record<string, unknown> | null | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (value === null) {
      return null;
    }
    if (!isRecord(value)) {
      throw new LanModelValidationError('budget must be an object such as { max_rounds: 3 }');
    }
    const budget = this.cloneValue(value, 'budget') as Record<string, unknown>;
    if (typeof budget.maxRounds === 'number' && budget.max_rounds === undefined) {
      budget.max_rounds = budget.maxRounds;
      delete budget.maxRounds;
    }
    const maxRounds = budget.max_rounds;
    if (
      maxRounds !== undefined &&
      (typeof maxRounds !== 'number' || !Number.isInteger(maxRounds) || maxRounds < 1)
    ) {
      throw new LanModelValidationError('budget.max_rounds must be a positive integer');
    }
    return budget;
  }

  private validateTriggers(value: unknown): unknown[] | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (!Array.isArray(value)) {
      throw new LanModelValidationError('triggers must be an array');
    }
    for (const entry of value) {
      if (typeof entry !== 'string' && !isRecord(entry)) {
        throw new LanModelValidationError('triggers entries must be strings or objects');
      }
      if (typeof entry === 'string' && entry.trim() === '') {
        throw new LanModelValidationError('triggers entries must be non-empty');
      }
    }
    return this.cloneValue(value, 'triggers') as unknown[];
  }

  private async ensurePrincipal(
    q: TxQuery,
    modelProjectId: string,
    actor: LanModelActor,
  ): Promise<string> {
    if (actor.role === 'owner') {
      const owners = await q(`SELECT * FROM principals WHERE project_id = $1 AND role = 'owner'`, [
        modelProjectId,
      ]);
      const active = owners.find((row) => row.revoked_at === null || row.revoked_at === undefined);
      const existingId = asString((active ?? owners[0])?.id);
      if (existingId !== null) {
        return existingId;
      }
      const principalId = 'lan_owner';
      await this.insertPrincipalRow(q, modelProjectId, principalId, 'owner');
      return principalId;
    }
    const principalId = `lan_node_${sanitizePrincipalSegment(actor.nodeId)}`;
    const existing = await q(`SELECT * FROM principals WHERE project_id = $1 AND id = $2`, [
      modelProjectId,
      principalId,
    ]);
    if (existing[0] !== undefined) {
      return principalId;
    }
    await this.insertPrincipalRow(q, modelProjectId, principalId, 'worker');
    return principalId;
  }

  private async insertPrincipalRow(
    q: TxQuery,
    modelProjectId: string,
    principalId: string,
    role: 'owner' | 'worker',
  ): Promise<void> {
    let githubUserId = syntheticGithubUserId(`${modelProjectId}:${principalId}:${role}`);
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const clashes = await q(
        `SELECT id FROM principals
         WHERE project_id = $1 AND github_user_id = $2 AND role IN ('owner', 'delegated_closer')`,
        [modelProjectId, githubUserId],
      ).catch(() => [] as Row[]);
      if (clashes.length === 0) {
        break;
      }
      githubUserId += 1;
    }
    await q(
      `INSERT INTO principals (project_id, id, role, github_user_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, id) DO NOTHING`,
      [modelProjectId, principalId, role, githubUserId],
    );
  }

  private async insertModelEvent(
    q: TxQuery,
    cols: Map<string, Set<string>>,
    modelProjectId: string,
    kind: string,
    refId: string,
    principalId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const { sql, params } = this.insertSql(
      'events',
      {
        project_id: modelProjectId,
        kind,
        ref_id: refId,
        principal_id: principalId,
        payload: JSON.stringify(payload),
      },
      cols,
    );
    await q(sql, params);
  }

  private async activeIntentRaw(
    q: TxQuery,
    modelProjectId: string,
  ): Promise<{
    outcomes: Array<Record<string, unknown>>;
    constraints: Array<Record<string, unknown>>;
  }> {
    const rows = await q(
      `SELECT outcomes, constraints FROM intent_versions
       WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
      [modelProjectId],
    );
    const latest = rows[0];
    if (latest === undefined) {
      throw new LanModelValidationError(
        `Model project ${modelProjectId} has no active intent version`,
      );
    }
    const outcomes = parseJsonColumn(latest.outcomes);
    const constraints = parseJsonColumn(latest.constraints);
    return {
      outcomes: (Array.isArray(outcomes) ? outcomes : []).filter(isRecord),
      constraints: (Array.isArray(constraints) ? constraints : []).filter(isRecord),
    };
  }

  private async profileSurfaces(q: TxQuery, modelProjectId: string): Promise<string[]> {
    const rows = await q(`SELECT profile FROM projects WHERE id = $1 LIMIT 1`, [
      modelProjectId,
    ]).catch(() => [] as Row[]);
    const profile = parseJsonColumn(rows[0]?.profile);
    if (!isRecord(profile) || !Array.isArray(profile.surfaces)) {
      return [];
    }
    const surfaces: string[] = [];
    for (const entry of profile.surfaces as unknown[]) {
      const id = typeof entry === 'string' ? entry : isRecord(entry) ? asString(entry.id) : null;
      if (id !== null && !surfaces.includes(id)) {
        surfaces.push(id);
      }
    }
    return surfaces;
  }

  private resolveSurface(
    provided: string | null | undefined,
    outcome: Record<string, unknown> | undefined,
    profileSurfaces: string[],
    intentSurfaces: Set<string>,
  ): string {
    if (provided !== null && provided !== undefined && provided.trim() !== '') {
      const surface = provided.trim();
      const known = profileSurfaces.length > 0 ? new Set(profileSurfaces) : intentSurfaces;
      if (known.size > 0 && !known.has(surface)) {
        throw new LanModelValidationError(
          `Unknown surface "${surface}": must be one of ${[...known].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).join(', ')}`,
        );
      }
      return surface;
    }
    const outcomeSurface = outcome !== undefined ? asString(outcome.surface) : null;
    if (outcomeSurface !== null) {
      return outcomeSurface;
    }
    if (profileSurfaces.length > 0) {
      return profileSurfaces[0] as string;
    }
    const [firstIntentSurface] = [...intentSurfaces];
    if (firstIntentSurface !== undefined) {
      return firstIntentSurface;
    }
    throw new LanModelValidationError(
      'surface is required: no surface could be derived from the outcome or project profile',
    );
  }

  private intentSurfaceSet(
    outcomes: Array<Record<string, unknown>>,
    constraints: Array<Record<string, unknown>>,
  ): Set<string> {
    const known = new Set<string>();
    for (const entry of [...outcomes, ...constraints]) {
      const surface = asString(entry.surface);
      if (surface !== null) {
        known.add(surface);
      }
    }
    return known;
  }

  private validateDecisionStatus(
    value: unknown,
    actor: LanModelActor,
  ): LanModelDecisionStatus | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== 'string' || !LAN_DECISION_STATUSES.has(value.trim())) {
      throw new LanModelValidationError(
        `status must be one of ${[...LAN_DECISION_STATUSES].join(', ')}`,
      );
    }
    const status = value.trim() as LanModelDecisionStatus;
    if (actor.role !== 'owner' && !LAN_WORKER_DECISION_STATUSES.has(status)) {
      throw new LanModelForbiddenError(
        `Workers may not set decision status to "${status}". ${LAN_PROPOSAL_HINT}`,
      );
    }
    return status;
  }

  private assertWorkerVerdictAllowed(input: Record<string, unknown>, actor: LanModelActor): void {
    if (actor.role === 'owner') {
      return;
    }
    if (hasField(input, ['verdict'])) {
      // Any verdict key at all (even null, i.e. clearing) is a verdict
      // change and therefore owner-only for workers.
      throw new LanModelForbiddenError(
        `Workers may not attach or modify a decision verdict. ${LAN_PROPOSAL_HINT}`,
      );
    }
  }

  async createDecision(
    projectId: string,
    input: LanModelDecisionCreateInput,
    actor: LanModelActor,
  ): Promise<LanModelDecision> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      throw new LanModelNotFoundError(`Project "${projectId}" is not mapped to a model project`);
    }
    const record = input as Record<string, unknown>;
    this.assertWorkerVerdictAllowed(record, actor);
    const requestedStatus = this.validateDecisionStatus(
      pickField<unknown>(record, ['status']),
      actor,
    );
    const status: LanModelDecisionStatus = requestedStatus ?? 'open';
    const outcomeId = asString(pickField<unknown>(record, ['outcomeId', 'outcome_id']));
    if (outcomeId === null) {
      throw new LanModelValidationError('outcomeId is required');
    }
    const question = asString(pickField<unknown>(record, ['question']));
    if (question === null) {
      throw new LanModelValidationError('question is required and must be a non-empty string');
    }
    const contenders =
      this.validateContenders(pickField(record, ['contenders']), 'contenders') ?? [];
    const provisionalRaw = pickField<unknown>(record, [
      'provisionalContenderId',
      'provisional_contender_id',
      'provisional',
    ]);
    const provisionalContenderId =
      provisionalRaw === null || provisionalRaw === undefined ? null : asString(provisionalRaw);
    if (
      provisionalRaw !== null &&
      provisionalRaw !== undefined &&
      provisionalContenderId === null
    ) {
      throw new LanModelValidationError('provisionalContenderId must be a non-empty string');
    }
    if (
      provisionalContenderId !== null &&
      !contenders.some((contender) => asString(contender.id) === provisionalContenderId)
    ) {
      throw new LanModelValidationError(
        `provisionalContenderId "${provisionalContenderId}" does not match any contender id`,
      );
    }
    const constraintIds =
      this.validateStringList(
        pickField(record, ['constraintIds', 'constraint_ids', 'constraints']),
        'constraintIds',
      ) ?? [];
    const triggers = this.validateTriggers(pickField(record, ['triggers'])) ?? [];
    const budget = this.validateBudget(pickField(record, ['budget'])) ?? null;
    const verdictRaw = pickField<unknown>(record, ['verdict']);
    const verdict =
      verdictRaw === undefined || verdictRaw === null
        ? null
        : this.cloneValue(verdictRaw, 'verdict');
    const externalRefRaw = pickField<unknown>(record, ['externalRef', 'external_ref']);
    const externalRef =
      externalRefRaw === null || externalRefRaw === undefined ? null : asString(externalRefRaw);
    const supersedesRaw = pickField<unknown>(record, ['supersedesId', 'supersedes_id']);
    const supersedesId =
      supersedesRaw === null || supersedesRaw === undefined ? null : asString(supersedesRaw);
    if (supersedesRaw !== null && supersedesRaw !== undefined && supersedesId === null) {
      throw new LanModelValidationError('supersedesId must be a non-empty string');
    }
    const explicitIdRaw = pickField<unknown>(record, ['id']);
    const explicitId = explicitIdRaw === undefined ? null : asString(explicitIdRaw);
    if (explicitIdRaw !== undefined && explicitId === null) {
      throw new LanModelValidationError('id must be a non-empty string');
    }
    if (explicitId !== null && (explicitId.length > 128 || /\s/.test(explicitId))) {
      throw new LanModelValidationError('id must be at most 128 characters without whitespace');
    }
    const surfaceProvided = pickField<unknown>(record, ['surface']);

    return this.enqueueWrite(async () => {
      const db = await this.ensureOpen();
      try {
        return await db.transaction(async (tx) => {
          const q = this.txQuery(tx);
          const cols = await this.ensureWritableColumns(q);
          const modelProjectId = entry.modelProjectId;
          const intent = await this.activeIntentRaw(q, modelProjectId);
          const outcome = intent.outcomes.find((row) => asString(row.id) === outcomeId);
          if (outcome === undefined) {
            throw new LanModelValidationError(
              `Unknown outcomeId "${outcomeId}" for the active intent of model project ${modelProjectId}`,
            );
          }
          const knownConstraintIds = new Set(
            intent.constraints.map((row) => asString(row.id)).filter((id) => id !== null),
          );
          for (const constraintId of constraintIds) {
            if (!knownConstraintIds.has(constraintId)) {
              throw new LanModelValidationError(
                `Unknown constraintId "${constraintId}" for the active intent`,
              );
            }
          }
          const profileSurfaces = await this.profileSurfaces(q, modelProjectId);
          const surface = this.resolveSurface(
            surfaceProvided === null || surfaceProvided === undefined
              ? undefined
              : (asString(surfaceProvided) ??
                  (() => {
                    throw new LanModelValidationError('surface must be a non-empty string');
                  })()),
            outcome,
            profileSurfaces,
            this.intentSurfaceSet(intent.outcomes, intent.constraints),
          );
          if (supersedesId !== null) {
            const superseded = await q(
              `SELECT id FROM decisions WHERE project_id = $1 AND id = $2`,
              [modelProjectId, supersedesId],
            );
            if (superseded[0] === undefined) {
              throw new LanModelValidationError(`Unknown supersedesId "${supersedesId}"`);
            }
          }
          let decisionId = explicitId;
          if (decisionId !== null) {
            const existing = await q(`SELECT id FROM decisions WHERE project_id = $1 AND id = $2`, [
              modelProjectId,
              decisionId,
            ]);
            if (existing[0] !== undefined) {
              throw new LanModelConflictError(`Decision "${decisionId}" already exists`);
            }
          } else {
            for (let attempt = 0; attempt < 16 && decisionId === null; attempt += 1) {
              const candidate = `D-${outcomeId.replace(/[^A-Za-z0-9_-]+/g, '-')}-${randomBytes(4).toString('hex')}`;
              const existing = await q(
                `SELECT id FROM decisions WHERE project_id = $1 AND id = $2`,
                [modelProjectId, candidate],
              );
              if (existing[0] === undefined) {
                decisionId = candidate;
              }
            }
            if (decisionId === null) {
              throw new LanModelConflictError('Could not allocate a unique decision id');
            }
          }
          const principalId = await this.ensurePrincipal(q, modelProjectId, actor);
          const { sql, params } = this.insertSql(
            'decisions',
            {
              project_id: modelProjectId,
              id: decisionId,
              outcome_id: outcomeId,
              surface,
              constraint_ids: JSON.stringify(constraintIds),
              status,
              question,
              budget: budget === null ? null : JSON.stringify(budget),
              contenders: JSON.stringify(contenders),
              provisional_contender_id: provisionalContenderId,
              verdict: verdict === null ? null : JSON.stringify(verdict),
              triggers: JSON.stringify(triggers),
              supersedes_id: supersedesId,
              external_ref: externalRef,
              version: 1,
            },
            cols,
            true,
          );
          const inserted = await q(sql, params);
          const created = publicDecision(inserted[0] ?? {});
          await this.insertModelEvent(
            q,
            cols,
            modelProjectId,
            'decision_changed',
            decisionId,
            principalId,
            {
              decisionId,
              outcomeId,
              status,
              version: 1,
              actorRole: actor.role,
              nodeId: actor.nodeId,
            },
          );
          return created;
        });
      } catch (error) {
        if (
          error instanceof LanModelValidationError ||
          error instanceof LanModelForbiddenError ||
          error instanceof LanModelConflictError ||
          error instanceof LanModelNotFoundError ||
          error instanceof LanModelUnavailableError
        ) {
          throw error;
        }
        throw new LanModelUnavailableError(
          `Model decision write failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }

  async updateDecision(
    projectId: string,
    decisionId: string,
    input: LanModelDecisionUpdateInput,
    actor: LanModelActor,
  ): Promise<LanModelDecision> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      throw new LanModelNotFoundError(`Project "${projectId}" is not mapped to a model project`);
    }
    const record = input as Record<string, unknown>;
    const expectedRaw = pickField<unknown>(record, ['expectedVersion', 'expected_version']);
    const expectedVersion =
      typeof expectedRaw === 'number'
        ? expectedRaw
        : typeof expectedRaw === 'string' && /^-?\d+$/.test(expectedRaw.trim())
          ? Number(expectedRaw.trim())
          : Number.NaN;
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new LanModelValidationError(
        'expectedVersion is required and must be a positive integer',
      );
    }
    const requestedStatus = this.validateDecisionStatus(
      pickField<unknown>(record, ['status']),
      actor,
    );
    this.assertWorkerVerdictAllowed(record, actor);
    const contendersInput = this.validateContenders(
      pickField(record, ['contenders']),
      'contenders',
    );
    const constraintIdsInput = this.validateStringList(
      pickField(record, ['constraintIds', 'constraint_ids', 'constraints']),
      'constraintIds',
    );
    const triggersInput = this.validateTriggers(pickField(record, ['triggers']));
    const budgetInput = this.validateBudget(pickField(record, ['budget']));
    const questionInput = asString(pickField<unknown>(record, ['question']));
    if (hasField(record, ['question']) && questionInput === null) {
      throw new LanModelValidationError('question must be a non-empty string');
    }
    const hasProvisional = hasField(record, ['provisionalContenderId', 'provisional_contender_id']);
    const provisionalRaw = pickField<unknown>(record, [
      'provisionalContenderId',
      'provisional_contender_id',
      'provisional',
    ]);
    const provisionalInput =
      provisionalRaw === undefined
        ? undefined
        : provisionalRaw === null
          ? null
          : asString(provisionalRaw);
    if (provisionalRaw !== undefined && provisionalRaw !== null && provisionalInput === null) {
      throw new LanModelValidationError(
        'provisionalContenderId must be a non-empty string or null',
      );
    }
    if (hasField(record, ['provisional'])) {
      // CLI alias already mapped above via pickField.
    }
    const externalRefRaw = pickField<unknown>(record, ['externalRef', 'external_ref']);
    const externalRefInput =
      externalRefRaw === undefined
        ? undefined
        : externalRefRaw === null
          ? null
          : asString(externalRefRaw);
    const verdictRaw = pickField<unknown>(record, ['verdict']);
    const verdictInput =
      verdictRaw === undefined
        ? undefined
        : verdictRaw === null
          ? null
          : this.cloneValue(verdictRaw, 'verdict');
    const surfaceProvided = pickField<unknown>(record, ['surface']);

    return this.enqueueWrite(async () => {
      const db = await this.ensureOpen();
      try {
        return await db.transaction(async (tx) => {
          const q = this.txQuery(tx);
          const cols = await this.ensureWritableColumns(q);
          const modelProjectId = entry.modelProjectId;
          const existingRows = await q(
            `SELECT * FROM decisions WHERE project_id = $1 AND id = $2`,
            [modelProjectId, decisionId],
          );
          const existingRow = existingRows[0];
          if (existingRow === undefined) {
            throw new LanModelNotFoundError(`Decision "${decisionId}" was not found`);
          }
          const existing = publicDecision(existingRow);
          if (
            actor.role !== 'owner' &&
            (existing.status === 'certified' || existing.status === 'retired')
          ) {
            throw new LanModelForbiddenError(
              `Workers may not modify a ${existing.status} decision. ${LAN_PROPOSAL_HINT}`,
            );
          }
          const currentVersion = existing.version ?? 0;
          if (currentVersion !== expectedVersion) {
            throw new LanModelConflictError(
              `Stale expectedVersion ${expectedVersion}; current version is ${currentVersion}`,
              currentVersion,
            );
          }
          const intent = await this.activeIntentRaw(q, modelProjectId);
          const outcomeId = existing.outcomeId;
          const outcome = intent.outcomes.find((row) => asString(row.id) === outcomeId);
          if (constraintIdsInput !== undefined) {
            const knownConstraintIds = new Set(
              intent.constraints.map((row) => asString(row.id)).filter((id) => id !== null),
            );
            for (const constraintId of constraintIdsInput) {
              if (!knownConstraintIds.has(constraintId)) {
                throw new LanModelValidationError(
                  `Unknown constraintId "${constraintId}" for the active intent`,
                );
              }
            }
          }
          const resultingContenders =
            contendersInput ?? (existing.contenders as Array<Record<string, unknown>>);
          const resultingProvisional =
            hasProvisional || hasField(record, ['provisional'])
              ? (provisionalInput ?? null)
              : existing.provisionalContenderId;
          if (
            resultingProvisional !== null &&
            !resultingContenders.some(
              (contender) => asString(contender.id) === resultingProvisional,
            )
          ) {
            throw new LanModelValidationError(
              `provisionalContenderId "${resultingProvisional}" does not match any contender id`,
            );
          }
          let resultingSurface: string | undefined;
          if (surfaceProvided !== undefined) {
            const profileSurfaces = await this.profileSurfaces(q, modelProjectId);
            resultingSurface = this.resolveSurface(
              surfaceProvided === null
                ? undefined
                : (asString(surfaceProvided) ??
                    (() => {
                      throw new LanModelValidationError('surface must be a non-empty string');
                    })()),
              outcome,
              profileSurfaces,
              this.intentSurfaceSet(intent.outcomes, intent.constraints),
            );
          }
          const principalId = await this.ensurePrincipal(q, modelProjectId, actor);
          const assignments: string[] = [];
          const params: unknown[] = [];
          const pushAssignment = (column: string, value: unknown): void => {
            const available = cols.get('decisions') ?? new Set<string>();
            if (!available.has(column)) {
              return;
            }
            params.push(value);
            assignments.push(`${column} = $${params.length}`);
          };
          if (questionInput !== null && questionInput !== undefined) {
            pushAssignment('question', questionInput);
          }
          if (requestedStatus !== undefined) {
            pushAssignment('status', requestedStatus);
          }
          if (contendersInput !== undefined) {
            pushAssignment('contenders', JSON.stringify(contendersInput));
          }
          if (
            resultingProvisional !== (existing.provisionalContenderId ?? null) ||
            hasProvisional ||
            hasField(record, ['provisional'])
          ) {
            pushAssignment('provisional_contender_id', resultingProvisional);
          }
          if (budgetInput !== undefined) {
            pushAssignment('budget', budgetInput === null ? null : JSON.stringify(budgetInput));
          }
          if (triggersInput !== undefined) {
            pushAssignment('triggers', JSON.stringify(triggersInput));
          }
          if (constraintIdsInput !== undefined) {
            pushAssignment('constraint_ids', JSON.stringify(constraintIdsInput));
          }
          if (externalRefInput !== undefined) {
            pushAssignment('external_ref', externalRefInput);
          }
          if (resultingSurface !== undefined) {
            pushAssignment('surface', resultingSurface);
          }
          if (verdictInput !== undefined) {
            pushAssignment('verdict', verdictInput === null ? null : JSON.stringify(verdictInput));
          }
          params.push(modelProjectId, decisionId, expectedVersion);
          const whereBase = params.length - 2;
          const sql = `UPDATE decisions SET ${[...assignments, 'version = version + 1'].join(', ')}
                       WHERE project_id = $${whereBase} AND id = $${whereBase + 1}
                         AND version = $${whereBase + 2}
                       RETURNING *`;
          const updatedRows = await q(sql, params);
          if (updatedRows[0] === undefined) {
            throw new LanModelConflictError(
              `Stale expectedVersion ${expectedVersion}; current version is ${currentVersion}`,
              currentVersion,
            );
          }
          const updated = publicDecision(updatedRows[0]);
          await this.insertModelEvent(
            q,
            cols,
            modelProjectId,
            'decision_changed',
            decisionId,
            principalId,
            {
              decisionId,
              outcomeId,
              status: updated.status,
              version: updated.version,
              previousVersion: currentVersion,
              actorRole: actor.role,
              nodeId: actor.nodeId,
            },
          );
          return updated;
        });
      } catch (error) {
        if (
          error instanceof LanModelValidationError ||
          error instanceof LanModelForbiddenError ||
          error instanceof LanModelConflictError ||
          error instanceof LanModelNotFoundError ||
          error instanceof LanModelUnavailableError
        ) {
          throw error;
        }
        throw new LanModelUnavailableError(
          `Model decision write failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }

  async recordEvidence(
    projectId: string,
    input: LanModelEvidenceCreateInput,
    actor: LanModelActor,
  ): Promise<LanModelEvidence> {
    const entry = this.entryFor(projectId);
    if (entry === null) {
      throw new LanModelNotFoundError(`Project "${projectId}" is not mapped to a model project`);
    }
    const record = input as Record<string, unknown>;
    const targetTypeRaw = asString(pickField<unknown>(record, ['targetType', 'target_type']));
    if (targetTypeRaw === null || !LAN_EVIDENCE_TARGET_TYPES.has(targetTypeRaw)) {
      throw new LanModelValidationError(
        `targetType must be one of ${[...LAN_EVIDENCE_TARGET_TYPES].join(', ')}`,
      );
    }
    const targetType = targetTypeRaw;
    const targetId = asString(pickField<unknown>(record, ['targetId', 'target_id']));
    if (targetId === null) {
      throw new LanModelValidationError('targetId is required');
    }
    const tierRaw = pickField<unknown>(record, ['tier']);
    const tier = tierRaw === undefined ? 'agent_harness' : asString(tierRaw);
    if (tier === null || !LAN_EVIDENCE_TIERS.has(tier)) {
      throw new LanModelValidationError(
        `tier must be one of ${[...LAN_EVIDENCE_TIERS].join(', ')}`,
      );
    }
    if (actor.role !== 'owner' && tier === 'real_surface_verdict') {
      throw new LanModelForbiddenError(
        `Workers may not record evidence at tier "real_surface_verdict"; that tier requires a human verdict. ${LAN_PROPOSAL_HINT}`,
      );
    }
    const kind = asString(pickField<unknown>(record, ['kind']));
    if (kind === null) {
      throw new LanModelValidationError('kind is required and must be a non-empty string');
    }
    const uri = asString(pickField<unknown>(record, ['uri']));
    if (uri === null) {
      throw new LanModelValidationError('uri is required and must be a non-empty string');
    }
    const resultRaw = pickField<unknown>(record, ['result']);
    const result = resultRaw === undefined ? 'info' : asString(resultRaw);
    if (result === null || !LAN_EVIDENCE_RESULTS.has(result)) {
      throw new LanModelValidationError(
        `result must be one of ${[...LAN_EVIDENCE_RESULTS].join(', ')}`,
      );
    }
    const reviewRaw = pickField<unknown>(record, ['reviewSurface', 'review_surface']);
    const reviewSurface =
      reviewRaw === undefined || reviewRaw === null ? null : asString(reviewRaw);
    if (reviewRaw !== undefined && reviewRaw !== null && reviewSurface === null) {
      throw new LanModelValidationError('reviewSurface must be a non-empty string or null');
    }
    if (reviewSurface !== null && !LAN_REVIEW_SURFACES.has(reviewSurface)) {
      throw new LanModelValidationError(
        `reviewSurface must be one of ${[...LAN_REVIEW_SURFACES].join(', ')}`,
      );
    }
    if (
      actor.role !== 'owner' &&
      (reviewSurface === 'web_reviewed' || reviewSurface === 'headset_worn')
    ) {
      throw new LanModelForbiddenError(
        `Workers may not record evidence with reviewSurface "${reviewSurface}"; workers may only use "automated" (or null). ${LAN_PROPOSAL_HINT}`,
      );
    }
    const envRaw = pickField<unknown>(record, [
      'environmentTier',
      'environment_tier',
      'envTier',
      'env_tier',
    ]);
    const environmentTier = envRaw === undefined || envRaw === null ? null : asString(envRaw);
    if (envRaw !== undefined && envRaw !== null && environmentTier === null) {
      throw new LanModelValidationError('environmentTier must be a non-empty string or null');
    }
    if (environmentTier !== null && !LAN_ENVIRONMENT_TIERS.has(environmentTier)) {
      throw new LanModelValidationError(
        `environmentTier must be one of ${[...LAN_ENVIRONMENT_TIERS].join(', ')}`,
      );
    }
    const metricsRaw = pickField<unknown>(record, ['metrics']);
    let metrics: Record<string, unknown> = {};
    if (metricsRaw !== undefined) {
      if (!isRecord(metricsRaw)) {
        throw new LanModelValidationError('metrics must be a JSON object');
      }
      metrics = this.cloneValue(metricsRaw, 'metrics') as Record<string, unknown>;
    }
    const contentRaw = pickField<unknown>(record, ['contentSha256', 'content_sha256']);
    const contentSha256 =
      contentRaw === undefined || contentRaw === null ? null : asString(contentRaw);
    if (contentRaw !== undefined && contentRaw !== null && contentSha256 === null) {
      throw new LanModelValidationError('contentSha256 must be a non-empty string or null');
    }
    const headRaw = pickField<unknown>(record, ['headSha', 'head_sha']);
    const headSha = headRaw === undefined || headRaw === null ? null : asString(headRaw);
    if (headRaw !== undefined && headRaw !== null && headSha === null) {
      throw new LanModelValidationError('headSha must be a non-empty string or null');
    }
    const repoFullNameRaw = pickField<unknown>(record, ['repoFullName', 'repo_full_name', 'repo']);
    const repoFullName =
      repoFullNameRaw === undefined || repoFullNameRaw === null ? null : asString(repoFullNameRaw);
    const githubRepoIdRaw = pickField<unknown>(record, ['githubRepoId', 'github_repo_id']);
    const githubRepoId =
      githubRepoIdRaw === undefined || githubRepoIdRaw === null
        ? null
        : asNumberId(githubRepoIdRaw);
    if (githubRepoIdRaw !== undefined && githubRepoIdRaw !== null && githubRepoId === null) {
      throw new LanModelValidationError('githubRepoId must be a number or numeric string');
    }
    const explicitIdRaw = pickField<unknown>(record, ['id']);
    const explicitId = explicitIdRaw === undefined ? null : asString(explicitIdRaw);
    if (explicitIdRaw !== undefined && explicitId === null) {
      throw new LanModelValidationError('id must be a non-empty string');
    }
    if (explicitId !== null && (explicitId.length > 128 || /\s/.test(explicitId))) {
      throw new LanModelValidationError('id must be at most 128 characters without whitespace');
    }

    return this.enqueueWrite(async () => {
      const db = await this.ensureOpen();
      try {
        return await db.transaction(async (tx) => {
          const q = this.txQuery(tx);
          const cols = await this.ensureWritableColumns(q);
          const modelProjectId = entry.modelProjectId;
          const intent = await this.activeIntentRaw(q, modelProjectId);
          let definitionSha256: string | null = null;
          if (targetType === 'outcome') {
            const outcome = intent.outcomes.find((row) => asString(row.id) === targetId);
            if (outcome === undefined) {
              throw new LanModelValidationError(
                `Unknown outcome targetId "${targetId}" for the active intent`,
              );
            }
            definitionSha256 = asString(outcome.definition_sha256 ?? outcome.definitionSha256);
          } else if (targetType === 'constraint') {
            const constraint = intent.constraints.find((row) => asString(row.id) === targetId);
            if (constraint === undefined) {
              throw new LanModelValidationError(
                `Unknown constraint targetId "${targetId}" for the active intent`,
              );
            }
            definitionSha256 = asString(
              constraint.definition_sha256 ?? constraint.definitionSha256,
            );
          } else if (targetType === 'decision') {
            const rows = await q(`SELECT id FROM decisions WHERE project_id = $1 AND id = $2`, [
              modelProjectId,
              targetId,
            ]);
            if (rows[0] === undefined) {
              throw new LanModelValidationError(`Unknown decision targetId "${targetId}"`);
            }
          } else {
            const decisions = await q(
              `SELECT id, contenders FROM decisions WHERE project_id = $1 ORDER BY id`,
              [modelProjectId],
            );
            let found = false;
            for (const row of decisions) {
              const contenders = parseJsonColumn(row.contenders);
              if (
                Array.isArray(contenders) &&
                contenders.some(
                  (contender) => isRecord(contender) && asString(contender.id) === targetId,
                )
              ) {
                found = true;
                break;
              }
            }
            if (!found) {
              throw new LanModelValidationError(`Unknown contender targetId "${targetId}"`);
            }
          }
          let resolvedGithubRepoId: string | number | null = githubRepoId;
          const repos = await q(
            `SELECT github_repo_id, repo_full_name FROM project_repos WHERE project_id = $1`,
            [modelProjectId],
          ).catch(() => [] as Row[]);
          if (repoFullName !== null) {
            const wanted = repoFullName.toLowerCase();
            const repo = repos.find(
              (row) => (asString(row.repo_full_name) ?? '').toLowerCase() === wanted,
            );
            if (repo === undefined) {
              throw new LanModelValidationError(
                `Unknown repoFullName "${repoFullName}" for model project ${modelProjectId}`,
              );
            }
            resolvedGithubRepoId = asNumberId(repo.github_repo_id);
          } else if (resolvedGithubRepoId !== null) {
            const repo = repos.find(
              (row) => String(asNumberId(row.github_repo_id)) === String(resolvedGithubRepoId),
            );
            if (repo === undefined && repos.length > 0) {
              throw new LanModelValidationError(
                `Unknown githubRepoId "${String(resolvedGithubRepoId)}" for model project ${modelProjectId}`,
              );
            }
            // With no repo rows at all there is nothing to validate
            // against; keep the caller-supplied id as-is.
          }
          let evidenceId = explicitId;
          if (evidenceId !== null) {
            const existing = await q(`SELECT id FROM evidence WHERE project_id = $1 AND id = $2`, [
              modelProjectId,
              evidenceId,
            ]);
            if (existing[0] !== undefined) {
              throw new LanModelConflictError(`Evidence "${evidenceId}" already exists`);
            }
          } else {
            for (let attempt = 0; attempt < 16 && evidenceId === null; attempt += 1) {
              const candidate = `ev_${randomBytes(8).toString('hex')}`;
              const existing = await q(
                `SELECT id FROM evidence WHERE project_id = $1 AND id = $2`,
                [modelProjectId, candidate],
              );
              if (existing[0] === undefined) {
                evidenceId = candidate;
              }
            }
            if (evidenceId === null) {
              throw new LanModelConflictError('Could not allocate a unique evidence id');
            }
          }
          const principalId = await this.ensurePrincipal(q, modelProjectId, actor);
          const { sql, params } = this.insertSql(
            'evidence',
            {
              project_id: modelProjectId,
              id: evidenceId,
              definition_sha256: definitionSha256,
              github_repo_id: resolvedGithubRepoId,
              head_sha: headSha,
              target_type: targetType,
              target_id: targetId,
              tier,
              kind,
              uri,
              content_sha256: contentSha256,
              metrics: JSON.stringify(metrics),
              result,
              review_surface: reviewSurface,
              environment_tier: environmentTier,
              actor_id: principalId,
            },
            cols,
            true,
          );
          const inserted = await q(sql, params);
          const created = publicEvidence(inserted[0] ?? {});
          await this.insertModelEvent(
            q,
            cols,
            modelProjectId,
            'evidence_recorded',
            evidenceId,
            principalId,
            {
              evidenceId,
              targetType,
              targetId,
              tier,
              result,
              actorRole: actor.role,
              nodeId: actor.nodeId,
            },
          );
          return created;
        });
      } catch (error) {
        if (
          error instanceof LanModelValidationError ||
          error instanceof LanModelForbiddenError ||
          error instanceof LanModelConflictError ||
          error instanceof LanModelNotFoundError ||
          error instanceof LanModelUnavailableError
        ) {
          throw error;
        }
        throw new LanModelUnavailableError(
          `Model evidence write failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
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
