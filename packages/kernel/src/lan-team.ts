import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  createServer as createHttpsServer,
  Agent as HttpsAgent,
  type RequestOptions as HttpsRequestOptions,
  request as httpsRequest,
} from 'node:https';
import { isIP } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { type PeerCertificate, type TLSSocket, connect as tlsConnect } from 'node:tls';
import {
  type AgentDiscoveryReport,
  assertNoSecretsInReport,
  type CodingAgentId,
  type DiscoveredAgent,
} from './agent-discovery.js';
import { hashToken, safeEqual } from './hash.js';
import {
  combinedDmCacheToken,
  getAgentIdHeader,
  getAgentSecret,
  LanAgentDmStore,
  linkedAgentsForTask,
  parseLimit as parseDmLimit,
  parseSince as parseDmSince,
  parseWaitMs as parseDmWaitMs,
} from './lan-agent-dm.js';
import {
  assessTaskReadiness,
  assessTaskStall,
  computeProjectCoordinationStatus,
  DEFAULT_NO_PROGRESS_STALL_MS,
  DEFAULT_UNACKED_DIRECTIVE_STALL_MS,
  getUnackedDirectives,
  isTaskDirectiveKind,
  mergeExecutionContext,
  normalizeStringList,
  type ProjectCoordinationStatus,
  summarizeTaskCoordination,
  type TaskDirective,
  type TaskDirectiveKind,
  type TaskExecutionContext,
  type TaskExecutionPatch,
  type TaskFailedApproach,
  type TaskHandoffPacket,
  type TaskProgressEntry,
  type TaskStallAssessment,
} from './lan-coordination.js';
import {
  DEFAULT_LAN_MODEL_MAP,
  emptyLanTaskLinks,
  extractGithubPullRequestUrls,
  type LanModelActor,
  LanModelConflictError,
  type LanModelDecision,
  type LanModelDecisionCreateInput,
  type LanModelDecisionUpdateInput,
  type LanModelEvidence,
  type LanModelEvidenceCreateInput,
  type LanModelEvidenceResult,
  LanModelForbiddenError,
  type LanModelMap,
  type LanModelMeansResult,
  LanModelNotFoundError,
  type LanModelOutcomeDetail,
  type LanModelProjectSummary,
  type LanModelStoreLike,
  LanModelUnavailableError,
  LanModelValidationError,
  type LanTaskLinks,
  type LanTaskLinksInput,
  normalizeGithubPullRequestUrl,
  PgliteLanModelStore,
  parseLanModelMap,
} from './lan-model.js';
import {
  compareTasksByRank,
  deriveNodeAgents,
  deriveNodeCapabilities,
  isTaskDeferred,
  isTaskOpen,
  isTaskSuitableForNode,
  LAN_TASK_STATUSES,
  normalizeCapabilities,
  rankTasks,
  type TaskMatchContext,
} from './lan-task-queue.js';
import type { MachineCapacitySnapshot } from './machine-coordinator.js';
import { trimChars, trimEndChars } from './trim-chars.js';

export {
  computeLanModelProvenance,
  countLanModelTables,
  createPgliteLanModelStore,
  DEFAULT_LAN_MODEL_MAP,
  extractGithubPullRequestUrls,
  normalizeGithubPullRequestUrl,
  parseLanModelMap,
  parseLanModelMapFlag,
} from './lan-model.js';

// Resolve openssl by absolute path so a caller-supplied PATH cannot
// shadow it when generating the LAN TLS certificate.
const OPENSSL_BIN =
  ['/opt/homebrew/bin/openssl', '/usr/local/bin/openssl', '/usr/bin/openssl'].find((candidate) =>
    existsSync(candidate),
  ) ?? '/usr/bin/openssl';

type LanRole = 'owner' | 'agent-worker';

interface LanProject {
  id: string;
  projectId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  seq: number;
  latestSeq: number;
}

interface LanIntentRecord {
  id: string;
  projectId: string;
  version: number;
  title: string | null;
  content: string | null;
  status: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

interface LanIntentProposal {
  id: string;
  projectId: string;
  status: 'pending_human_approval';
  proposedBy: string;
  nodeId: string;
  agentId: string | null;
  title: string | null;
  content: string | null;
  rationale: string | null;
  proposalKind?: 'intent' | 'high_risk_means';
  targetDecisionId?: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  [key: string]: unknown;
}

interface LanClaimRecord {
  id: string;
  claimId: string;
  projectId: string;
  nodeId: string;
  agentId: string;
  worktree: string;
  branch: string;
  files: string[];
  status: 'active' | 'released';
  version: number;
  ttlMs: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  releasedAt?: string;
}

interface LanClaimConflict {
  claimId: string;
  id: string;
  nodeId: string;
  agentId: string;
  worktree: string;
  branch: string;
  files: string[];
  file: string;
  otherFile: string;
  claimedFile: string;
}

interface LanTaskRecord {
  id: string;
  taskId: string;
  projectId: string;
  title: string;
  description: string | null;
  status: string;
  preferredAgent: CodingAgentId | null;
  assignedAgent: string | null;
  assignedNodeId: string | null;
  resultSummary: string | null;
  intentId: string | null;
  priority: number;
  requiredCapabilities: string[];
  requiredAgent: CodingAgentId | null;
  filesHint: string[];
  claimedAt: string | null;
  completedAt: string | null;
  leaseMs: number | null;
  leaseExpiresAt: string | null;
  stale: boolean;
  execution?: TaskExecutionContext | null;
  lastProgressAt?: string | null;
  progress?: TaskProgressEntry[];
  directives?: TaskDirective[];
  handoffs?: TaskHandoffPacket[];
  pendingHandoff?: TaskHandoffPacket | null;
  failedApproaches?: TaskFailedApproach[];
  ready?: boolean;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

interface LanEvent {
  id: string;
  seq: number;
  projectId: string;
  type: string;
  kind?: string;
  summary?: string;
  paths?: string[];
  symbols?: string[];
  payload?: unknown;
  nodeId?: string;
  role?: LanRole;
  createdAt: string;
}

interface TeamNode {
  nodeId: string;
  id: string;
  nodeName: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  agents: DiscoveredAgent[];
  capabilities?: string[];
  role: LanRole;
  createdAt: string;
  lastSeenAt: string;
  revoked: boolean;
  capacity?: MachineCapacitySnapshot;
}

interface LanHeartbeatInput {
  agents?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  report?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  capacity?: MachineCapacitySnapshot;
  capabilities?: string[] | string;
  cap?: string[] | string;
  [key: string]: unknown;
}

export interface LanHeartbeatOptions {
  capacity?: MachineCapacitySnapshot;
  capabilities?: string[] | string;
  cap?: string[] | string;
}

interface LanHeartbeatResult {
  ok: true;
  serverTime: string;
  latestSeqByProject: Record<string, number>;
  node?: TeamNode;
}

/**
 * A node is stale in the team overview when its last heartbeat/join was
 * more than this long ago (matching the default file-claim TTL window).
 */
const LAN_NODE_STALE_MS = 15 * 60 * 1000;

interface LanTeamOverviewCapacitySummary {
  updatedAt: string;
  hostname: string;
  cpuCount: number;
  loadAvg1m: number;
  freeMemMb: number;
  totalMemMb: number;
  diskFreeGb?: number;
  quiesced: boolean;
  activeSlots: number;
  waitingJobs: number;
  pools: Array<{ pool: string; size: number; active: number; waiting: number }>;
}

interface LanTeamOverviewNode {
  nodeId: string;
  id: string;
  label: string;
  hostname: string;
  nodeName: string;
  name: string;
  role: LanRole;
  lastSeenAt: string;
  stale: boolean;
  online: boolean;
  revoked: boolean;
  agentsCount: number;
  capacity?: LanTeamOverviewCapacitySummary;
}

interface LanTeamOverviewProject {
  projectId: string;
  id: string;
  name: string;
  open: number;
  deferred: number;
  claimed: number;
  expiredLeases: number;
  completed: number;
  failed: number;
  pending: number;
  inProgress: number;
  cancelled: number;
  activeFileClaims: number;
  claimedFilesCount: number;
  latestEventSeq: number;
  latestSeq: number;
  seq: number;
  openProposals: number;
  tasks: {
    open: number;
    deferred: number;
    claimed: number;
    expiredLeases: number;
    completed: number;
    failed: number;
    pending: number;
    inProgress: number;
    cancelled: number;
    total: number;
  };
}

interface LanTeamOverviewTotals {
  open: number;
  deferred: number;
  claimed: number;
  expiredLeases: number;
  completed: number;
  failed: number;
  activeFileClaims: number;
  claimedFilesCount: number;
  openProposals: number;
}

interface LanTeamOverview {
  generatedAt: string;
  nodes: {
    total: number;
    online: number;
    stale: number;
    items: LanTeamOverviewNode[];
  };
  projects: LanTeamOverviewProject[];
  /** Same per-project summaries as `projects`, keyed by projectId. */
  projectsById?: Record<string, LanTeamOverviewProject>;
  totals: LanTeamOverviewTotals;
}

interface LanPollEventsResult {
  projectId: string;
  events: LanEvent[];
  updates: LanEvent[];
  sinceSeq: number;
  latestSeq: number;
  cursor?: number;
  nextSince?: number;
  hasMore?: boolean;
  nextPollMs?: number;
  waitedMs?: number;
}

interface LanPairCreateResult {
  pairingId: string;
  code: string;
  expiresAt: string;
  role: 'agent-worker';
}

interface LanJoinCredentials {
  nodeId: string;
  token: string;
  role: LanRole;
  tlsFingerprint?: string;
  tlsCertPem?: string;
}

interface LanPairExchangeResult extends LanJoinCredentials {
  projects: LanProject[];
  credentials: LanJoinCredentials;
  node: TeamNode;
}

type LanTimeSource = string | Date | number | (() => string | Date | number);

interface LanTeamServerOptions {
  dataDir?: string;
  dataDirectory?: string;
  dir?: string;
  storageDir?: string;
  host?: string;
  port?: number;
  allowLan?: boolean;
  allowNetwork?: boolean;
  lan?: boolean;
  ownerToken?: string;
  token?: string;
  ownerTokenHash?: string;
  seedProjects?: Array<string | { id?: string; projectId?: string; name?: string }>;
  projects?: Array<string | { id?: string; projectId?: string; name?: string }>;
  defaultProjects?: Array<string | { id?: string; projectId?: string; name?: string }>;
  seedDefaultProjects?: boolean;
  maxBodyBytes?: number;
  now?: LanTimeSource;
  /**
   * `true` loads/generates a per-host self-signed certificate in `dataDir`
   * (`lan-tls.key` / `lan-tls.crt`, mode 0o600) and serves HTTPS.
   * An object supplies PEM (or file-path) cert/key material directly.
   */
  tls?: boolean | { cert: string; key: string };
  /**
   * PGLite full-model database directory served through the `/model`
   * routes and the authenticated writable decision/evidence routes. It is
   * the single authoritative writable store, opened only in this server
   * process. Defaults to `<dataDir>/model-db` when that directory
   * exists; without either, model routes report not configured and every
   * other route behaves exactly as before.
   */
  modelDb?: string;
  modelDbDir?: string;
  /** Model-map JSON file (default `<dataDir>/model-map.json` when present). */
  modelMap?: string;
  modelMapPath?: string;
  /** Inject a model store (tests / alternative backends); `null` disables. */
  modelStore?: LanModelStoreLike | null;
}

interface ClaimInput {
  agentId?: string;
  agent?: string;
  worktree?: string;
  branch?: string;
  files?: string[];
  paths?: string[];
  ttlMs?: number;
  [key: string]: unknown;
}

interface UpdateClaimInput extends ClaimInput {
  expectedVersion: number;
}

interface TaskInput {
  title?: string;
  name?: string;
  summary?: string;
  description?: string;
  status?: string;
  intentId?: string | null;
  priority?: number;
  requiredCapabilities?: string[] | string;
  requiredAgent?: CodingAgentId | string | null;
  preferredAgent?: CodingAgentId | string;
  filesHint?: string[] | string;
  assignedAgent?: string;
  assignedNodeId?: string;
  resultSummary?: string;
  expectedVersion?: number;
  [key: string]: unknown;
}

interface UpdateTaskInput {
  status?: string;
  title?: string;
  description?: string;
  intentId?: string | null;
  priority?: number;
  requiredCapabilities?: string[] | string;
  requiredAgent?: CodingAgentId | string | null;
  preferredAgent?: CodingAgentId | string | null;
  filesHint?: string[] | string;
  assignedNodeId?: string | null;
  assignedAgent?: string | null;
  agentId?: string;
  resultSummary?: string | null;
  expectedVersion: number;
  [key: string]: unknown;
}

interface ClaimNextTaskInput {
  agentId?: string;
  agent?: string;
  agents?: string[] | string;
  capabilities?: string[] | string;
  intentId?: string | null;
  minPriority?: number;
  leaseMs?: number;
}

export interface RenewTaskInput {
  leaseMs?: number;
  expectedVersion?: number;
  [key: string]: unknown;
}

interface ReclaimTaskInput {
  agentId?: string;
  agent?: string;
  leaseMs?: number;
  release?: boolean;
  expectedVersion?: number;
  [key: string]: unknown;
}

interface ClaimTaskInput extends ClaimNextTaskInput {
  expectedVersion?: number;
}

interface ClaimNextTaskResult {
  claimed: boolean;
  task: LanTaskRecord | null;
  projectId: string;
  [key: string]: unknown;
}

interface CompleteTaskInput {
  summary?: string;
  resultSummary?: string;
  status?: 'completed' | 'failed';
  expectedVersion?: number;
  [key: string]: unknown;
}

interface ReleaseTaskInput {
  /** What was tried and what stopped it. Required to release a claimed task. */
  reason?: string;
  /** The worker never got to the task, so the reason is no lesson for the next one. */
  notTried?: boolean;
  expectedVersion?: number;
  [key: string]: unknown;
}

interface ListRankedTasksOptions {
  status?: string | readonly string[];
  intentId?: string | null;
  ranked?: boolean;
  suitable?: boolean;
  capabilities?: string[] | string;
  agents?: string[] | string;
  agentId?: string;
  agent?: string;
  minPriority?: number;
  stale?: boolean;
  [key: string]: unknown;
}

interface PublishUpdateInput {
  kind?: string;
  type?: string;
  summary?: string;
  message?: string;
  text?: string;
  paths?: string[];
  files?: string[];
  symbols?: string[];
  payload?: Record<string, unknown>;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

const MAX_TASK_TITLE_LENGTH = 256;
const MAX_TASK_DESCRIPTION_LENGTH = 4000;
const MAX_TASK_INTENT_ID_LENGTH = 128;
const MAX_FAILURE_NOTES = 50;
const MAX_TASK_SUMMARY_LENGTH = 2000;
const MAX_TASK_AGENT_LENGTH = 64;
const MAX_TASK_STATUS_LENGTH = 128;
const VALID_LAN_TASK_STATUS_SET = new Set<string>(LAN_TASK_STATUSES);
const MAX_FILES_HINT_ENTRIES = 64;
const MAX_FILES_HINT_ENTRY_LENGTH = 512;
const MAX_PRIORITY = 1000;
const MAX_QUERY_CAPABILITIES_LENGTH = 1024;
const MAX_QUERY_STATUS_LENGTH = 128;
const MAX_CAPABILITY_INPUT_ENTRIES = 128;
const MAX_CAPABILITY_INPUT_STRING_LENGTH = 2048;
const MAX_CAPABILITY_TOKENS = 32;
const CAPABILITY_TOKEN_PATTERN = /^[a-z0-9._:-]+$/;
const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024;
const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000;
const MAX_CLAIM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_TASK_LEASE_MS = 1800000;
const MIN_TASK_LEASE_MS = 1000;
const MAX_TASK_LEASE_MS = 86400000;
const DEFAULT_PAIRING_TTL_SECONDS = 300;
const MIN_PAIRING_TTL_SECONDS = 30;
const MAX_PAIRING_TTL_SECONDS = 900;
const PAIR_EXCHANGE_RATE_LIMIT = 5;
const PAIR_EXCHANGE_WINDOW_MS = 60_000;
const DEFAULT_SEED_PROJECTS: readonly string[] = ['openclinxr', 'opencloudxr', 'intent-means'];
const CODING_AGENT_IDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'antigravity',
]);
// Keys of a bare MachineCapacitySnapshot passed directly as the heartbeat
// options argument (as opposed to a LanHeartbeatOptions wrapper object).
const MACHINE_CAPACITY_SNAPSHOT_KEYS: ReadonlySet<string> = new Set([
  'updatedAt',
  'hostname',
  'cpuCount',
  'loadAvg1m',
  'freeMemMb',
  'totalMemMb',
  'diskFreeGb',
  'quiesced',
  'activeSlots',
  'waitingJobs',
  'pools',
]);

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  return octets;
}

function isPrivateLanHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === '') {
    return false;
  }
  if (isLoopbackHost(normalized)) {
    return true;
  }
  if (normalized === '0.0.0.0' || normalized === '::') {
    return true;
  }
  // Tolerate bracketed IPv6 literals and an IPv6 zone id (fe80::1%en0).
  const unbracketed =
    normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized;
  const bareHost = unbracketed.split('%')[0] ?? unbracketed;
  if (bareHost === '0.0.0.0' || bareHost === '::' || bareHost === '::1') {
    return true;
  }
  const mappedPrefix = '::ffff:';
  if (bareHost.startsWith(mappedPrefix)) {
    return isPrivateLanHost(bareHost.slice(mappedPrefix.length));
  }
  // Only genuine IP literals can be private LAN hosts. Arbitrary hostnames
  // that merely start with fc/fd/fe80 (e.g. fc-public.example.com) are
  // rejected here via net.isIP().
  const ipKind = isIP(bareHost);
  if (ipKind === 0) {
    return false;
  }
  if (ipKind === 4) {
    const ipv4 = parseIpv4(bareHost);
    if (ipv4 === null) {
      return false;
    }
    const [a, b] = ipv4;
    if (a === undefined || b === undefined) {
      return false;
    }
    if (a === 10) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true;
    }
    if (a === 127) {
      return true;
    }
    return false;
  }
  // IPv6: unique-local fc00::/7, link-local fe80::/10 (loopback and the
  // unspecified address were handled above).
  const firstHextetText = bareHost.startsWith(':') ? '' : (bareHost.split(':')[0] ?? '');
  const firstHextet = firstHextetText === '' ? 0 : Number.parseInt(firstHextetText, 16);
  if (Number.isNaN(firstHextet)) {
    return false;
  }
  if ((firstHextet & 0xfe00) === 0xfc00) {
    return true;
  }
  if ((firstHextet & 0xffc0) === 0xfe80) {
    return true;
  }
  return false;
}

interface LanTlsCertificate {
  keyPath: string;
  certPath: string;
  key: string;
  cert: string;
  fingerprint: string;
  tlsFingerprint: string;
}

interface PinnedHttpsResponse {
  status: number;
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  text: string;
}

/**
 * Normalize a SHA-256 certificate fingerprint to `sha256:<64 lowercase hex>`
 * (no colons). Accepts uppercase hex and optional `sha256:` prefix / colons.
 */
export function normalizeCertFingerprintSha256(input: string): string {
  if (typeof input !== 'string') {
    throw new Error(
      'Invalid TLS certificate fingerprint: expected "sha256:<64 hex>" with 64 hex characters',
    );
  }
  let value = input.trim().toLowerCase();
  if (value.startsWith('sha256:')) {
    value = value.slice('sha256:'.length);
  }
  value = value.replace(/[:\s]/g, '');
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(
      'Invalid TLS certificate fingerprint: expected "sha256:<64 hex>" with 64 hex characters',
    );
  }
  return `sha256:${value}`;
}

/**
 * SHA-256 fingerprint of a certificate, normalized to
 * `sha256:<64 lowercase hex, no colons>`. Accepts PEM text or DER bytes.
 */
export function computeCertFingerprintSha256(pemOrDer: string | Buffer | Uint8Array): string {
  if (typeof pemOrDer === 'string') {
    if (pemOrDer.includes('-----BEGIN')) {
      return normalizeCertFingerprintSha256(
        new X509Certificate(pemOrDer).fingerprint256.replace(/[:\s]/g, ''),
      );
    }
    const digest = createHash('sha256').update(Buffer.from(pemOrDer, 'binary')).digest('hex');
    return `sha256:${digest}`;
  }
  const buffer = Buffer.isBuffer(pemOrDer) ? pemOrDer : Buffer.from(pemOrDer);
  const asText = buffer.toString('utf8');
  if (asText.includes('-----BEGIN')) {
    return normalizeCertFingerprintSha256(
      new X509Certificate(asText).fingerprint256.replace(/[:\s]/g, ''),
    );
  }
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
}

/** Loopback plus this machine's private addresses. */
function certificateHosts(): string[] {
  const hosts = new Set(['IP:127.0.0.1', 'DNS:localhost']);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateLanHost(entry.address)) {
        hosts.add(`IP:${entry.address}`);
      }
    }
  }
  return [...hosts];
}

function chmodQuietFile(target: string, mode: number): void {
  try {
    chmodSync(target, mode);
  } catch {
    // Best-effort hardening for filesystems without POSIX modes.
  }
}

/**
 * Load the per-host TLS certificate in `dataDir` (`lan-tls.key` /
 * `lan-tls.crt`, mode 0o600), generating a self-signed EC P-256 certificate
 * (365 days, SANs for loopback/localhost plus any detected private LAN
 * IPv4 addresses) when either file is missing. OpenSSL is invoked with an
 * argv array (never shell interpolation) and SAN entries are sanitized to
 * strictly valid IPv4 addresses / hostnames first. Existing files are
 * tightened to 0o600 even when reused.
 */
function ensureLanTlsCertificate(dataDir: string): LanTlsCertificate {
  const resolvedDir = path.resolve(dataDir);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(resolvedDir, 'lan-tls.key');
  const certPath = path.join(resolvedDir, 'lan-tls.crt');
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    const san = certificateHosts().join(',');
    try {
      execFileSync(
        OPENSSL_BIN,
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '365',
          '-subj',
          '/CN=intentmeans-lan',
          '-addext',
          `subjectAltName=${san}`,
        ],
        { stdio: 'pipe' },
      );
    } catch (error) {
      const stderr =
        typeof error === 'object' && error !== null && 'stderr' in error
          ? String((error as { stderr?: unknown }).stderr ?? '')
          : '';
      const detail =
        stderr.trim() !== ''
          ? stderr.trim()
          : error instanceof Error
            ? error.message
            : String(error);
      throw new Error(
        `Failed to generate self-signed TLS certificate with openssl in ${resolvedDir}: ${detail}`,
      );
    }
  }
  chmodQuietFile(keyPath, 0o600);
  chmodQuietFile(certPath, 0o600);
  const key = readFileSync(keyPath, 'utf8');
  const cert = readFileSync(certPath, 'utf8');
  const fingerprint = computeCertFingerprintSha256(cert);
  return { keyPath, certPath, key, cert, fingerprint, tlsFingerprint: fingerprint };
}

function fingerprintMismatchError(expected: string, actual: string): Error {
  const error = new Error(
    `TLS certificate fingerprint mismatch: expected ${expected}, server presented ${actual}`,
  ) as Error & { code?: string; tlsFingerprintMismatch?: boolean };
  error.code = 'TLS_FINGERPRINT_MISMATCH';
  error.tlsFingerprintMismatch = true;
  return error;
}

function isFingerprintMismatchError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { code?: unknown; tlsFingerprintMismatch?: unknown; message?: unknown };
  return (
    record.code === 'TLS_FINGERPRINT_MISMATCH' ||
    record.tlsFingerprintMismatch === true ||
    (typeof record.message === 'string' && /fingerprint mismatch/i.test(record.message))
  );
}

type PinnedTlsCertificateInput = string | Buffer | Uint8Array;

interface ResolvedPinnedCert {
  pem: string;
  der: Buffer;
  fingerprint: string;
  digest: Buffer;
}

function derToPem(der: Buffer): string {
  const base64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 64) {
    lines.push(base64.slice(i, i + 64));
  }
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

function isFingerprintLike(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('sha256:')) {
    return true;
  }
  const compact = trimmed.replace(/[:\s]/g, '');
  return /^[0-9a-f]{64}$/.test(compact);
}

function certInputToDer(input: PinnedTlsCertificateInput): Buffer {
  let der: Buffer;
  let x509Source: string | Buffer;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') {
      throw new Error(
        'Invalid TLS certificate: expected a PEM certificate or compact base64url DER certificate',
      );
    }
    if (trimmed.includes('-----BEGIN')) {
      x509Source = trimmed;
      der = Buffer.alloc(0);
    } else if (isFingerprintLike(trimmed)) {
      // Validate the format (so a malformed sha256: pin keeps its precise
      // error), then fail closed: a fingerprint alone can no longer be used
      // to pin a self-signed certificate without disabling verification.
      normalizeCertFingerprintSha256(trimmed);
      throw new Error(
        'Pinned HTTPS requires the pinned TLS certificate (PEM or base64url DER), ' +
          'not only its SHA-256 fingerprint. Pass the certificate itself ' +
          '(--tls-cert <base64url-der> from `pair create`).',
      );
    } else {
      const compact = trimmed.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9_-]+={0,2}$/.test(compact)) {
        throw new Error(
          'Invalid TLS certificate: expected a PEM certificate or compact base64url DER certificate',
        );
      }
      der = Buffer.from(compact, 'base64url');
      x509Source = der;
    }
  } else {
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const asText = buffer.toString('utf8');
    if (asText.includes('-----BEGIN')) {
      x509Source = asText;
      der = Buffer.alloc(0);
    } else {
      der = buffer;
      x509Source = buffer;
    }
  }
  try {
    return new X509Certificate(x509Source).raw;
  } catch (error) {
    throw new Error(
      `Invalid TLS certificate: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function resolvePinnedCert(
  input: PinnedTlsCertificateInput,
  expectedFingerprint?: string | null,
): ResolvedPinnedCert {
  const der = certInputToDer(input);
  const digest = createHash('sha256').update(der).digest();
  const fingerprint = `sha256:${digest.toString('hex')}`;
  if (
    expectedFingerprint !== undefined &&
    expectedFingerprint !== null &&
    expectedFingerprint !== ''
  ) {
    const normalized = normalizeCertFingerprintSha256(expectedFingerprint);
    const expectedBuffer = Buffer.from(normalized.slice('sha256:'.length), 'hex');
    if (expectedBuffer.length !== digest.length || !timingSafeEqual(expectedBuffer, digest)) {
      throw fingerprintMismatchError(normalized, fingerprint);
    }
  }
  return { pem: derToPem(der), der, fingerprint, digest };
}

function resolvePinnedCertArgs(
  first: PinnedTlsCertificateInput,
  second?: PinnedTlsCertificateInput | string | null,
): ResolvedPinnedCert {
  if (second !== undefined && second !== null && second !== '') {
    const firstIsFingerprint = typeof first === 'string' && isFingerprintLike(first);
    const secondIsFingerprint = typeof second === 'string' && isFingerprintLike(second);
    if (firstIsFingerprint && !secondIsFingerprint) {
      return resolvePinnedCert(second as PinnedTlsCertificateInput, first);
    }
    return resolvePinnedCert(first, typeof second === 'string' ? second : undefined);
  }
  return resolvePinnedCert(first);
}

/**
 * Encode a certificate (PEM text or DER bytes) as compact base64url DER
 * (about 450-550 characters for an EC P-256 certificate), suitable for a
 * single copy-pasteable `--tls-cert <base64url-der>` join command. Validates
 * that the material really is an X.509 certificate.
 */
export function encodeCertDerBase64Url(certPem: PinnedTlsCertificateInput): string {
  return certInputToDer(certPem).toString('base64url');
}

/**
 * Decode compact base64url DER (as produced by
 * {@link encodeCertDerBase64Url}) back to canonical PEM text, validating
 * that it really is an X.509 certificate. PEM input is validated and
 * canonicalized the same way.
 */
export function decodeCertDerBase64Url(encoded: string): string {
  if (typeof encoded !== 'string') {
    throw new Error(
      'Invalid TLS certificate: expected a PEM certificate or compact base64url DER certificate',
    );
  }
  return derToPem(certInputToDer(encoded));
}

function createPinnedCheckServerIdentity(resolved: ResolvedPinnedCert) {
  return (_hostname: string, peerCert: PeerCertificate): undefined => {
    const raw =
      peerCert !== null &&
      typeof peerCert === 'object' &&
      Buffer.isBuffer(peerCert.raw) &&
      peerCert.raw.length > 0
        ? peerCert.raw
        : undefined;
    if (raw === undefined) {
      throw fingerprintMismatchError(resolved.fingerprint, 'unknown (no peer certificate)');
    }
    const actual = createHash('sha256').update(raw).digest();
    if (actual.length !== resolved.digest.length || !timingSafeEqual(actual, resolved.digest)) {
      throw fingerprintMismatchError(resolved.fingerprint, `sha256:${actual.toString('hex')}`);
    }
    return undefined;
  };
}

const TLS_CERT_VERIFICATION_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_ALTNAME_MISMATCH',
  'HOSTNAME_MISMATCH',
]);

function isTlsCertificateVerificationError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { code?: unknown; message?: unknown };
  if (typeof record.code === 'string' && TLS_CERT_VERIFICATION_CODES.has(record.code)) {
    return true;
  }
  return (
    typeof record.message === 'string' &&
    /self-signed certificate|unable to verify|certificate has expired|certificate is not yet valid|Hostname\/IP doesn't match|ERR_TLS_CERT/i.test(
      record.message,
    )
  );
}

function mapPinnedTlsError(error: Error, resolved: ResolvedPinnedCert): Error {
  if (isFingerprintMismatchError(error)) {
    return error;
  }
  if (isTlsCertificateVerificationError(error)) {
    // The pinned certificate is the only trust anchor (`ca: [certPem]` with
    // `rejectUnauthorized: true`), so OpenSSL rejecting the peer certificate
    // means the presented certificate is not the pinned one (or it is
    // expired/invalid). Surface that as a fingerprint mismatch — preserving
    // the underlying OpenSSL detail — and never retry it or send HTTP.
    const mapped = fingerprintMismatchError(
      resolved.fingerprint,
      `unknown (certificate rejected by pinned CA: ${error.message})`,
    ) as Error & { cause?: unknown };
    mapped.cause = error;
    return mapped;
  }
  return error;
}

/**
 * An `https.Agent` pinned to an exact self-signed certificate. The TLS
 * handshake runs with `rejectUnauthorized: true` and `ca: [certPem]`, so
 * OpenSSL performs full X.509 chain/signature/validity validation against
 * the pinned certificate as the sole trust anchor, and a
 * `checkServerIdentity` callback additionally requires the peer leaf
 * certificate's SHA-256 DER digest to equal the pinned digest
 * (constant-time) for any hostname/IP. `callback(null, socket)` is only
 * invoked after the handshake succeeds, so Node's HTTP client never writes
 * a single byte of HTTP headers or body (which may carry a bearer token or
 * pairing code) until the server's certificate is verified.
 */
function createPinnedHttpsAgent(
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): HttpsAgent {
  const resolved = resolvePinnedCertArgs(certPemOrDerBase64Url, expectedFingerprint);
  const checkServerIdentity = createPinnedCheckServerIdentity(resolved);

  class PinnedHttpsAgent extends HttpsAgent {
    override createConnection(
      options: HttpsRequestOptions,
      callback?: (err: Error | null, stream: import('node:stream').Duplex) => void,
    ): import('node:stream').Duplex {
      const host = options.host ?? options.hostname ?? '127.0.0.1';
      const port = options.port ?? 443;
      const servername =
        typeof options.servername === 'string' && options.servername !== ''
          ? options.servername
          : isIP(host) === 0
            ? host
            : undefined;
      const sock: TLSSocket = tlsConnect({
        host,
        port: Number(port),
        ...(servername !== undefined ? { servername } : {}),
        ca: [resolved.pem],
        rejectUnauthorized: true,
        checkServerIdentity,
        minVersion: 'TLSv1.2',
      });
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        sock.destroy(error);
        if (callback !== undefined) {
          callback(error, sock);
        }
      };
      sock.once('secureConnect', (): void => {
        if (settled) {
          return;
        }
        const peer = sock.getPeerCertificate(true);
        const raw: Buffer | undefined =
          peer !== null &&
          typeof peer === 'object' &&
          'raw' in peer &&
          Buffer.isBuffer((peer as { raw?: unknown }).raw)
            ? ((peer as { raw: Buffer }).raw as Buffer)
            : undefined;
        if (raw === undefined || raw.length === 0) {
          fail(fingerprintMismatchError(resolved.fingerprint, 'unknown (no peer certificate)'));
          return;
        }
        const actual = createHash('sha256').update(raw).digest();
        if (actual.length !== resolved.digest.length || !timingSafeEqual(actual, resolved.digest)) {
          fail(fingerprintMismatchError(resolved.fingerprint, `sha256:${actual.toString('hex')}`));
          return;
        }
        settled = true;
        if (callback !== undefined) {
          callback(null, sock);
        }
      });
      sock.once('error', (error: Error): void => {
        if (!settled) {
          settled = true;
          const mapped = mapPinnedTlsError(error, resolved);
          if (callback !== undefined) {
            callback(mapped, sock);
          }
        }
      });
      if (callback !== undefined) {
        return undefined as unknown as import('node:stream').Duplex;
      }
      return sock;
    }
  }

  return new PinnedHttpsAgent({
    keepAlive: false,
    ca: [resolved.pem],
    rejectUnauthorized: true,
    checkServerIdentity,
    minVersion: 'TLSv1.2' as never,
  });
}

interface PinnedHttpsRequestOptions extends Omit<HttpsRequestOptions, 'body' | 'createConnection'> {
  body?: string | Buffer | Uint8Array;
}

/**
 * HTTPS request pinned to an exact self-signed certificate (PEM or
 * base64url DER). If `expectedFingerprint` is also supplied, the pinned
 * certificate's SHA-256 fingerprint must match it before any socket is
 * opened. No HTTP bytes are sent unless the TLS handshake verifies under
 * `rejectUnauthorized: true` with the pinned certificate as `ca`.
 */
function pinnedHttpsRequest(
  url: string | URL,
  options: PinnedHttpsRequestOptions,
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): Promise<PinnedHttpsResponse> {
  const resolved = resolvePinnedCertArgs(certPemOrDerBase64Url, expectedFingerprint);
  const agent = createPinnedHttpsAgent(resolved.pem, resolved.fingerprint);
  const parsed = typeof url === 'string' ? new URL(url) : url;
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Pinned HTTPS requires an https:// URL, got "${parsed.protocol}//${parsed.host}"`,
    );
  }
  const { body, ...requestOptions } = options;
  // Send a Content-Length for bodies (as global fetch does) instead of
  // chunked transfer-encoding: Node's HTTP parser rejects chunked bodies
  // on DELETE requests (used by claim release) with an empty 400.
  if (body !== undefined) {
    const byteLength = Buffer.isBuffer(body)
      ? body.length
      : body instanceof Uint8Array
        ? body.byteLength
        : Buffer.byteLength(body);
    const existingHeaders = requestOptions.headers;
    let hasContentLength = false;
    if (Array.isArray(existingHeaders)) {
      hasContentLength = existingHeaders.some(
        (entry, index) => index % 2 === 0 && entry.toLowerCase() === 'content-length',
      );
    } else if (existingHeaders !== undefined && typeof existingHeaders === 'object') {
      hasContentLength = Object.keys(existingHeaders).some(
        (key) => key.toLowerCase() === 'content-length',
      );
    }
    if (!hasContentLength) {
      if (Array.isArray(existingHeaders)) {
        requestOptions.headers = [...existingHeaders, 'content-length', String(byteLength)];
      } else {
        requestOptions.headers = {
          ...(existingHeaders as Record<string, string> | undefined),
          'content-length': String(byteLength),
        };
      }
    }
  }
  return new Promise<PinnedHttpsResponse>((resolve, reject) => {
    let settled = false;
    const finishResolve = (value: PinnedHttpsResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };
    const req = httpsRequest(
      {
        ...requestOptions,
        protocol: 'https:',
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port === '' ? 443 : Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        agent,
        ca: [resolved.pem],
        rejectUnauthorized: true,
        checkServerIdentity: createPinnedCheckServerIdentity(resolved),
        minVersion: 'TLSv1.2',
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        });
        res.on('error', finishReject);
        res.on('aborted', () => {
          finishReject(new Error('Pinned HTTPS response aborted before completion'));
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finishResolve({
            status: res.statusCode ?? 0,
            statusCode: res.statusCode ?? 0,
            headers: { ...res.headers },
            body: text,
            text,
          });
        });
      },
    );
    req.setTimeout(requestOptions.timeout ?? 30_000, () => {
      req.destroy(new Error('Pinned HTTPS request timed out'));
    });
    req.on('error', finishReject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function requestInitBodyToBuffer(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(body));
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8');
  }
  throw new Error('pinnedFetch only supports string/Buffer/Uint8Array request bodies');
}

function requestInitHeadersToRecord(
  headers: RequestInit['headers'],
): Record<string, string> | undefined {
  if (headers === undefined || headers === null) {
    return undefined;
  }
  const record: Record<string, string> = {};
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      record[key] = value;
    }
    return record;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, string>)) {
      record[key] = value;
    }
    return record;
  }
  return undefined;
}

export function pinnedFetch(
  input: string | URL,
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): Promise<Response>;
export function pinnedFetch(
  input: string | URL,
  init: RequestInit | undefined,
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): Promise<Response>;
export async function pinnedFetch(
  input: string | URL,
  initOrCert?: RequestInit | PinnedTlsCertificateInput,
  maybeCertOrFingerprint?: PinnedTlsCertificateInput | string,
  maybeFingerprint?: string,
): Promise<Response> {
  let init: RequestInit | undefined;
  let certInput: PinnedTlsCertificateInput;
  let expectedFingerprint: string | undefined;
  if (
    typeof initOrCert === 'string' ||
    Buffer.isBuffer(initOrCert) ||
    initOrCert instanceof Uint8Array
  ) {
    init = undefined;
    certInput = initOrCert;
    expectedFingerprint =
      typeof maybeCertOrFingerprint === 'string' ? maybeCertOrFingerprint : undefined;
    if (
      maybeCertOrFingerprint !== undefined &&
      !(typeof certInput === 'string' && isFingerprintLike(certInput)) &&
      typeof maybeCertOrFingerprint !== 'string'
    ) {
      throw new Error('pinnedFetch requires a pinned TLS certificate (PEM or base64url DER)');
    }
  } else {
    init = initOrCert;
    if (maybeCertOrFingerprint === undefined) {
      throw new Error(
        'pinnedFetch requires a pinned TLS certificate (PEM or base64url DER); ' +
          'a SHA-256 fingerprint alone is not sufficient',
      );
    }
    certInput = maybeCertOrFingerprint;
    expectedFingerprint = maybeFingerprint;
  }
  const resolved = resolvePinnedCertArgs(certInput, expectedFingerprint);
  const method = (init?.method ?? 'GET').toUpperCase();
  const bodyBuffer = requestInitBodyToBuffer(init?.body);
  const headers = requestInitHeadersToRecord(init?.headers);
  const result = await pinnedHttpsRequest(
    input,
    {
      method,
      ...(headers !== undefined ? { headers } : {}),
      ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
    },
    resolved.pem,
    resolved.fingerprint,
  );
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(result.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        responseHeaders.append(key, entry);
      }
    } else {
      responseHeaders.set(key, value);
    }
  }
  const hasBody =
    result.body !== '' && result.status !== 204 && result.status !== 205 && result.status !== 304;
  return new Response(hasBody ? result.body : null, {
    status: result.statusCode,
    headers: responseHeaders,
  });
}

/**
 * A `fetch`-compatible function pinned to an exact certificate (PEM or
 * base64url DER). If `expectedFingerprint` is also supplied, the
 * certificate's SHA-256 fingerprint must match it eagerly, before any
 * socket is opened.
 */
function createPinnedFetch(
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): FetchFn {
  const resolved = resolvePinnedCertArgs(certPemOrDerBase64Url, expectedFingerprint);
  return (input, init) => pinnedFetch(input, init, resolved.pem, resolved.fingerprint);
}

class HttpError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;

  constructor(status: number, payload: Record<string, unknown>) {
    super(typeof payload.message === 'string' ? payload.message : `HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.payload = payload;
  }
}

class LanTeamError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly code: string | undefined;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'LanTeamError';
    this.status = status;
    this.body = body;
    this.code =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? typeof (body as Record<string, unknown>).error === 'string'
          ? ((body as Record<string, unknown>).error as string)
          : undefined
        : undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bodyRecord(value: unknown): Record<string, unknown> {
  if (isRecord(value)) {
    return value;
  }
  if (value === null || value === undefined) {
    return {};
  }
  throw new HttpError(400, {
    error: 'VALIDATION_ERROR',
    message: 'Request body must be a JSON object',
  });
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return undefined;
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function parsePositiveSafeInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[0-9]+$/.test(trimmed)) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function cloneJson<T>(value: T): T {
  if (value === undefined) {
    return value;
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    // Fail closed: never hand back the original (possibly circular or
    // otherwise non-serializable) value to be stored in durable state.
    throw new Error('Value is not JSON-serializable');
  }
  if (serialized === undefined) {
    throw new Error('Value is not JSON-serializable');
  }
  return JSON.parse(serialized) as T;
}

const MAX_JSON_DEPTH = 32;

function exceedsJsonDepth(value: unknown, limit: number): boolean {
  // Iterative walk so adversarial nesting cannot overflow the call stack.
  const stack: Array<{ entry: unknown; depth: number }> = [
    { entry: value, depth: typeof value === 'object' && value !== null ? 1 : 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    if (current.depth > limit) {
      return true;
    }
    if (typeof current.entry !== 'object' || current.entry === null) {
      continue;
    }
    const children: unknown[] = Array.isArray(current.entry)
      ? current.entry
      : Object.values(current.entry);
    for (const child of children) {
      if (typeof child === 'object' && child !== null) {
        stack.push({ entry: child, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

function normalizeRepoFile(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const unified = value.trim().replace(/\\/g, '/');
  if (unified === '' || unified.startsWith('/')) {
    return null;
  }
  const segments = unified.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.some((segment) => segment === '..')) {
    return null;
  }
  return segments.join('/');
}

function normalizeFilesStrict(value: unknown, field: string): string[] {
  const raw: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const normalized = normalizeRepoFile(entry);
    if (normalized === null) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: `Invalid ${field}: expected repo-relative file paths`,
      });
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function normalizeFilesTolerant(value: unknown): string[] {
  const raw: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const result: string[] = [];
  for (const entry of raw) {
    const normalized = normalizeRepoFile(entry);
    if (normalized !== null && !result.includes(normalized)) {
      result.push(normalized);
    }
  }
  return result;
}

function filesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function slugifyProjectId(raw: string): string {
  const safe = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  return trimChars(trimChars(safe, '-').replace(/\.\./g, '.').slice(0, 64), '-');
}

function projectIdFromInput(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw) && !raw.includes('..')) {
    return raw;
  }
  const slug = slugifyProjectId(raw);
  return slug === '' ? null : slug;
}

function clampPairingTtlSeconds(body: Record<string, unknown>): number {
  let seconds = numberField(body, [
    'ttlSeconds',
    'expiresInSeconds',
    'ttlSec',
    'pairingTtlSeconds',
    'ttl',
    'expiresIn',
  ]);
  if (seconds === undefined) {
    const ttlMs = numberField(body, ['ttlMs', 'expiresInMs', 'pairingTtlMs']);
    if (ttlMs !== undefined) {
      seconds = ttlMs / 1000;
    }
  }
  if (seconds === undefined || !Number.isFinite(seconds)) {
    seconds = DEFAULT_PAIRING_TTL_SECONDS;
  }
  return Math.min(MAX_PAIRING_TTL_SECONDS, Math.max(MIN_PAIRING_TTL_SECONDS, Math.round(seconds)));
}

const UPDATE_KIND_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_UPDATE_KIND_PREFIXES = ['intent_', 'claim_', 'task_', 'project_', 'node_'] as const;
const SAFE_PLATFORM_ARCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function assertSafePlatformArchToken(value: string | undefined, field: string): void {
  if (value !== undefined && !SAFE_PLATFORM_ARCH_PATTERN.test(value)) {
    throw new HttpError(400, {
      error: 'VALIDATION_ERROR',
      message: `${field} must be a short token (letters, digits, '.', '_' or '-' up to 32 characters)`,
    });
  }
}

function rawStringFieldValues(record: Record<string, unknown>, keys: readonly string[]): string[] {
  const values: string[] = [];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      values.push(value);
    }
  }
  return values;
}

function assertValidClientUpdateKind(candidate: string): void {
  if (!UPDATE_KIND_PATTERN.test(candidate)) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'kind is invalid',
    });
  }
  const normalized = candidate.replace(/-/g, '_');
  if (RESERVED_UPDATE_KIND_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'kind uses a reserved prefix',
    });
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function randomHex(byteCount: number): string {
  return randomBytes(byteCount).toString('hex');
}

function timeToMs(value: LanTimeSource | undefined): number {
  try {
    const resolved = typeof value === 'function' ? value() : value;
    if (resolved instanceof Date) {
      const ms = resolved.getTime();
      return Number.isNaN(ms) ? Date.now() : ms;
    }
    if (typeof resolved === 'number' && Number.isFinite(resolved)) {
      return resolved;
    }
    if (typeof resolved === 'string' && resolved.trim() !== '') {
      const ms = Date.parse(resolved);
      return Number.isNaN(ms) ? Date.now() : ms;
    }
  } catch {
    // Fall through to wall-clock time.
  }
  return Date.now();
}

function extractAgentList(input: unknown): DiscoveredAgent[] {
  if (Array.isArray(input)) {
    return input
      .filter((entry) => isRecord(entry))
      .map((entry) => cloneJson(entry) as unknown as DiscoveredAgent);
  }
  if (isRecord(input)) {
    if (Array.isArray(input.agents)) {
      return extractAgentList(input.agents);
    }
    if (typeof input.id === 'string') {
      return [cloneJson(input) as unknown as DiscoveredAgent];
    }
  }
  return [];
}

function capacityNumberField(
  record: Record<string, unknown>,
  key: string,
  fallback: number,
): number {
  const value = record[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: `capacity.${key} must be a finite number`,
    });
  }
  return value;
}

function capacityStringField(
  record: Record<string, unknown>,
  key: string,
  fallback: string,
): string {
  const value = record[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: `capacity.${key} must be a string`,
    });
  }
  return value;
}

function sanitizeCapacitySnapshot(input: unknown, fallbackTime: string): MachineCapacitySnapshot {
  if (!isRecord(input)) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'capacity must be a plain object',
    });
  }
  try {
    assertNoSecretsInReport(input);
  } catch {
    throw new HttpError(400, {
      error: 'SECRET_DETECTED',
      message: 'Capacity snapshot contains a forbidden secret pattern',
    });
  }
  const quiesced = input.quiesced;
  if (quiesced !== undefined && typeof quiesced !== 'boolean') {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'capacity.quiesced must be a boolean',
    });
  }
  let pools: MachineCapacitySnapshot['pools'] = [];
  if (input.pools !== undefined) {
    if (!Array.isArray(input.pools)) {
      throw new HttpError(400, {
        error: 'BAD_REQUEST',
        message: 'capacity.pools must be an array',
      });
    }
    pools = input.pools.map((entry, index) => {
      if (!isRecord(entry)) {
        throw new HttpError(400, {
          error: 'BAD_REQUEST',
          message: `capacity.pools[${index}] must be a plain object`,
        });
      }
      return {
        pool: capacityStringField(entry, 'pool', ''),
        size: capacityNumberField(entry, 'size', 0),
        active: capacityNumberField(entry, 'active', 0),
        waiting: capacityNumberField(entry, 'waiting', 0),
      };
    });
  }
  const snapshot: MachineCapacitySnapshot = {
    updatedAt: capacityStringField(input, 'updatedAt', fallbackTime),
    hostname: capacityStringField(input, 'hostname', ''),
    cpuCount: capacityNumberField(input, 'cpuCount', 0),
    loadAvg1m: capacityNumberField(input, 'loadAvg1m', 0),
    freeMemMb: capacityNumberField(input, 'freeMemMb', 0),
    totalMemMb: capacityNumberField(input, 'totalMemMb', 0),
    quiesced: quiesced ?? false,
    activeSlots: capacityNumberField(input, 'activeSlots', 0),
    waitingJobs: capacityNumberField(input, 'waitingJobs', 0),
    pools,
  };
  if (input.diskFreeGb !== undefined) {
    snapshot.diskFreeGb = capacityNumberField(input, 'diskFreeGb', 0);
  }
  return snapshot;
}

interface PairingRecord {
  pairingId: string;
  codeHash: string;
  role: 'agent-worker';
  createdAt: string;
  expiresAt: string;
  expiresAtMs: number;
  usedAt: string | null;
}

interface InternalNode {
  nodeId: string;
  nodeName: string;
  hostname: string;
  platform: string;
  arch: string;
  agents: DiscoveredAgent[];
  capabilities?: string[];
  role: LanRole;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
  revoked: boolean;
  capacity?: MachineCapacitySnapshot;
}

interface InternalProject {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  intent: LanIntentRecord | null;
  proposals: LanIntentProposal[];
  claims: LanClaimRecord[];
  tasks: LanTaskRecord[];
  events: LanEvent[];
  seq: number;
}

interface PersistedState {
  version: 1;
  ownerTokenHash: string | null;
  projects: InternalProject[];
  pairings: PairingRecord[];
  nodes: InternalNode[];
}

interface Principal {
  role: LanRole;
  nodeId: string;
}

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  segments: string[];
  method: string;
}

/** Matches any single path segment, such as a task id. */
const ANY_SEGMENT = null;

/** One route under `/api/lan/projects/:projectId`; `path` is what follows the project id. */
interface ProjectRoute {
  methods: readonly string[];
  path: readonly (string | typeof ANY_SEGMENT)[];
  run: (
    server: LanTeamServer,
    ctx: RequestContext,
    projectId: string,
    tail: string[],
  ) => void | Promise<void>;
}

function projectRouteMatches(route: ProjectRoute, method: string, tail: string[]): boolean {
  return (
    route.path.length === tail.length &&
    route.methods.includes(method) &&
    route.path.every((part, index) => part === ANY_SEGMENT || part === tail[index])
  );
}

/** Parsed query string of the task list route; text filters stay raw (null when absent). */
interface TaskListQuery {
  ranked: boolean;
  suitable: boolean;
  staleOnly: boolean;
  unlinkedOnly: boolean;
  stalledOnly: boolean;
  unackedOnly: boolean;
  noProgressMs: string | null;
  unackedMs: string | null;
  status: string | null;
  intentId: string | null;
  minPriority: number | undefined;
  capabilities: string | null;
  agents: string | null;
}

function parseMinPriorityParam(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < -MAX_PRIORITY || parsed > MAX_PRIORITY) {
    throw new HttpError(400, {
      error: 'VALIDATION_ERROR',
      message: 'minPriority must be an integer between -1000 and 1000',
    });
  }
  return parsed;
}

/** Parsed query string of the event poll route. */
interface EventQuery {
  sinceSeq: number;
  waitMs: number;
  /** null when the caller sent no limit: return everything that matches. */
  limit: number | null;
  taskIds: Set<string>;
  kinds: Set<string>;
  excludeNodeIds: Set<string>;
  excludeAgents: Set<string>;
}

interface CollectedEvents {
  selected: LanEvent[];
  hasMore: boolean;
  nextSince: number;
}

/** Comma-separated values of every listed query key, trimmed, without blanks. */
function queryListValues(params: URLSearchParams, keys: readonly string[]): string[] {
  return keys
    .flatMap((key) => params.getAll(key))
    .flatMap((value) => value.split(','))
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

function parseSinceSeqParam(params: URLSearchParams): number {
  const raw = params.get('sinceSeq') ?? params.get('since') ?? params.get('cursor') ?? '0';
  const sinceSeq = Number(raw);
  if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
    throw new HttpError(400, {
      error: 'VALIDATION_ERROR',
      message: 'sinceSeq must be a non-negative integer',
    });
  }
  return sinceSeq;
}

function parseEventLimitParam(limitParam: string | null): number | null {
  if (limitParam === null) {
    return null;
  }
  const limitRaw = Number(limitParam);
  return Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : 200;
}

function parseEventQuery(params: URLSearchParams, principal: Principal): EventQuery {
  const sinceSeq = parseSinceSeqParam(params);
  const waitMsRaw = Number(params.get('waitMs') ?? '0');
  const waitMs =
    Number.isFinite(waitMsRaw) && waitMsRaw > 0 ? Math.min(Math.floor(waitMsRaw), 20000) : 0;
  const limit = parseEventLimitParam(params.get('limit'));
  const taskIds = new Set(queryListValues(params, ['taskId', 'taskIds', 'task']));
  if (taskIds.size > 16) {
    throw new HttpError(400, {
      error: 'VALIDATION_ERROR',
      message: 'taskId filter supports at most 16 task ids',
    });
  }
  const kinds = new Set(
    queryListValues(params, ['kind', 'kinds', 'type', 'types', 'eventType']).map((kind) =>
      kind.toLowerCase(),
    ),
  );
  const excludeSelf = ['1', 'true', 'yes'].includes(
    (params.get('excludeSelf') ?? '').toLowerCase(),
  );
  const excludeNodeIds = new Set(
    queryListValues(params, ['excludeNodeId', 'excludeNodeIds']).map((nodeId) =>
      nodeId === 'self' ? principal.nodeId : nodeId,
    ),
  );
  // excludeSelf excludes by agent identity, NOT by node. Coordinator and workers
  // often share one node; node-level exclusion would hide coordinator directives.
  // Use excludeNodeId explicitly when node-level exclusion is truly wanted.
  const excludeAgents = new Set(
    queryListValues(params, ['excludeAgent', 'excludeAgents', 'selfAgent']),
  );
  if (excludeSelf) {
    const selfAgent = (params.get('selfAgent') ?? '').trim();
    if (selfAgent) excludeAgents.add(selfAgent);
    // no nodeId exclusion: same node may host coordinator + worker
  }
  return { sinceSeq, waitMs, limit, taskIds, kinds, excludeNodeIds, excludeAgents };
}

function eventTaskId(event: LanEvent): string | null {
  const payload = isRecord(event.payload) ? event.payload : null;
  const candidates = [
    payload?.taskId,
    payload?.task_id,
    payload?.id,
    isRecord(payload?.task) ? payload.task.id : undefined,
    isRecord(payload?.task) ? payload.task.taskId : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

function eventAgentNames(event: LanEvent): string[] {
  const payload = isRecord(event.payload) ? event.payload : null;
  const out: string[] = [];
  const candidates = [
    payload?.agent,
    payload?.agentId,
    payload?.assignedAgent,
    payload?.issuedBy,
    payload?.acknowledgedBy,
    payload?.acceptedBy,
    payload?.fromAgent,
    payload?.toAgent,
    payload?.createdBy,
    isRecord(payload?.task) ? payload.task.assignedAgent : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) out.push(c.trim());
  }
  return out;
}

/** True when kind filter `f` names a group of event types that includes this one. */
function inEventKindGroup(f: string, type: string, kind: string): boolean {
  switch (f) {
    case 'directive':
      return type.startsWith('task_directive');
    case 'progress':
      return type === 'task_progress';
    case 'handoff':
      return type.startsWith('task_handoff');
    case 'task_lifecycle':
    case 'task':
      return type.startsWith('task_');
    case 'update':
      return type === 'update' || ['update', 'progress', 'milestone', 'note'].includes(kind);
    case 'claim':
      return type.includes('claim');
    default:
      return false;
  }
}

function eventMatchesKinds(event: LanEvent, kinds: Set<string>): boolean {
  if (kinds.size === 0) return true;
  const type = String(event.type ?? '').toLowerCase();
  const kind = typeof event.kind === 'string' ? event.kind.toLowerCase() : '';
  for (const f of kinds) {
    if (f === type || f === kind) return true;
    if (inEventKindGroup(f, type, kind)) return true;
    if (type.includes(f) || kind.includes(f)) return true;
  }
  return false;
}

function eventMatchesQuery(event: LanEvent, query: EventQuery): boolean {
  const { excludeNodeIds, excludeAgents, taskIds } = query;
  if (event.seq <= query.sinceSeq) return false;
  if (
    excludeNodeIds.size > 0 &&
    typeof event.nodeId === 'string' &&
    excludeNodeIds.has(event.nodeId)
  )
    return false;
  if (excludeAgents.size > 0) {
    const agents = eventAgentNames(event);
    if (agents.some((a) => excludeAgents.has(a))) return false;
  }
  if (taskIds.size > 0) {
    const tid = eventTaskId(event);
    if (!tid || !taskIds.has(tid)) return false;
  }
  return eventMatchesKinds(event, query.kinds);
}

function hasMatchingEventAfter(events: LanEvent[], seq: number, query: EventQuery): boolean {
  return events.some((event) => event.seq > seq && eventMatchesQuery(event, query));
}

function collectProjectEvents(project: InternalProject, query: EventQuery): CollectedEvents {
  const { sinceSeq } = query;
  const selected: LanEvent[] = [];
  let scannedMaxSeq = sinceSeq;
  let hasMore = false;
  const cap = query.limit ?? Number.POSITIVE_INFINITY;
  for (const event of project.events) {
    if (event.seq <= sinceSeq) continue;
    scannedMaxSeq = Math.max(scannedMaxSeq, event.seq);
    if (!eventMatchesQuery(event, query)) continue;
    if (selected.length >= cap) {
      hasMore = true;
      // do not advance past unseen matching events
      scannedMaxSeq = Math.max(sinceSeq, selected[selected.length - 1]?.seq ?? sinceSeq);
      break;
    }
    selected.push(event);
  }
  const lastSelected = selected[selected.length - 1]?.seq ?? sinceSeq;
  // If we returned some but there may be more matching after last selected, detect hasMore.
  if (!hasMore && selected.length > 0 && Number.isFinite(cap)) {
    hasMore = hasMatchingEventAfter(project.events, lastSelected, query);
  }
  // When no matching events are returned, advance cursor past filtered rows we scanned
  // ONLY when we scanned to the end of available events (no hasMore) - this avoids re-scanning
  // filtered rows forever while preserving exclusive cursor semantics.
  // When limit was omitted (legacy), return all matching events and report hasMore=false.
  let nextSince = project.seq;
  if (selected.length > 0) {
    nextSince = lastSelected;
  } else if (hasMore) {
    nextSince = scannedMaxSeq;
  }
  return { selected, hasMore, nextSince };
}

function suggestedPollDelayMs(collected: CollectedEvents, waited: boolean): number {
  if (collected.hasMore || collected.selected.length > 0) {
    return 1000;
  }
  return waited ? 0 : 15000;
}

class LanTeamServer {
  readonly server: Server;
  readonly dataDir: string;
  readonly host: string;
  readonly ownerTokenPath: string;
  readonly protocol: 'https' | 'http';
  readonly tlsFingerprint: string | null;
  readonly tlsCertPem: string | null;
  readonly tlsCertPath: string | null;
  readonly tlsKeyPath: string | null;
  private readonly requestedPort: number;
  private boundHost: string;
  private boundPort: number;
  private readonly maxBodyBytes: number;
  private readonly timeSource: LanTimeSource | undefined;
  private readonly allowLanEnabled: boolean;
  private state: PersistedState;
  private readonly pairExchangeAttempts = new Map<string, number[]>();
  readonly modelDbDir: string | null;
  private readonly modelStore: LanModelStoreLike | null;
  private modelLinkRecords: Record<string, LanTaskLinks>;
  private readonly agentDm: LanAgentDmStore;

  // Long-poll waiters for project events (notify on append).
  private readonly eventWaiters = new Set<() => void>();
  private notifyEventWaiters(): void {
    for (const wake of Array.from(this.eventWaiters)) {
      try {
        wake();
      } catch {
        /* ignore */
      }
    }
  }

  private waitForProjectEvent(timeoutMs: number, req?: IncomingMessage): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.eventWaiters.delete(finish);
        if (req) {
          req.off?.('close', finish);
          req.off?.('aborted', finish);
        }
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      (timer as unknown as { unref?: () => void }).unref?.();
      if (req) {
        const closed =
          (req as unknown as { destroyed?: boolean; aborted?: boolean }).destroyed === true ||
          (req as unknown as { aborted?: boolean }).aborted === true;
        if (closed) {
          finish();
          return;
        }
        req.on?.('close', finish);
        req.on?.('aborted', finish);
      }
      this.eventWaiters.add(finish);
    });
  }

  constructor(options: LanTeamServerOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.boundHost = this.host;
    this.boundPort = this.requestedPort;
    this.maxBodyBytes =
      typeof options.maxBodyBytes === 'number' &&
      Number.isInteger(options.maxBodyBytes) &&
      options.maxBodyBytes > 0
        ? options.maxBodyBytes
        : DEFAULT_BODY_LIMIT_BYTES;
    this.timeSource = options.now;
    this.allowLanEnabled =
      options.allowLan === true || options.allowNetwork === true || options.lan === true;
    this.assertBindAllowed(this.host);

    const requestedDataDir =
      options.dataDir ?? options.dataDirectory ?? options.dir ?? options.storageDir;
    this.dataDir =
      requestedDataDir !== undefined && requestedDataDir.trim() !== ''
        ? path.resolve(requestedDataDir)
        : mkdtempSync(path.join(tmpdir(), 'intentmeans-lan-team-'));
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.ownerTokenPath = path.join(this.dataDir, 'owner-token.txt');
    // Tighten any pre-existing state files/directory created by an older,
    // looser build before they are read or appended to.
    this.chmodQuiet(this.dataDir, 0o700);
    if (existsSync(this.statePath())) {
      this.chmodQuiet(this.statePath(), 0o600);
    }
    if (existsSync(this.eventsPath())) {
      this.chmodQuiet(this.eventsPath(), 0o600);
    }
    if (existsSync(this.ownerTokenPath)) {
      this.chmodQuiet(this.ownerTokenPath, 0o600);
    }

    // Resolve TLS material before creating the HTTP(S) server. With
    // `tls: true` the per-host certificate in dataDir is loaded/generated
    // (and any existing lan-tls.key/lan-tls.crt tightened to 0o600).
    let tlsMaterial: { cert: string; key: string } | null = null;
    let resolvedCertPath: string | null = null;
    let resolvedKeyPath: string | null = null;
    if (options.tls === true) {
      const generated = ensureLanTlsCertificate(this.dataDir);
      tlsMaterial = { cert: generated.cert, key: generated.key };
      resolvedCertPath = generated.certPath;
      resolvedKeyPath = generated.keyPath;
    } else if (
      options.tls !== undefined &&
      options.tls !== false &&
      typeof options.tls === 'object'
    ) {
      const resolvePem = (value: string): { pem: string; filePath: string | null } => {
        if (value.includes('-----BEGIN')) {
          return { pem: value, filePath: null };
        }
        const filePath = path.resolve(value);
        return { pem: readFileSync(filePath, 'utf8'), filePath };
      };
      const certResolved = resolvePem(options.tls.cert);
      const keyResolved = resolvePem(options.tls.key);
      if (certResolved.filePath !== null) {
        this.chmodQuiet(certResolved.filePath, 0o600);
        resolvedCertPath = certResolved.filePath;
      }
      if (keyResolved.filePath !== null) {
        this.chmodQuiet(keyResolved.filePath, 0o600);
        resolvedKeyPath = keyResolved.filePath;
      }
      tlsMaterial = { cert: certResolved.pem, key: keyResolved.pem };
    }
    this.protocol = tlsMaterial !== null ? 'https' : 'http';
    this.tlsFingerprint =
      tlsMaterial !== null ? computeCertFingerprintSha256(tlsMaterial.cert) : null;
    this.tlsCertPem = tlsMaterial !== null ? tlsMaterial.cert : null;
    this.tlsCertPath = resolvedCertPath;
    this.tlsKeyPath = resolvedKeyPath;

    const loaded = this.loadState();
    this.state = loaded.state;

    // Full-model store (optional, read-only): an injected store wins;
    // otherwise `<dataDir>/model-db` (or an explicit --model-db dir) is
    // opened lazily on the first model request. Absent both, model routes
    // report not-configured and all existing routes are unchanged.
    this.modelLinkRecords = this.loadModelLinks();
    if (options.modelStore !== undefined) {
      this.modelStore = options.modelStore;
      this.modelDbDir = null;
    } else {
      const explicitDir = options.modelDb ?? options.modelDbDir;
      const defaultDir = path.join(this.dataDir, 'model-db');
      const resolvedDir =
        explicitDir !== undefined && explicitDir.trim() !== ''
          ? path.resolve(explicitDir)
          : existsSync(defaultDir)
            ? defaultDir
            : null;
      this.modelDbDir = resolvedDir;
      this.modelStore =
        resolvedDir !== null
          ? new PgliteLanModelStore(resolvedDir, this.loadModelMap(options))
          : null;
    }
    // Persistent agent identities + private DMs. Load eagerly so a corrupt store
    // fails loudly at startup (never silently overwritten by later writes).
    this.agentDm = new LanAgentDmStore(this.dataDir);
    const ownerChanged = this.ensureOwnerToken(options);
    if (ownerChanged || loaded.missing) {
      this.persistState();
    }

    const seeded = this.seedProjects(options);
    if (seeded) {
      this.persistState();
    }

    const requestHandler = (req: IncomingMessage, res: ServerResponse): void => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: 'INTERNAL_ERROR',
            message: 'Internal server error',
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    };
    this.server =
      tlsMaterial !== null
        ? (createHttpsServer(
            { cert: tlsMaterial.cert, key: tlsMaterial.key, minVersion: 'TLSv1.2' },
            requestHandler,
          ) as unknown as Server)
        : createServer(requestHandler);
  }

  get port(): number {
    const address = this.server.address();
    if (address !== null && typeof address === 'object') {
      return address.port;
    }
    return this.boundPort;
  }

  get url(): string {
    const hostForUrl =
      this.boundHost === '0.0.0.0' || this.boundHost === '::' ? '127.0.0.1' : this.boundHost;
    const rendered = hostForUrl.includes(':') ? `[${hostForUrl}]` : hostForUrl;
    return `${this.protocol}://${rendered}:${this.port}`;
  }

  address(): { host: string; port: number; url: string } {
    return { host: this.boundHost, port: this.port, url: this.url };
  }

  listen(...args: unknown[]): Promise<{ host: string; port: number; url: string }> {
    let port = this.requestedPort;
    let host = this.host;
    let callback: (() => void) | undefined;
    for (const arg of args) {
      if (typeof arg === 'number') {
        port = arg;
      } else if (typeof arg === 'string') {
        host = arg;
      } else if (typeof arg === 'function') {
        callback = arg as () => void;
      }
    }
    // Enforce the bind guard here as well as in the constructor so a
    // listen(port, host) override cannot bypass it.
    try {
      this.assertBindAllowed(host);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    if (this.server.listening) {
      callback?.();
      return Promise.resolve(this.address());
    }
    this.boundHost = host;
    this.boundPort = port;
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off('error', onError);
        callback?.();
        resolve(this.address());
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, host);
    });
  }

  start(): Promise<{ host: string; port: number; url: string }> {
    return this.listen();
  }

  async close(): Promise<void> {
    try {
      this.server.closeAllConnections();
    } catch {
      // Older runtimes may not expose closeAllConnections.
    }
    // Release long-poll DM inbox waiters so shutdown/tests don't hang.
    try {
      this.agentDm.close();
    } catch {
      // best effort
    }
    // Close the read-only model copy (if opened) so another server process
    // may open the same LAN data dir afterwards (restart / rehearsal).
    if (this.modelStore !== null) {
      await this.modelStore.close().catch(() => undefined);
    }
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error?: Error) => {
        if (error !== undefined) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }
  private nowMs(): number {
    return timeToMs(this.timeSource);
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private assertBindAllowed(host: string): void {
    if (isLoopbackHost(host)) {
      return;
    }
    if (!isPrivateLanHost(host)) {
      throw new Error(
        `Refusing to bind LAN team server to non-private host "${host}". ` +
          'Only loopback or RFC1918/link-local/ULA private addresses may be bound.',
      );
    }
    if (!this.allowLanEnabled) {
      throw new Error(
        `Refusing to bind LAN team server to non-loopback host "${host}" without allowLan: true.`,
      );
    }
  }

  private chmodQuiet(target: string, mode: number): void {
    try {
      chmodSync(target, mode);
    } catch {
      // Best-effort hardening for filesystems without POSIX modes.
    }
  }

  private statePath(): string {
    return path.join(this.dataDir, 'lan-state.json');
  }

  private eventsPath(): string {
    return path.join(this.dataDir, 'lan-events.ndjson');
  }

  private loadState(): { state: PersistedState; missing: boolean } {
    const empty: PersistedState = {
      version: 1,
      ownerTokenHash: null,
      projects: [],
      pairings: [],
      nodes: [],
    };
    const target = this.statePath();
    if (!existsSync(target)) {
      return { state: empty, missing: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown;
    } catch (error) {
      throw new Error(
        `Failed to load durable LAN state at ${target}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed)) {
      throw new Error(`Failed to load durable LAN state at ${target}: expected a JSON object`);
    }
    const projects = Array.isArray(parsed.projects)
      ? (parsed.projects.filter((entry) => isRecord(entry)) as unknown as InternalProject[])
      : [];
    for (const project of projects) {
      project.intent = isRecord(project.intent) ? (project.intent as LanIntentRecord) : null;
      project.proposals = Array.isArray(project.proposals) ? project.proposals : [];
      project.claims = Array.isArray(project.claims) ? project.claims : [];
      project.tasks = Array.isArray(project.tasks) ? project.tasks : [];
      for (const task of project.tasks) {
        this.ensureTaskDefaults(task);
      }
      for (const node of Array.isArray(parsed.nodes) ? parsed.nodes : []) {
        if (isRecord(node) && node.capabilities !== undefined) {
          (node as unknown as InternalNode).capabilities = normalizeCapabilities(node.capabilities);
        }
      }
      project.events = Array.isArray(project.events) ? project.events : [];
      project.seq =
        typeof project.seq === 'number' && Number.isInteger(project.seq)
          ? project.seq
          : project.events.reduce((max, event) => Math.max(max, event.seq ?? 0), 0);
    }
    return {
      missing: false,
      state: {
        version: 1,
        ownerTokenHash: typeof parsed.ownerTokenHash === 'string' ? parsed.ownerTokenHash : null,
        projects,
        pairings: Array.isArray(parsed.pairings)
          ? (parsed.pairings.filter((entry) => isRecord(entry)) as unknown as PairingRecord[])
          : [],
        nodes: Array.isArray(parsed.nodes)
          ? (parsed.nodes.filter((entry) => isRecord(entry)) as unknown as InternalNode[])
          : [],
      },
    };
  }

  private ensureOwnerToken(options: LanTeamServerOptions): boolean {
    let changed = false;
    const explicitOwnerToken =
      typeof options.ownerToken === 'string' && options.ownerToken.trim() !== ''
        ? options.ownerToken
        : typeof options.token === 'string' && options.token.trim() !== ''
          ? options.token
          : undefined;
    if (explicitOwnerToken !== undefined) {
      const token = explicitOwnerToken.trim();
      this.state.ownerTokenHash = hashToken(token);
      changed = true;
      if (!existsSync(this.ownerTokenPath)) {
        this.writeOwnerTokenFile(token);
      }
      return changed;
    }
    if (typeof options.ownerTokenHash === 'string' && options.ownerTokenHash.trim() !== '') {
      this.state.ownerTokenHash = options.ownerTokenHash.trim().toLowerCase();
      return true;
    }
    if (existsSync(this.ownerTokenPath)) {
      try {
        const existing = readFileSync(this.ownerTokenPath, 'utf8').trim();
        if (existing !== '') {
          this.chmodQuiet(this.ownerTokenPath, 0o600);
          this.state.ownerTokenHash = hashToken(existing);
          return true;
        }
      } catch {
        // Regenerate below when the existing file cannot be read.
      }
    }
    // First boot: mint the owner token, persist only its hash in state and
    // the token itself solely in the 0o600 owner-token.txt file. It is
    // never logged to stdout or stderr.
    const token = `im_lan_${randomHex(32)}`;
    this.writeOwnerTokenFile(token);
    this.state.ownerTokenHash = hashToken(token);
    return true;
  }

  private writeOwnerTokenFile(token: string): void {
    writeFileSync(this.ownerTokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.ownerTokenPath, 0o600);
    } catch {
      // Mode was already requested at creation time.
    }
  }

  private seedProjects(options: LanTeamServerOptions): boolean {
    const seeds =
      options.seedProjects ??
      options.projects ??
      options.defaultProjects ??
      (options.seedDefaultProjects === true ? [...DEFAULT_SEED_PROJECTS] : undefined);
    if (seeds === undefined || seeds.length === 0) {
      return false;
    }
    let changed = false;
    for (const seed of seeds) {
      const rawId = typeof seed === 'string' ? seed : (seed.id ?? seed.projectId ?? seed.name);
      const id = projectIdFromInput(rawId);
      if (id === null) {
        continue;
      }
      if (this.findProject(id) !== undefined) {
        continue;
      }
      const name =
        typeof seed === 'object' && typeof seed.name === 'string' && seed.name.trim() !== ''
          ? seed.name.trim()
          : id;
      this.state.projects.push(this.newProject(id, name));
      changed = true;
    }
    return changed;
  }

  private newProject(id: string, name: string): InternalProject {
    return {
      id,
      name,
      createdAt: this.nowIso(),
      updatedAt: this.nowIso(),
      intent: null,
      proposals: [],
      claims: [],
      tasks: [],
      events: [],
      seq: 0,
    };
  }

  private findProject(projectId: string): InternalProject | undefined {
    return this.state.projects.find((project) => project.id === projectId);
  }

  private requireProject(projectId: string): InternalProject {
    const project = this.findProject(projectId);
    if (project === undefined) {
      throw new HttpError(404, {
        error: 'PROJECT_NOT_FOUND',
        message: `Project "${projectId}" was not found`,
      });
    }
    return project;
  }

  private persistState(): void {
    // Serialize first, before touching the filesystem or mutating anything
    // on disk: a non-serializable (poisoned) state fails here without
    // leaving a partial temp file behind. Mutations run inside the
    // synchronous commitMutation() block, which rolls back to its own
    // snapshot if this write fails, so a failed persist never leaves
    // corrupted in-memory state behind.
    const serialized = `${JSON.stringify(this.state, null, 2)}\n`;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const target = this.statePath();
    const tmpPath = `${target}.tmp-${process.pid}-${randomHex(8)}`;
    try {
      writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      const fd = openSync(tmpPath, 'r+');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, target);
      this.chmodQuiet(target, 0o600);
      try {
        const dirFd = openSync(this.dataDir, 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Directory fsync is best-effort on some filesystems.
      }
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      throw error;
    }
  }

  private modelMapPath(options: LanTeamServerOptions): string {
    const explicit = options.modelMapPath ?? options.modelMap;
    return explicit !== undefined && explicit.trim() !== ''
      ? path.resolve(explicit)
      : path.join(this.dataDir, 'model-map.json');
  }

  private loadModelMap(options: LanTeamServerOptions): LanModelMap {
    const target = this.modelMapPath(options);
    const explicit = options.modelMapPath ?? options.modelMap;
    if (!existsSync(target)) {
      if (explicit !== undefined && explicit.trim() !== '') {
        throw new Error(`Model map file not found at ${target}`);
      }
      return DEFAULT_LAN_MODEL_MAP;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown;
    } catch (error) {
      throw new Error(
        `Failed to load model map at ${target}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return parseLanModelMap(parsed);
  }

  private modelLinksPath(): string {
    return path.join(this.dataDir, 'model-links.json');
  }

  private static linkKey(projectId: string, taskId: string): string {
    return `${projectId}::${taskId}`;
  }

  private loadModelLinks(): Record<string, LanTaskLinks> {
    const target = this.modelLinksPath();
    if (!existsSync(target)) {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown;
    } catch (error) {
      throw new Error(
        `Failed to load task links at ${target}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const rawLinks = isRecord(parsed) && isRecord(parsed.links) ? parsed.links : parsed;
    if (!isRecord(rawLinks)) {
      return {};
    }
    const records: Record<string, LanTaskLinks> = {};
    const cleanList = (value: unknown): string[] =>
      Array.isArray(value)
        ? [...new Set(value.filter((e): e is string => typeof e === 'string'))]
        : [];
    for (const [key, value] of Object.entries(rawLinks)) {
      if (!isRecord(value)) {
        continue;
      }
      const projectId = typeof value.projectId === 'string' ? value.projectId : key.split('::')[0];
      const taskId =
        typeof value.taskId === 'string' ? value.taskId : key.split('::').slice(1).join('::');
      if (projectId === undefined || projectId === '' || taskId === undefined || taskId === '') {
        continue;
      }
      records[LanTeamServer.linkKey(projectId, taskId)] = {
        projectId,
        taskId,
        outcomeIds: cleanList(value.outcomeIds),
        decisionIds: cleanList(value.decisionIds),
        meansKeys: cleanList(value.meansKeys),
        evidenceIds: cleanList(value.evidenceIds),
        pullRequests: cleanList(value.pullRequests),
        codePaths: cleanList(value.codePaths),
        intentLabel: typeof value.intentLabel === 'string' ? value.intentLabel : null,
        version: typeof value.version === 'number' ? value.version : 0,
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
        updatedBy: typeof value.updatedBy === 'string' ? value.updatedBy : '',
      };
    }
    return records;
  }

  private persistModelLinks(): void {
    const serialized = `${JSON.stringify({ version: 1, links: this.modelLinkRecords }, null, 2)}\n`;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const target = this.modelLinksPath();
    const tmpPath = `${target}.tmp-${process.pid}-${randomHex(8)}`;
    try {
      writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      const fd = openSync(tmpPath, 'r+');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, target);
      this.chmodQuiet(target, 0o600);
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      throw error;
    }
  }

  private storedLinks(projectId: string, taskId: string): LanTaskLinks {
    const existing = this.modelLinkRecords[LanTeamServer.linkKey(projectId, taskId)];
    if (existing === undefined) {
      return emptyLanTaskLinks(projectId, taskId);
    }
    return cloneJson(existing);
  }

  private modelUnavailable(error: unknown): HttpError {
    if (error instanceof HttpError) {
      return error;
    }
    if (error instanceof LanModelUnavailableError) {
      return new HttpError(503, {
        error: 'MODEL_UNAVAILABLE',
        message: 'Full-model database is unavailable',
      });
    }
    return new HttpError(503, {
      error: 'MODEL_UNAVAILABLE',
      message: 'Full-model database is unavailable',
    });
  }

  private requireModelStore(projectId: string): LanModelStoreLike {
    const project = this.requireProject(projectId);
    void project;
    if (this.modelStore === null || !this.modelStore.hasMapping(projectId)) {
      throw new HttpError(404, {
        error: 'MODEL_NOT_CONFIGURED',
        message:
          this.modelStore === null
            ? 'No full-model database is configured for this server'
            : `Project "${projectId}" is not mapped to a model project`,
      });
    }
    return this.modelStore;
  }

  private commitMutation<T>(mutation: () => T): T {
    // Synchronous-only commit: snapshot, mutate, and persist with no
    // `await` in between, so no other request can interleave. A failure
    // rolls back only this block's snapshot — never a stale request-wide
    // snapshot over commits made by concurrent requests while this
    // request's body was still in flight.
    let snapshot: string | undefined;
    try {
      snapshot = JSON.stringify(this.state);
    } catch {
      snapshot = undefined;
    }
    try {
      const result = mutation();
      this.persistState();
      return result;
    } catch (error) {
      if (snapshot !== undefined) {
        try {
          this.state = JSON.parse(snapshot) as PersistedState;
        } catch {
          // The snapshot was serialized from live state, so this cannot
          // fail in practice; keep the original error as the response.
        }
      }
      throw error;
    }
  }

  private appendNdjson(record: unknown): void {
    const eventsPath = this.eventsPath();
    const fd = openSync(eventsPath, 'a', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.chmodQuiet(eventsPath, 0o600);
  }

  private appendProjectEvent(
    project: InternalProject,
    type: string,
    payload: Record<string, unknown>,
    actor: Principal | undefined,
  ): LanEvent {
    project.seq += 1;
    const event: LanEvent = {
      id: `evt_${randomHex(12)}`,
      seq: project.seq,
      projectId: project.id,
      type,
      createdAt: this.nowIso(),
    };
    const summary = stringField(payload, ['summary', 'message', 'text']);
    if (summary !== undefined) {
      event.summary = summary;
    }
    const kind = stringField(payload, ['kind', 'type']);
    if (kind !== undefined) {
      event.kind = kind;
    }
    const paths = normalizeFilesTolerant(payload.paths ?? payload.files);
    if (paths.length > 0) {
      event.paths = paths;
    }
    if (Array.isArray(payload.symbols)) {
      event.symbols = payload.symbols.filter((entry): entry is string => typeof entry === 'string');
    }
    event.payload = cloneJson(payload);
    if (actor !== undefined) {
      event.nodeId = actor.nodeId;
      event.role = actor.role;
    }
    project.events.push(event);
    project.updatedAt = event.createdAt;
    try {
      this.appendNdjson(event);
    } catch {
      // The authoritative state file still persists the event; the NDJSON
      // log is an append-only audit mirror.
    }
    this.notifyEventWaiters();
    return event;
  }

  private publicProject(project: InternalProject): LanProject {
    return {
      id: project.id,
      projectId: project.id,
      name: project.name,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      seq: project.seq,
      latestSeq: project.seq,
    };
  }

  private publicNode(node: InternalNode): TeamNode {
    return {
      nodeId: node.nodeId,
      id: node.nodeId,
      nodeName: node.nodeName,
      name: node.nodeName,
      hostname: node.hostname,
      platform: node.platform,
      arch: node.arch,
      agents: cloneJson(node.agents),
      ...(node.capabilities !== undefined
        ? { capabilities: normalizeCapabilities(node.capabilities) }
        : {}),
      role: node.role,
      createdAt: node.createdAt,
      lastSeenAt: node.lastSeenAt,
      revoked: node.revoked === true,
      ...(node.capacity !== undefined ? { capacity: cloneJson(node.capacity) } : {}),
    };
  }

  private ensureTaskDefaults(task: LanTaskRecord): LanTaskRecord {
    const record = task as LanTaskRecord & Record<string, unknown>;
    record.intentId =
      typeof record.intentId === 'string' && record.intentId.trim() !== ''
        ? record.intentId.trim()
        : null;
    record.priority =
      typeof record.priority === 'number' &&
      Number.isInteger(record.priority) &&
      record.priority >= -1000 &&
      record.priority <= 1000
        ? record.priority
        : 0;
    record.requiredCapabilities = normalizeCapabilities(record.requiredCapabilities);
    record.requiredAgent =
      typeof record.requiredAgent === 'string' && CODING_AGENT_IDS.has(record.requiredAgent)
        ? (record.requiredAgent as CodingAgentId)
        : null;
    record.filesHint = Array.isArray(record.filesHint)
      ? normalizeFilesTolerant(record.filesHint)
          .filter((entry) => entry.length <= MAX_FILES_HINT_ENTRY_LENGTH)
          .slice(0, MAX_FILES_HINT_ENTRIES)
      : typeof record.filesHint === 'string'
        ? normalizeFilesTolerant([record.filesHint])
            .filter((entry) => entry.length <= MAX_FILES_HINT_ENTRY_LENGTH)
            .slice(0, MAX_FILES_HINT_ENTRIES)
        : [];
    record.claimedAt = typeof record.claimedAt === 'string' ? record.claimedAt : null;
    record.completedAt = typeof record.completedAt === 'string' ? record.completedAt : null;
    record.leaseExpiresAt =
      typeof record.leaseExpiresAt === 'string' &&
      record.leaseExpiresAt.trim() !== '' &&
      Number.isFinite(Date.parse(record.leaseExpiresAt))
        ? record.leaseExpiresAt
        : null;
    record.leaseMs =
      typeof record.leaseMs === 'number' && Number.isInteger(record.leaseMs) && record.leaseMs > 0
        ? record.leaseMs
        : null;
    if (typeof record.status !== 'string' || record.status.trim() === '') {
      record.status = 'open';
    }
    if (record.assignedNodeId === undefined) {
      record.assignedNodeId = null;
    }
    if (record.execution === undefined) {
      record.execution = null;
    }
    if (typeof record.lastProgressAt !== 'string' || record.lastProgressAt.trim() === '') {
      record.lastProgressAt = null;
    }
    if (!Array.isArray(record.failedApproaches)) {
      record.failedApproaches = [];
    }
    if (typeof record.ready !== 'boolean') {
      record.ready = undefined;
    }
    if (!Array.isArray(record.progress)) {
      record.progress = [];
    }
    if (!Array.isArray(record.directives)) {
      record.directives = [];
    }
    if (!Array.isArray(record.handoffs)) {
      record.handoffs = [];
    }
    if (record.pendingHandoff === undefined) {
      record.pendingHandoff = null;
    }
    this.refreshTaskStale(task);
    return task;
  }

  private parseTaskLeaseMs(body: Record<string, unknown>, fallback?: number): number {
    const fallbackMs =
      fallback !== undefined &&
      Number.isInteger(fallback) &&
      fallback >= MIN_TASK_LEASE_MS &&
      fallback <= MAX_TASK_LEASE_MS
        ? fallback
        : DEFAULT_TASK_LEASE_MS;
    let raw: unknown;
    let present = false;
    for (const key of ['leaseMs', 'lease_ms', 'lease']) {
      if (key in body && body[key] !== undefined && body[key] !== null) {
        raw = body[key];
        present = true;
        break;
      }
    }
    if (!present) {
      return fallbackMs;
    }
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : Number.NaN;
    if (!Number.isInteger(value) || value < MIN_TASK_LEASE_MS || value > MAX_TASK_LEASE_MS) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: `leaseMs must be an integer between ${MIN_TASK_LEASE_MS} and ${MAX_TASK_LEASE_MS}`,
      });
    }
    return value;
  }

  private isTaskStale(task: LanTaskRecord, nowMs: number = this.nowMs()): boolean {
    if (task.status !== 'claimed') {
      return false;
    }
    if (typeof task.leaseExpiresAt === 'string' && task.leaseExpiresAt.trim() !== '') {
      const expiresAtMs = Date.parse(task.leaseExpiresAt);
      if (Number.isFinite(expiresAtMs)) {
        return expiresAtMs <= nowMs;
      }
    }
    // Backwards compatibility: tasks claimed before leases were stored have
    // no leaseExpiresAt, so fall back to claimedAt plus the stored lease
    // (or the default lease when leaseMs is also missing).
    if (typeof task.claimedAt === 'string' && task.claimedAt.trim() !== '') {
      const claimedAtMs = Date.parse(task.claimedAt);
      if (Number.isFinite(claimedAtMs)) {
        const leaseMs =
          typeof task.leaseMs === 'number' && Number.isInteger(task.leaseMs) && task.leaseMs > 0
            ? task.leaseMs
            : DEFAULT_TASK_LEASE_MS;
        return claimedAtMs + leaseMs <= nowMs;
      }
    }
    return false;
  }

  private refreshTaskStale(task: LanTaskRecord): LanTaskRecord {
    task.stale = this.isTaskStale(task);
    return task;
  }

  private assertBoundedLength(value: string | undefined, field: string, maxLength: number): void {
    if (value !== undefined && value.length > maxLength) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: `${field} is ${value.length} characters; must be at most ${maxLength} characters`,
      });
    }
  }

  private boundedStringField(
    body: Record<string, unknown>,
    keys: readonly string[],
    field: string,
    maxLength: number,
  ): string | undefined {
    const value = stringField(body, keys);
    this.assertBoundedLength(value, field, maxLength);
    return value;
  }

  private parseTaskIntentId(body: Record<string, unknown>): string | null {
    if (!('intentId' in body) || body.intentId === null || body.intentId === undefined) {
      return null;
    }
    if (typeof body.intentId !== 'string') {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'intentId must be a string',
      });
    }
    const intentId = body.intentId.trim();
    if (intentId === '') {
      return null;
    }
    if (intentId.length > 128) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'intentId must be at most 128 characters',
      });
    }
    return intentId;
  }

  private parseTaskPriority(body: Record<string, unknown>): number {
    if (!('priority' in body) || body.priority === undefined || body.priority === null) {
      return 0;
    }
    const raw: unknown = body.priority;
    const value =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : Number.NaN;
    if (!Number.isInteger(value) || value < -1000 || value > 1000) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'priority must be an integer between -1000 and 1000',
      });
    }
    return value;
  }

  private parseTaskRequiredAgent(
    body: Record<string, unknown>,
    field: 'requiredAgent' | 'preferredAgent',
  ): CodingAgentId | null {
    if (!(field in body) || body[field] === null || body[field] === undefined) {
      return null;
    }
    const raw = body[field];
    if (typeof raw !== 'string' || !CODING_AGENT_IDS.has(raw.trim())) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: `${field} must be one of claude, codex, grok, opencode, cursor, antigravity`,
      });
    }
    return raw.trim() as CodingAgentId;
  }

  private parseTaskRequiredCapabilities(body: Record<string, unknown>): string[] {
    if (!('requiredCapabilities' in body) || body.requiredCapabilities === undefined) {
      return [];
    }
    const raw = body.requiredCapabilities;
    if (raw === null) {
      return [];
    }
    if (typeof raw !== 'string' && !Array.isArray(raw)) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'requiredCapabilities must be an array of strings',
      });
    }
    // Bound the raw collection before iterating or splitting it.
    if (Array.isArray(raw) && raw.length > MAX_CAPABILITY_INPUT_ENTRIES) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: `requiredCapabilities must contain at most ${MAX_CAPABILITY_INPUT_ENTRIES} entries`,
      });
    }
    if (Array.isArray(raw) && raw.some((entry) => typeof entry !== 'string')) {
      // Nested arrays and other non-string entries are malformed here,
      // unlike the tolerant internal normalizeCapabilities() helper.
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'requiredCapabilities must be an array of strings',
      });
    }
    const tokens: string[] = [];
    const collectTokens = (value: string): void => {
      if (value.length > MAX_CAPABILITY_INPUT_STRING_LENGTH) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `requiredCapabilities entries must be at most ${MAX_CAPABILITY_INPUT_STRING_LENGTH} characters`,
        });
      }
      for (const part of value.split(',')) {
        const token = part.trim();
        if (token !== '') {
          tokens.push(token);
          if (tokens.length > MAX_CAPABILITY_TOKENS) {
            throw new HttpError(400, {
              error: 'VALIDATION_ERROR',
              message: `requiredCapabilities must contain at most ${MAX_CAPABILITY_TOKENS} entries`,
            });
          }
        }
      }
    };
    if (typeof raw === 'string') {
      if (raw.trim() === '') {
        return [];
      }
      collectTokens(raw);
    } else {
      for (const entry of raw as string[]) {
        collectTokens(entry);
      }
    }
    for (const token of tokens) {
      const normalized = token.toLowerCase();
      if (normalized.length > 64 || !CAPABILITY_TOKEN_PATTERN.test(normalized)) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'requiredCapabilities contains an invalid capability token',
        });
      }
    }
    return normalizeCapabilities(tokens);
  }

  private parseTaskFilesHint(body: Record<string, unknown>): string[] {
    if (!('filesHint' in body) || body.filesHint === undefined || body.filesHint === null) {
      return [];
    }
    const raw = body.filesHint;
    const entries: unknown[] = Array.isArray(raw)
      ? raw
      : typeof raw === 'string'
        ? raw
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry !== '')
        : [];
    if (!Array.isArray(raw) && typeof raw !== 'string') {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'filesHint must be an array of strings',
      });
    }
    if (entries.length > MAX_FILES_HINT_ENTRIES) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'filesHint must contain at most 64 entries',
      });
    }
    // Normalize exactly as reads do (ensureTaskDefaults): repo-relative
    // normalization via normalizeRepoFile, bounded entry length, deduped.
    const result: string[] = [];
    for (const entry of entries) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'filesHint must be an array of non-empty strings',
        });
      }
      const trimmed = entry.trim();
      if (trimmed.length > MAX_FILES_HINT_ENTRY_LENGTH) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'filesHint entries must be at most 512 characters',
        });
      }
      const normalized = normalizeRepoFile(trimmed);
      // Match read-side normalization (ensureTaskDefaults): entries that
      // are not repo-relative paths are dropped, on create as on read.
      if (normalized !== null && !result.includes(normalized)) {
        result.push(normalized);
      }
    }
    return result;
  }

  private parseCapabilitiesInput(value: unknown): string[] {
    if (value === undefined || value === null) {
      return [];
    }
    if (typeof value !== 'string' && !Array.isArray(value)) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'capabilities must be a string or an array of strings',
      });
    }
    // Bound the raw collection before iterating or splitting it, and
    // reject as soon as more than 32 tokens have been seen.
    if (Array.isArray(value) && value.length > MAX_CAPABILITY_INPUT_ENTRIES) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: `capabilities must contain at most ${MAX_CAPABILITY_INPUT_ENTRIES} entries`,
      });
    }
    let tokenCount = 0;
    const countTokens = (entry: string): void => {
      if (entry.length > MAX_CAPABILITY_INPUT_STRING_LENGTH) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `capabilities entries must be at most ${MAX_CAPABILITY_INPUT_STRING_LENGTH} characters`,
        });
      }
      for (const part of entry.split(',')) {
        if (part.trim() !== '') {
          tokenCount += 1;
          if (tokenCount > MAX_CAPABILITY_TOKENS) {
            throw new HttpError(400, {
              error: 'VALIDATION_ERROR',
              message: `capabilities must contain at most ${MAX_CAPABILITY_TOKENS} entries`,
            });
          }
        }
      }
    };
    if (typeof value === 'string') {
      countTokens(value);
    } else {
      for (const entry of value) {
        if (typeof entry === 'string') {
          countTokens(entry);
        }
      }
    }
    return normalizeCapabilities(value);
  }

  private validAgentIdsFromInput(value: unknown): CodingAgentId[] {
    const rawList: unknown[] = Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? value.split(',')
        : value === null || value === undefined
          ? []
          : [value];
    const result: CodingAgentId[] = [];
    for (const entry of rawList) {
      if (typeof entry !== 'string') {
        continue;
      }
      const normalized = entry.trim().toLowerCase();
      if (CODING_AGENT_IDS.has(normalized) && !result.includes(normalized as CodingAgentId)) {
        result.push(normalized as CodingAgentId);
      }
    }
    return result;
  }

  private buildTaskMatchContext(
    principal: Principal,
    extra: {
      capabilities?: unknown;
      agents?: unknown;
      agentId?: unknown;
      agent?: unknown;
    } = {},
  ): TaskMatchContext {
    const extraCapabilities = this.parseCapabilitiesInput(extra.capabilities);
    const extraAgents = [
      ...this.validAgentIdsFromInput(extra.agents),
      ...this.validAgentIdsFromInput(extra.agentId),
      ...this.validAgentIdsFromInput(extra.agent),
    ].filter((agent, index, list) => list.indexOf(agent) === index);
    if (principal.role === 'owner') {
      return {
        nodeId: principal.nodeId,
        agents: extraAgents,
        capabilities: normalizeCapabilities([...extraAgents, ...extraCapabilities]),
      };
    }
    const node = this.state.nodes.find((entry) => entry.nodeId === principal.nodeId);
    if (node === undefined) {
      return {
        nodeId: principal.nodeId,
        agents: extraAgents,
        capabilities: normalizeCapabilities([...extraAgents, ...extraCapabilities]),
      };
    }
    const agents = [
      ...deriveNodeAgents(node),
      ...extraAgents.filter((agent) => !deriveNodeAgents(node).includes(agent)),
    ];
    return {
      nodeId: principal.nodeId,
      agents,
      capabilities: deriveNodeCapabilities(node, [...extraAgents, ...extraCapabilities]),
    };
  }

  private checkOptionalVersion(
    ctx: RequestContext,
    body: Record<string, unknown>,
    currentVersion: number,
    current: unknown,
  ): void {
    const expected = this.queryVersion(ctx, body);
    if (expected !== undefined && expected !== currentVersion) {
      throw new HttpError(409, {
        error: 'VERSION_CONFLICT',
        message: `Stale expectedVersion ${expected}; current version is ${currentVersion}`,
        currentVersion,
        current,
      });
    }
  }

  private enforceTaskOwnership(task: LanTaskRecord, principal: Principal): void {
    if (principal.role !== 'owner' && principal.nodeId !== task.assignedNodeId) {
      throw new HttpError(403, {
        error: 'FORBIDDEN',
        message: 'This task belongs to another node',
      });
    }
  }

  private parseClaimNextBody(body: Record<string, unknown>): {
    agentId: string | undefined;
    intentId: string | null | undefined;
    minPriority: number | undefined;
    leaseMs: number;
  } {
    const agentId = this.boundedStringField(
      body,
      ['agentId', 'agent'],
      'agentId',
      MAX_TASK_AGENT_LENGTH,
    );
    let intentId: string | null | undefined;
    if ('intentId' in body && body.intentId !== undefined) {
      intentId = this.parseTaskIntentId(body);
    }
    let minPriority: number | undefined;
    if ('minPriority' in body && body.minPriority !== undefined && body.minPriority !== null) {
      const raw: unknown = body.minPriority;
      const value =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && raw.trim() !== ''
            ? Number(raw.trim())
            : Number.NaN;
      if (!Number.isInteger(value) || value < -MAX_PRIORITY || value > MAX_PRIORITY) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'minPriority must be an integer between -1000 and 1000',
        });
      }
      minPriority = value;
    }
    const leaseMs = this.parseTaskLeaseMs(body);
    return { agentId, intentId, minPriority, leaseMs };
  }

  private latestSeqByProject(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const project of this.state.projects) {
      result[project.id] = project.seq;
    }
    return result;
  }

  private isNodeStale(node: InternalNode, nowMs: number): boolean {
    const lastSeenMs = Date.parse(node.lastSeenAt);
    if (!Number.isFinite(lastSeenMs)) {
      return true;
    }
    return nowMs - lastSeenMs > LAN_NODE_STALE_MS;
  }

  private overviewLeaseExpiryMs(task: LanTaskRecord): number | null {
    // Mirrors isTaskStale()'s expiry resolution (stored lease expiry, else
    // claimedAt + lease) for both claimed and in_progress tasks.
    if (typeof task.leaseExpiresAt === 'string' && task.leaseExpiresAt.trim() !== '') {
      const expiresAtMs = Date.parse(task.leaseExpiresAt);
      if (Number.isFinite(expiresAtMs)) {
        return expiresAtMs;
      }
    }
    if (typeof task.claimedAt === 'string' && task.claimedAt.trim() !== '') {
      const claimedAtMs = Date.parse(task.claimedAt);
      if (Number.isFinite(claimedAtMs)) {
        const leaseMs =
          typeof task.leaseMs === 'number' && Number.isInteger(task.leaseMs) && task.leaseMs > 0
            ? task.leaseMs
            : DEFAULT_TASK_LEASE_MS;
        return claimedAtMs + leaseMs;
      }
    }
    return null;
  }

  private overviewCapacitySummary(
    capacity: MachineCapacitySnapshot | undefined,
  ): LanTeamOverviewCapacitySummary | undefined {
    if (capacity === undefined || capacity === null || typeof capacity !== 'object') {
      return undefined;
    }
    // Build the summary field-by-field: unknown persisted keys (which
    // could carry tokens if state was hand-edited) never reach callers.
    const record = capacity as unknown as Record<string, unknown>;
    const numberField = (key: string): number => {
      const value = record[key];
      return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    };
    const stringFieldValue = (key: string): string => {
      const value = record[key];
      return typeof value === 'string' ? value : '';
    };
    const pools = Array.isArray(record.pools)
      ? record.pools
          .filter((entry) => isRecord(entry))
          .map((entry) => {
            const poolRecord = entry as Record<string, unknown>;
            const poolNumber = (key: string): number => {
              const value = poolRecord[key];
              return typeof value === 'number' && Number.isFinite(value) ? value : 0;
            };
            return {
              pool: typeof poolRecord.pool === 'string' ? poolRecord.pool : '',
              size: poolNumber('size'),
              active: poolNumber('active'),
              waiting: poolNumber('waiting'),
            };
          })
      : [];
    const summary: LanTeamOverviewCapacitySummary = {
      updatedAt: stringFieldValue('updatedAt'),
      hostname: stringFieldValue('hostname'),
      cpuCount: numberField('cpuCount'),
      loadAvg1m: numberField('loadAvg1m'),
      freeMemMb: numberField('freeMemMb'),
      totalMemMb: numberField('totalMemMb'),
      quiesced: record.quiesced === true,
      activeSlots: numberField('activeSlots'),
      waitingJobs: numberField('waitingJobs'),
      pools,
    };
    if (typeof record.diskFreeGb === 'number' && Number.isFinite(record.diskFreeGb)) {
      summary.diskFreeGb = record.diskFreeGb;
    }
    return summary;
  }

  private overviewIsClaimActive(claim: LanClaimRecord, nowMs: number): boolean {
    if (claim.status !== 'active') {
      return false;
    }
    const expires = Date.parse(claim.expiresAt);
    return Number.isNaN(expires) || expires > nowMs;
  }

  /**
   * Unified multi-Mac parallelism & health summary across every node and
   * project. Read-only: counts are computed against `nowMs` (or the
   * server time source) without mutating task/claim state, and the
   * result is built field-by-field so no node token, token hash, or
   * other secret material is ever included.
   */
  getTeamOverview(
    nowMs?:
      | number
      | Date
      | string
      | { nowMs?: number | Date | string; now?: number | Date | string },
  ): LanTeamOverview {
    let rawNow: number | Date | string | undefined;
    if (
      nowMs !== null &&
      nowMs !== undefined &&
      typeof nowMs === 'object' &&
      !(nowMs instanceof Date) &&
      !Array.isArray(nowMs)
    ) {
      const options = nowMs as { nowMs?: number | Date | string; now?: number | Date | string };
      rawNow = options.nowMs ?? options.now;
    } else if (typeof nowMs === 'number' || typeof nowMs === 'string' || nowMs instanceof Date) {
      rawNow = nowMs;
    }
    const effectiveNowMs = rawNow === undefined ? this.nowMs() : timeToMs(rawNow);

    const nodeItems: LanTeamOverviewNode[] = this.state.nodes.map((node) => {
      const stale = this.isNodeStale(node, effectiveNowMs);
      const revoked = node.revoked === true;
      const label =
        typeof node.nodeName === 'string' && node.nodeName.trim() !== ''
          ? node.nodeName
          : typeof node.hostname === 'string' && node.hostname.trim() !== ''
            ? node.hostname
            : node.nodeId;
      const capacity = this.overviewCapacitySummary(node.capacity);
      return {
        nodeId: node.nodeId,
        id: node.nodeId,
        label,
        hostname: typeof node.hostname === 'string' ? node.hostname : '',
        nodeName: typeof node.nodeName === 'string' ? node.nodeName : label,
        name: typeof node.nodeName === 'string' ? node.nodeName : label,
        role: node.role,
        lastSeenAt: node.lastSeenAt,
        stale,
        online: !stale && !revoked,
        revoked,
        agentsCount: Array.isArray(node.agents) ? node.agents.length : 0,
        ...(capacity !== undefined ? { capacity } : {}),
      };
    });

    const projects: LanTeamOverviewProject[] = [];
    const totals: LanTeamOverviewTotals = {
      open: 0,
      deferred: 0,
      claimed: 0,
      expiredLeases: 0,
      completed: 0,
      failed: 0,
      activeFileClaims: 0,
      claimedFilesCount: 0,
      openProposals: 0,
    };

    for (const project of this.state.projects) {
      let open = 0;
      let deferred = 0;
      let claimed = 0;
      let expiredLeases = 0;
      let completed = 0;
      let failed = 0;
      let pending = 0;
      let inProgress = 0;
      let cancelled = 0;
      const tasks = Array.isArray(project.tasks) ? project.tasks : [];
      for (const task of tasks) {
        if (task.status === 'open' || task.status === 'pending') {
          open += 1;
          if (task.status === 'pending') {
            pending += 1;
          }
        } else if (isTaskDeferred(task)) {
          deferred += 1;
        } else if (task.status === 'claimed' || task.status === 'in_progress') {
          if (task.status === 'in_progress') {
            inProgress += 1;
          }
          const expiryMs = this.overviewLeaseExpiryMs(task);
          if (expiryMs !== null && expiryMs <= effectiveNowMs) {
            expiredLeases += 1;
          } else {
            claimed += 1;
          }
        } else if (task.status === 'completed') {
          completed += 1;
        } else if (task.status === 'failed') {
          failed += 1;
        } else if (task.status === 'cancelled') {
          cancelled += 1;
        }
      }

      let activeFileClaims = 0;
      let claimedFilesCount = 0;
      const claims = Array.isArray(project.claims) ? project.claims : [];
      for (const claim of claims) {
        if (this.overviewIsClaimActive(claim, effectiveNowMs)) {
          activeFileClaims += 1;
          claimedFilesCount += Array.isArray(claim.files) ? claim.files.length : 0;
        }
      }

      const proposals = Array.isArray(project.proposals) ? project.proposals : [];
      const openProposals = proposals.filter(
        (proposal) => proposal.status === 'pending_human_approval' || proposal.status === undefined,
      ).length;

      projects.push({
        projectId: project.id,
        id: project.id,
        name: project.name,
        open,
        deferred,
        claimed,
        expiredLeases,
        completed,
        failed,
        pending,
        inProgress,
        cancelled,
        activeFileClaims,
        claimedFilesCount,
        latestEventSeq: project.seq,
        latestSeq: project.seq,
        seq: project.seq,
        openProposals,
        tasks: {
          open,
          deferred,
          claimed,
          expiredLeases,
          completed,
          failed,
          pending,
          inProgress,
          cancelled,
          total: tasks.length,
        },
      });

      totals.open += open;
      totals.deferred += deferred;
      totals.claimed += claimed;
      totals.expiredLeases += expiredLeases;
      totals.completed += completed;
      totals.failed += failed;
      totals.activeFileClaims += activeFileClaims;
      totals.claimedFilesCount += claimedFilesCount;
      totals.openProposals += openProposals;
    }

    return {
      generatedAt: new Date(effectiveNowMs).toISOString(),
      nodes: {
        total: nodeItems.length,
        online: nodeItems.filter((item) => item.online).length,
        stale: nodeItems.filter((item) => item.stale).length,
        items: nodeItems,
      },
      projects,
      projectsById: Object.fromEntries(projects.map((project) => [project.projectId, project])),
      totals,
    };
  }

  private sendTeamOverview(ctx: RequestContext): void {
    const overview = this.getTeamOverview();
    // Direct top-level fields plus the enveloped `overview` key used by
    // the other LAN single-resource responses ({ project }, { node }, ...).
    sendJson(ctx.res, 200, { ...overview, overview });
  }

  private authenticate(req: IncomingMessage): Principal | null {
    const header = req.headers.authorization;
    if (typeof header !== 'string') {
      return null;
    }
    const match = /^Bearer\s+(\S.*)$/i.exec(header.trim());
    if (match === null || match[1] === undefined || match[1].trim() === '') {
      return null;
    }
    const presentedHash = hashToken(match[1].trim());
    const ownerHash = this.state.ownerTokenHash;
    if (ownerHash !== null && ownerHash !== '' && safeEqual(presentedHash, ownerHash)) {
      return { role: 'owner', nodeId: 'owner' };
    }
    for (const node of this.state.nodes) {
      if (node.revoked === true) {
        continue;
      }
      if (node.tokenHash !== '' && safeEqual(presentedHash, node.tokenHash)) {
        return { role: node.role, nodeId: node.nodeId };
      }
    }
    return null;
  }

  private requireAuth(ctx: RequestContext): Principal {
    const principal = this.authenticate(ctx.req);
    if (principal === null) {
      throw new HttpError(401, {
        error: 'UNAUTHORIZED',
        message: 'A valid bearer token is required',
      });
    }
    return principal;
  }

  private requireOwner(ctx: RequestContext, message: string): Principal {
    const principal = this.requireAuth(ctx);
    if (principal.role !== 'owner') {
      throw new HttpError(403, { error: 'FORBIDDEN_ROLE', message });
    }
    return principal;
  }

  private async readBody(ctx: RequestContext): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of ctx.req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buffer.length;
      if (total > this.maxBodyBytes) {
        throw new HttpError(413, {
          error: 'PAYLOAD_TOO_LARGE',
          message: `Request body exceeds the ${this.maxBodyBytes} byte limit`,
        });
      }
      chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (text === '') {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(400, {
        error: 'INVALID_JSON',
        message: 'Request body must be valid JSON',
      });
    }
    if (exceedsJsonDepth(parsed, MAX_JSON_DEPTH)) {
      throw new HttpError(400, {
        error: 'BAD_REQUEST',
        message: 'JSON nesting depth exceeds limit',
      });
    }
    return parsed;
  }

  private queryVersion(ctx: RequestContext, body: Record<string, unknown>): number | undefined {
    const invalidVersion = (): HttpError =>
      new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'expectedVersion must be a positive integer',
      });
    for (const key of ['expectedVersion', 'version'] as const) {
      if (!Object.hasOwn(body, key)) {
        continue;
      }
      const raw: unknown = body[key];
      if (raw === undefined) {
        continue;
      }
      const parsed = parsePositiveSafeInteger(raw);
      if (parsed === undefined) {
        throw invalidVersion();
      }
      return parsed;
    }
    const rawQuery = ctx.url.searchParams.get('expectedVersion');
    if (rawQuery !== null) {
      const parsed = parsePositiveSafeInteger(rawQuery);
      if (parsed === undefined) {
        throw invalidVersion();
      }
      return parsed;
    }
    // Header fallback: x-expected-version, then If-Match (bare or quoted).
    const headerValues: Array<string | string[] | undefined> = [
      ctx.req.headers['x-expected-version'],
      ctx.req.headers['if-match'],
    ];
    for (const headerValue of headerValues) {
      if (headerValue === undefined) {
        continue;
      }
      if (typeof headerValue !== 'string') {
        throw invalidVersion();
      }
      const candidate = headerValue.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
      const parsed = parsePositiveSafeInteger(candidate);
      if (parsed === undefined) {
        throw invalidVersion();
      }
      return parsed;
    }
    return undefined;
  }

  private expectVersion(
    ctx: RequestContext,
    body: Record<string, unknown>,
    currentVersion: number,
    current: unknown,
  ): number {
    const expected = this.queryVersion(ctx, body);
    if (expected === undefined) {
      throw new HttpError(400, {
        error: 'EXPECTED_VERSION_REQUIRED',
        message: 'expectedVersion is required for optimistic concurrency control',
        currentVersion,
        current,
      });
    }
    if (expected !== currentVersion) {
      throw new HttpError(409, {
        error: 'VERSION_CONFLICT',
        message: `Stale expectedVersion ${expected}; current version is ${currentVersion}`,
        currentVersion,
        current,
      });
    }
    return expected;
  }

  private isClaimActive(claim: LanClaimRecord): boolean {
    if (claim.status !== 'active') {
      return false;
    }
    const expires = Date.parse(claim.expiresAt);
    return Number.isNaN(expires) || expires > this.nowMs();
  }

  private claimConflicts(
    project: InternalProject,
    requestedFiles: string[],
    agentId: string,
    principalNodeId: string,
    excludeClaimId?: string,
  ): LanClaimConflict[] {
    const conflicts: LanClaimConflict[] = [];
    for (const claim of project.claims) {
      if (claim.id === excludeClaimId || !this.isClaimActive(claim)) {
        continue;
      }
      const sameHolder = claim.nodeId === principalNodeId && claim.agentId === agentId;
      if (sameHolder) {
        continue;
      }
      for (const file of requestedFiles) {
        for (const otherFile of claim.files) {
          if (filesOverlap(file, otherFile)) {
            conflicts.push({
              claimId: claim.id,
              id: claim.id,
              nodeId: claim.nodeId,
              agentId: claim.agentId,
              worktree: claim.worktree,
              branch: claim.branch,
              files: [...claim.files],
              file,
              otherFile,
              claimedFile: otherFile,
            });
          }
        }
      }
    }
    return conflicts;
  }

  private enforceClaimOwnership(claim: LanClaimRecord, principal: Principal): void {
    if (principal.role !== 'owner' && principal.nodeId !== claim.nodeId) {
      throw new HttpError(403, {
        error: 'FORBIDDEN',
        message: 'This claim belongs to another node',
      });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'BAD_REQUEST', message: 'Invalid request URL' });
      return;
    }
    const segments = url.pathname
      .split('/')
      .filter((segment) => segment !== '')
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
    const ctx: RequestContext = { req, res, url, segments, method };
    try {
      if (method === 'OPTIONS') {
        // No CORS wildcard headers are ever emitted.
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      // No request-wide snapshot here: handlers read and validate the
      // body first, re-verify auth, and only then mutate inside the
      // synchronous commitMutation() block (which snapshots and rolls
      // back only its own block). A request whose body is still in
      // flight therefore can never roll back commits made meanwhile.
      await this.route(ctx);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, error.payload);
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: 'INTERNAL_ERROR',
          message: 'Internal server error',
        });
      }
    }
  }

  private async route(ctx: RequestContext): Promise<void> {
    const { segments, method } = ctx;
    if (segments.length === 1 && segments[0] === 'health' && method === 'GET') {
      // Minimal unauthenticated probe: no project IDs, node counts, or
      // sequence numbers leak to anonymous callers.
      sendJson(ctx.res, 200, { ok: true, status: 'ok' });
      return;
    }
    if (
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'team' &&
      segments[2] === 'overview' &&
      method === 'GET'
    ) {
      this.requireAuth(ctx);
      this.sendTeamOverview(ctx);
      return;
    }
    // `/api/v1/projects/:projectId/...` is an alias for the project routes
    // below (the canonical LAN prefix remains `/api/lan/...`).
    if (
      segments[0] === 'api' &&
      segments[1] === 'v1' &&
      segments[2] === 'projects' &&
      segments.length >= 4
    ) {
      await this.routeProject(ctx, segments[3] ?? '', segments.slice(4));
      return;
    }
    if (segments[0] !== 'api' || segments[1] !== 'lan') {
      throw new HttpError(404, { error: 'NOT_FOUND', message: 'Route not found' });
    }
    const rest = segments.slice(2);

    if (rest.length === 1 && rest[0] === 'pair' && method === 'POST') {
      await this.handlePairCreate(ctx);
      return;
    }
    if (rest.length === 2 && rest[0] === 'pair' && rest[1] === 'exchange' && method === 'POST') {
      await this.handlePairExchange(ctx);
      return;
    }
    if (rest.length === 1 && rest[0] === 'projects') {
      if (method === 'POST') {
        await this.handleCreateProject(ctx);
        return;
      }
      if (method === 'GET') {
        this.requireAuth(ctx);
        sendJson(ctx.res, 200, { projects: this.state.projects.map((p) => this.publicProject(p)) });
        return;
      }
    }
    if (rest.length === 1 && rest[0] === 'nodes' && method === 'GET') {
      this.requireAuth(ctx);
      sendJson(ctx.res, 200, { nodes: this.state.nodes.map((n) => this.publicNode(n)) });
      return;
    }
    if (
      method === 'GET' &&
      ((rest.length === 2 && rest[0] === 'team' && rest[1] === 'overview') ||
        (rest.length === 1 && rest[0] === 'overview'))
    ) {
      this.requireAuth(ctx);
      this.sendTeamOverview(ctx);
      return;
    }
    if (rest.length === 1 && rest[0] === 'heartbeat' && method === 'POST') {
      await this.handleHeartbeat(ctx, undefined);
      return;
    }
    if (rest.length === 2 && rest[0] === 'nodes') {
      const nodeId = rest[1] ?? '';
      if (method === 'GET') {
        this.requireAuth(ctx);
        const node = this.state.nodes.find((entry) => entry.nodeId === nodeId);
        if (node === undefined) {
          throw new HttpError(404, { error: 'NODE_NOT_FOUND', message: 'Node was not found' });
        }
        sendJson(ctx.res, 200, { node: this.publicNode(node) });
        return;
      }
      if (method === 'DELETE') {
        await this.handleRevokeNode(ctx, nodeId);
        return;
      }
    }
    if (
      rest.length === 3 &&
      rest[0] === 'nodes' &&
      (rest[2] === 'heartbeat' || rest[2] === 'revoke') &&
      method === 'POST'
    ) {
      const nodeId = rest[1] ?? '';
      if (rest[2] === 'heartbeat') {
        await this.handleHeartbeat(ctx, nodeId);
      } else {
        await this.handleRevokeNode(ctx, nodeId);
      }
      return;
    }
    if (rest.length >= 2 && rest[0] === 'projects') {
      const projectId = rest[1] ?? '';
      await this.routeProject(ctx, projectId, rest.slice(2));
      return;
    }
    throw new HttpError(404, { error: 'NOT_FOUND', message: 'Route not found' });
  }

  // Every route under a project, tried in order; the first match handles the
  // request. Each handler does its own requireAuth before anything else.
  private static readonly projectRoutes: readonly ProjectRoute[] = [
    { methods: ['GET'], path: [], run: (s, ctx, id) => s.handleGetProject(ctx, id) },
    { methods: ['GET'], path: ['intent'], run: (s, ctx, id) => s.handleGetIntent(ctx, id) },
    { methods: ['GET'], path: ['intents'], run: (s, ctx, id) => s.handleGetIntent(ctx, id) },
    {
      methods: ['POST', 'PUT', 'PATCH'],
      path: ['intent'],
      run: (s, ctx, id) => s.handleUpsertIntent(ctx, id),
    },
    {
      methods: ['POST', 'PUT', 'PATCH'],
      path: ['intents'],
      run: (s, ctx, id) => s.handleUpsertIntent(ctx, id),
    },
    {
      methods: ['POST'],
      path: ['intent-proposals'],
      run: (s, ctx, id) => s.handleCreateProposal(ctx, id),
    },
    {
      methods: ['GET'],
      path: ['intent-proposals'],
      run: (s, ctx, id) => s.handleListProposals(ctx, id),
    },
    // Full-model read routes (authenticated exactly like other LAN routes;
    // the model content itself is read-only over LAN for every role).
    { methods: ['GET'], path: ['model'], run: (s, ctx, id) => s.handleModelSummary(ctx, id) },
    {
      methods: ['GET'],
      path: ['model', 'outcomes', ANY_SEGMENT],
      run: (s, ctx, id, tail) => s.handleModelOutcome(ctx, id, tail[2] ?? ''),
    },
    {
      methods: ['GET'],
      path: ['model', 'means'],
      run: (s, ctx, id) => s.handleModelMeans(ctx, id),
    },
    {
      methods: ['GET'],
      path: ['model', 'evidence'],
      run: (s, ctx, id) => s.handleModelEvidence(ctx, id),
    },
    // Writable model routes: provisional means / cage-match decisions and
    // structured evidence. The single-process PGLite store serializes and
    // transaction-wraps every write; governance (worker 403s) is enforced
    // in the store and mapped to HTTP errors below.
    {
      methods: ['POST'],
      path: ['means'],
      run: (s, ctx, id) => s.handleCreateModelDecision(ctx, id),
    },
    {
      methods: ['POST'],
      path: ['decisions'],
      run: (s, ctx, id) => s.handleCreateModelDecision(ctx, id),
    },
    {
      methods: ['PATCH', 'PUT'],
      path: ['decisions', ANY_SEGMENT],
      run: (s, ctx, id, tail) => s.handleUpdateModelDecision(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['PATCH', 'PUT'],
      path: ['means', ANY_SEGMENT],
      run: (s, ctx, id, tail) => s.handleUpdateModelDecision(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['evidence'],
      run: (s, ctx, id) => s.handleRecordModelEvidence(ctx, id),
    },
    { methods: ['POST'], path: ['claims'], run: (s, ctx, id) => s.handleCreateClaim(ctx, id) },
    { methods: ['GET'], path: ['claims'], run: (s, ctx, id) => s.handleListClaims(ctx, id) },
    {
      methods: ['PATCH', 'PUT'],
      path: ['claims', ANY_SEGMENT],
      run: (s, ctx, id, tail) => s.handlePatchClaim(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['DELETE'],
      path: ['claims', ANY_SEGMENT],
      run: (s, ctx, id, tail) => s.handleDeleteClaim(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['claims', ANY_SEGMENT, 'release'],
      run: (s, ctx, id, tail) => s.handleDeleteClaim(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', 'claim-next'],
      run: (s, ctx, id) => s.handleClaimNextTask(ctx, id),
    },
    { methods: ['POST'], path: ['tasks'], run: (s, ctx, id) => s.handleCreateTask(ctx, id) },
    { methods: ['GET'], path: ['tasks'], run: (s, ctx, id) => s.handleListTasks(ctx, id) },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'claim'],
      run: (s, ctx, id, tail) => s.handleClaimTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'complete'],
      run: (s, ctx, id, tail) => s.handleCompleteTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'release'],
      run: (s, ctx, id, tail) => s.handleReleaseTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'renew'],
      run: (s, ctx, id, tail) => s.handleRenewTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'reclaim'],
      run: (s, ctx, id, tail) => s.handleReclaimTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['GET'],
      path: ['tasks', ANY_SEGMENT],
      run: (s, ctx, id, tail) => s.handleGetTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['PATCH', 'PUT'],
      path: ['tasks', ANY_SEGMENT],
      run: (s, ctx, id, tail) => s.handlePatchTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['GET'],
      path: ['coordination', 'status'],
      run: (s, ctx, id) => s.handleProjectCoordinationStatus(ctx, id),
    },
    {
      methods: ['GET'],
      path: ['coordination', 'stalled'],
      run: (s, ctx, id) => s.handleProjectCoordinationStatus(ctx, id),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'progress'],
      run: (s, ctx, id, tail) => s.handleTaskProgress(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'directives'],
      run: (s, ctx, id, tail) => s.handleIssueTaskDirective(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['GET'],
      path: ['tasks', ANY_SEGMENT, 'directives'],
      run: (s, ctx, id, tail) => s.handleListTaskDirectives(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'directives', ANY_SEGMENT, 'ack'],
      run: (s, ctx, id, tail) => s.handleAckTaskDirective(ctx, id, tail[1] ?? '', tail[3] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'handoff'],
      run: (s, ctx, id, tail) => s.handleHandoffTask(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['POST'],
      path: ['tasks', ANY_SEGMENT, 'failed-approach'],
      run: (s, ctx, id, tail) => s.handleRecordFailedApproach(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['GET'],
      path: ['tasks', ANY_SEGMENT, 'failed-approaches'],
      run: (s, ctx, id, tail) => s.handleListFailedApproaches(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['GET'],
      path: ['tasks', ANY_SEGMENT, 'context'],
      run: (s, ctx, id, tail) => s.handleTaskContext(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['GET'],
      path: ['tasks', ANY_SEGMENT, 'links'],
      run: (s, ctx, id, tail) => s.handleGetTaskLinks(ctx, id, tail[1] ?? ''),
    },
    {
      methods: ['PUT', 'POST', 'PATCH'],
      path: ['tasks', ANY_SEGMENT, 'links'],
      run: (s, ctx, id, tail) => s.handlePutTaskLinks(ctx, id, tail[1] ?? ''),
    },
    { methods: ['POST'], path: ['updates'], run: (s, ctx, id) => s.handlePublishUpdate(ctx, id) },
    { methods: ['GET'], path: ['events'], run: (s, ctx, id) => s.handlePollEvents(ctx, id) },
    { methods: ['GET'], path: ['updates'], run: (s, ctx, id) => s.handlePollEvents(ctx, id) },
  ];

  private async routeProject(
    ctx: RequestContext,
    projectId: string,
    tail: string[],
  ): Promise<void> {
    // Agent identity + private DM routes (kernel-native; /api/lan only).
    if (ctx.segments[1] === 'lan' && (tail[0] === 'agents' || tail[0] === 'dm')) {
      await this.handleAgentDmRoute(ctx, projectId, tail);
      return;
    }
    const route = LanTeamServer.projectRoutes.find((entry) =>
      projectRouteMatches(entry, ctx.method, tail),
    );
    if (route === undefined) {
      throw new HttpError(404, { error: 'NOT_FOUND', message: 'Route not found' });
    }
    await route.run(this, ctx, projectId, tail);
  }

  private handleGetProject(ctx: RequestContext, projectId: string): void {
    this.requireAuth(ctx);
    sendJson(ctx.res, 200, { project: this.publicProject(this.requireProject(projectId)) });
  }

  private handleGetIntent(ctx: RequestContext, projectId: string): void {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    sendJson(ctx.res, 200, { projectId, intent: project.intent });
  }

  private handleListProposals(ctx: RequestContext, projectId: string): void {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    sendJson(ctx.res, 200, { proposals: project.proposals, projectId });
  }

  private handleListClaims(ctx: RequestContext, projectId: string): void {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    sendJson(ctx.res, 200, {
      claims: project.claims.filter((claim) => this.isClaimActive(claim)),
      projectId,
    });
  }

  private handleGetTask(ctx: RequestContext, projectId: string, taskId: string): void {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    const task = project.tasks.find((entry) => entry.id === taskId);
    if (task === undefined) {
      throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
    }
    this.ensureTaskDefaults(task);
    sendJson(ctx.res, 200, { ...task, task });
  }

  private handleListTasks(ctx: RequestContext, projectId: string): void {
    const principal = this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    for (const task of project.tasks) {
      this.ensureTaskDefaults(task);
    }
    const query = this.parseTaskListQuery(ctx.url.searchParams);
    const matchCtx = this.taskListMatchContext(principal, query);
    // Filter by status/intent/minPriority first (preserving insertion
    // order), then suitable/ranked ordering below.
    let tasks = this.filterTasksByField([...project.tasks], query);
    tasks = this.filterTasksByState(tasks, query);
    if (query.suitable && matchCtx !== null) {
      tasks = tasks.filter((task) => isTaskSuitableForNode(task, matchCtx));
    }
    if (query.ranked || query.suitable) {
      tasks = [...tasks].sort((a, b) => compareTasksByRank(a, b, matchCtx ?? undefined));
    }
    this.sendTaskList(ctx, projectId, tasks);
  }

  private parseTaskListQuery(params: URLSearchParams): TaskListQuery {
    const isTruthy = (value: string | null): boolean =>
      value === '1' || (value ?? '').toLowerCase() === 'true';
    const status = params.get('status');
    const intentId = params.get('intentId');
    this.assertBoundedLength(status ?? undefined, 'status', MAX_QUERY_STATUS_LENGTH);
    this.assertBoundedLength(intentId ?? undefined, 'intentId', MAX_TASK_INTENT_ID_LENGTH);
    for (const capParam of [params.get('capabilities'), params.get('capability')]) {
      this.assertBoundedLength(
        capParam ?? undefined,
        'capabilities',
        MAX_QUERY_CAPABILITIES_LENGTH,
      );
    }
    for (const agentParam of [params.get('agents'), params.get('agent')]) {
      this.assertBoundedLength(agentParam ?? undefined, 'agents', MAX_QUERY_CAPABILITIES_LENGTH);
    }
    return {
      ranked: isTruthy(params.get('ranked')),
      suitable: isTruthy(params.get('suitable')),
      staleOnly: isTruthy(params.get('stale')),
      unlinkedOnly: isTruthy(params.get('unlinked')),
      stalledOnly: isTruthy(params.get('stalled')),
      unackedOnly: isTruthy(params.get('unacked')),
      noProgressMs: params.get('noProgressMs'),
      unackedMs: params.get('unackedMs'),
      status,
      intentId,
      minPriority: parseMinPriorityParam(params.get('minPriority')),
      capabilities: params.get('capabilities') ?? params.get('capability'),
      agents: params.get('agents') ?? params.get('agent'),
    };
  }

  private taskListMatchContext(
    principal: Principal,
    query: TaskListQuery,
  ): TaskMatchContext | null {
    if (!query.ranked && !query.suitable) {
      return null;
    }
    const { capabilities, agents } = query;
    return this.buildTaskMatchContext(principal, {
      capabilities: capabilities !== null && capabilities !== '' ? capabilities.split(',') : [],
      agents: agents !== null && agents !== '' ? agents.split(',') : [],
    });
  }

  private filterTasksByField(all: LanTaskRecord[], query: TaskListQuery): LanTaskRecord[] {
    let tasks = all;
    if (query.status !== null && query.status !== '') {
      const wanted = query.status
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
      tasks = tasks.filter((task) => wanted.includes(task.status));
    }
    const trimmedIntent = query.intentId === null ? '' : query.intentId.trim();
    if (trimmedIntent !== '' && query.unlinkedOnly) {
      throw new HttpError(400, {
        error: 'CONFLICTING_FILTERS',
        message:
          'intentId and unlinked=true cannot be combined: intentId selects tasks linked to one intent, while unlinked=true selects tasks with no intent',
      });
    }
    if (trimmedIntent !== '') {
      const wantedIntent = trimmedIntent === 'null' ? null : trimmedIntent;
      tasks = tasks.filter((task) => {
        const linked = typeof task.intentId === 'string' ? task.intentId.trim() : null;
        return (linked === '' ? null : linked) === wantedIntent;
      });
    }
    const { minPriority } = query;
    if (minPriority !== undefined) {
      tasks = tasks.filter((task) => (task.priority ?? 0) >= minPriority);
    }
    return tasks;
  }

  private filterTasksByState(all: LanTaskRecord[], query: TaskListQuery): LanTaskRecord[] {
    let tasks = all;
    if (query.staleOnly) {
      tasks = tasks.filter((task) => this.isTaskStale(task));
    }
    if (query.unlinkedOnly) {
      // Unlinked: no intentId recorded on the task (null, absent, or blank).
      tasks = tasks.filter((task) => {
        const linked = task.intentId;
        return typeof linked !== 'string' || linked.trim() === '';
      });
    }
    if (query.stalledOnly) {
      const stallOpts = this.parseStallThresholdParams(query.noProgressMs, query.unackedMs);
      tasks = tasks.filter(
        (task) =>
          assessTaskStall(task, {
            nowMs: this.nowMs(),
            staleLease: this.isTaskStale(task),
            ...stallOpts,
          }).stalled,
      );
    }
    if (query.unackedOnly) {
      tasks = tasks.filter((task) => getUnackedDirectives(task.directives).length > 0);
    }
    return tasks;
  }

  private sendTaskList(ctx: RequestContext, projectId: string, tasks: LanTaskRecord[]): void {
    const listPayload = { tasks, projectId };
    const listToken = createHash('sha256')
      .update(JSON.stringify(listPayload))
      .digest('hex')
      .slice(0, 32);
    const ifNoneMatch =
      ctx.url.searchParams.get('ifNoneMatch') ??
      ctx.url.searchParams.get('cacheToken') ??
      ctx.req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.replace(/^"|"$/g, '') === listToken) {
      sendJson(ctx.res, 200, {
        projectId,
        tasks: [],
        unchanged: true,
        cacheToken: listToken,
        revision: listToken,
        count: tasks.length,
      });
      return;
    }
    sendJson(ctx.res, 200, {
      ...listPayload,
      unchanged: false,
      cacheToken: listToken,
      revision: listToken,
    });
  }

  private async handlePollEvents(ctx: RequestContext, projectId: string): Promise<void> {
    const principal = this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    const query = parseEventQuery(ctx.url.searchParams, principal);
    const { sinceSeq, waitMs } = query;

    let collected = collectProjectEvents(project, query);
    let waited = false;
    if (collected.selected.length === 0 && !collected.hasMore && waitMs > 0) {
      waited = true;
      await this.waitForMatchingEvent(ctx, project, query);
      // final collect after wait window
      collected = collectProjectEvents(project, query);
    }

    sendJson(ctx.res, 200, {
      projectId,
      events: collected.selected,
      updates: collected.selected,
      sinceSeq,
      cursor: collected.nextSince,
      nextSince: collected.nextSince,
      latestSeq: project.seq,
      hasMore: collected.hasMore,
      nextPollMs: suggestedPollDelayMs(collected, waited),
      waitedMs: waited ? waitMs : 0,
    });
  }

  /** Long-poll until an event matches, the client goes away, or waitMs runs out. */
  private async waitForMatchingEvent(
    ctx: RequestContext,
    project: InternalProject,
    query: EventQuery,
  ): Promise<void> {
    const deadline = Date.now() + query.waitMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await this.waitForProjectEvent(Math.min(1000, remaining), ctx.req);
      if (
        (ctx.req as unknown as { aborted?: boolean; destroyed?: boolean }).aborted ||
        (ctx.req as unknown as { destroyed?: boolean }).destroyed
      )
        break;
      const collected = collectProjectEvents(project, query);
      if (collected.selected.length > 0 || collected.hasMore) break;
      // If nothing matched but project advanced, we can continue waiting until deadline
      // (filtered rows / unrelated events should not wake the caller as a match).
      // collectProjectEvents() already advances nextSince past scanned filtered rows when none match.
    }
  }

  private async handleModelSummary(ctx: RequestContext, projectId: string): Promise<void> {
    this.requireAuth(ctx);
    const store = this.requireModelStore(projectId);
    let summary: LanModelProjectSummary | null;
    try {
      summary = await store.getProjectSummary(projectId);
    } catch (error) {
      throw this.modelUnavailable(error);
    }
    if (summary === null) {
      throw new HttpError(404, {
        error: 'MODEL_NOT_CONFIGURED',
        message: `Project "${projectId}" is not mapped to a model project`,
      });
    }
    sendJson(ctx.res, 200, {
      projectId,
      modelProjectId: summary.modelProjectId,
      repoFullName: summary.repoFullName,
      modelProject: summary.modelProject,
      intent: summary.intent,
      approvalStatus: summary.approvalStatus,
      approved: summary.approved,
      outcomes: summary.intent?.outcomes ?? [],
      constraints: summary.intent?.constraints ?? [],
      repos: summary.repos,
      boundedContexts: summary.boundedContexts,
      counts: summary.counts,
      model: summary,
    });
  }

  private async handleModelOutcome(
    ctx: RequestContext,
    projectId: string,
    outcomeId: string,
  ): Promise<void> {
    this.requireAuth(ctx);
    const store = this.requireModelStore(projectId);
    const project = this.requireProject(projectId);
    let detail: LanModelOutcomeDetail | null;
    let summary: LanModelProjectSummary | null;
    try {
      detail = await store.getOutcome(projectId, outcomeId);
      summary = detail !== null ? await store.getProjectSummary(projectId) : null;
    } catch (error) {
      throw this.modelUnavailable(error);
    }
    if (detail === null) {
      throw new HttpError(404, {
        error: 'OUTCOME_NOT_FOUND',
        message: `Outcome "${outcomeId}" was not found for project "${projectId}"`,
      });
    }
    const decisionIds = new Set(detail.decisions.map((d) => d.id));
    const linkedTasks = project.tasks.filter((task) => {
      const links = this.modelLinkRecords[LanTeamServer.linkKey(projectId, task.id)];
      if (links === undefined) {
        return false;
      }
      return (
        links.outcomeIds.includes(outcomeId) || links.decisionIds.some((id) => decisionIds.has(id))
      );
    });
    sendJson(ctx.res, 200, {
      projectId,
      modelProjectId: summary?.modelProjectId ?? null,
      outcome: detail.outcome,
      decisions: detail.decisions,
      evidence: detail.evidence,
      constraints: detail.constraints,
      prEvaluations: detail.prEvaluations,
      linkedTasks,
      tasks: linkedTasks,
      codePaths: detail.codePaths,
      watchPaths: detail.watchPaths,
    });
  }

  private async handleModelMeans(ctx: RequestContext, projectId: string): Promise<void> {
    this.requireAuth(ctx);
    const store = this.requireModelStore(projectId);
    let means: LanModelMeansResult | null;
    let summary: LanModelProjectSummary | null;
    try {
      means = await store.getMeans(projectId);
      summary = await store.getProjectSummary(projectId);
    } catch (error) {
      throw this.modelUnavailable(error);
    }
    if (means === null) {
      throw new HttpError(404, {
        error: 'MODEL_NOT_CONFIGURED',
        message: `Project "${projectId}" is not mapped to a model project`,
      });
    }
    sendJson(ctx.res, 200, {
      projectId,
      modelProjectId: summary?.modelProjectId ?? null,
      approvalStatus: summary?.approvalStatus ?? 'none',
      intent: summary?.intent ?? null,
      decisions: means.decisions,
      operatingMeans: means.operatingMeans,
      means: means.operatingMeans,
    });
  }

  private async handleModelEvidence(ctx: RequestContext, projectId: string): Promise<void> {
    this.requireAuth(ctx);
    const store = this.requireModelStore(projectId);
    const targetType = ctx.url.searchParams.get('targetType')?.trim() || undefined;
    const targetId = ctx.url.searchParams.get('targetId')?.trim() || undefined;
    let result: LanModelEvidenceResult | null;
    let summary: LanModelProjectSummary | null;
    try {
      result = await store.getEvidence(projectId, {
        ...(targetType !== undefined ? { targetType } : {}),
        ...(targetId !== undefined ? { targetId } : {}),
      });
      summary = await store.getProjectSummary(projectId);
    } catch (error) {
      throw this.modelUnavailable(error);
    }
    if (result === null) {
      throw new HttpError(404, {
        error: 'MODEL_NOT_CONFIGURED',
        message: `Project "${projectId}" is not mapped to a model project`,
      });
    }
    sendJson(ctx.res, 200, {
      projectId,
      modelProjectId: summary?.modelProjectId ?? null,
      evidence: result.evidence,
    });
  }

  private modelWriteError(error: unknown): HttpError {
    if (error instanceof HttpError) {
      return error;
    }
    if (error instanceof LanModelForbiddenError) {
      return new HttpError(403, { error: 'FORBIDDEN', message: error.message });
    }
    if (error instanceof LanModelConflictError) {
      return new HttpError(409, {
        error: 'VERSION_CONFLICT',
        message: error.message,
        ...(error.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
      });
    }
    if (error instanceof LanModelValidationError) {
      return new HttpError(400, { error: 'VALIDATION_ERROR', message: error.message });
    }
    if (error instanceof LanModelNotFoundError) {
      return new HttpError(404, { error: 'NOT_FOUND', message: error.message });
    }
    return this.modelUnavailable(error);
  }

  private extractPrUrls(values: readonly unknown[]): string[] {
    const out: string[] = [];
    for (const value of values) {
      if (typeof value === 'string') {
        const normalized = normalizeGithubPullRequestUrl(value);
        const candidates = normalized !== null ? [normalized] : extractGithubPullRequestUrls(value);
        for (const url of candidates) {
          if (!out.includes(url)) {
            out.push(url);
          }
        }
      } else if (Array.isArray(value)) {
        for (const url of this.extractPrUrls(value)) {
          if (!out.includes(url)) {
            out.push(url);
          }
        }
      }
    }
    return out;
  }

  private mergeTaskLinksForModelWrite(
    projectId: string,
    taskId: string,
    principal: Principal,
    partial: {
      outcomeIds?: string[];
      decisionIds?: string[];
      evidenceIds?: string[];
      pullRequests?: string[];
    },
  ): LanTaskLinks {
    const existing = this.storedLinks(projectId, taskId);
    const union = (current: string[], added: string[] | undefined): string[] =>
      added === undefined ? current : this.dedupeStrings([...current, ...added]);
    const candidate: LanTaskLinks = {
      ...existing,
      outcomeIds: union(existing.outcomeIds, partial.outcomeIds),
      decisionIds: union(existing.decisionIds, partial.decisionIds),
      evidenceIds: union(existing.evidenceIds, partial.evidenceIds),
      pullRequests: union(existing.pullRequests, partial.pullRequests),
      version: existing.version + 1,
      updatedAt: this.nowIso(),
      updatedBy: principal.nodeId,
    };
    let snapshot = '';
    try {
      snapshot = JSON.stringify(this.modelLinkRecords);
    } catch {
      snapshot = '';
    }
    try {
      this.modelLinkRecords[LanTeamServer.linkKey(projectId, taskId)] = candidate;
      this.persistModelLinks();
    } catch (error) {
      if (snapshot !== '') {
        try {
          this.modelLinkRecords = JSON.parse(snapshot) as Record<string, LanTaskLinks>;
        } catch {
          // Keep original error.
        }
      }
      throw error;
    }
    return candidate;
  }

  private emitLanModelEvent(
    projectId: string,
    type: string,
    payload: Record<string, unknown>,
    principal: Principal,
  ): void {
    try {
      this.commitMutation(() => {
        const project = this.requireProject(projectId);
        this.appendProjectEvent(project, type, payload, principal);
        return true;
      });
    } catch {
      // The structured model row is authoritative; the LAN event mirror
      // also lands in lan-events.ndjson via appendProjectEvent best-effort.
    }
  }

  private requireExistingTask(projectId: string, taskId: string): void {
    const project = this.requireProject(projectId);
    if (!project.tasks.some((entry) => entry.id === taskId)) {
      throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
    }
  }

  private async handleCreateModelDecision(ctx: RequestContext, projectId: string): Promise<void> {
    const principal = this.requireAuth(ctx);
    const store = this.requireModelStore(projectId);
    const body = bodyRecord(await this.readBody(ctx));
    const taskId = stringField(body, ['taskId', 'task']);
    if (taskId !== undefined) {
      this.requireExistingTask(projectId, taskId);
    }
    let decision: LanModelDecision;
    try {
      decision = await store.createDecision(projectId, body as LanModelDecisionCreateInput, {
        role: principal.role,
        nodeId: principal.nodeId,
      } satisfies LanModelActor);
    } catch (error) {
      throw this.modelWriteError(error);
    }
    let links: LanTaskLinks | undefined;
    if (taskId !== undefined) {
      const contenderValues: unknown[] = [];
      for (const contender of decision.contenders) {
        if (isRecord(contender)) {
          contenderValues.push(
            contender.pr_urls,
            contender.prUrls,
            contender.pullRequests,
            contender.pull_requests,
            contender.summary,
          );
        }
      }
      const pullRequests = this.extractPrUrls([
        body.pullRequests,
        body.prs,
        body.prLinks,
        ...contenderValues,
      ]);
      links = this.mergeTaskLinksForModelWrite(projectId, taskId, principal, {
        outcomeIds: decision.outcomeId !== '' ? [decision.outcomeId] : undefined,
        decisionIds: [decision.id],
        ...(pullRequests.length > 0 ? { pullRequests } : {}),
      });
    }
    this.emitLanModelEvent(
      projectId,
      'decision_created',
      {
        decisionId: decision.id,
        outcomeId: decision.outcomeId,
        status: decision.status,
        ...(taskId !== undefined ? { taskId } : {}),
        summary: `Decision ${decision.id} created for outcome ${decision.outcomeId}`,
      },
      principal,
    );
    sendJson(ctx.res, 201, {
      ...decision,
      decision,
      projectId,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(links !== undefined ? { links, taskLinks: links } : {}),
    });
  }

  private async handleUpdateModelDecision(
    ctx: RequestContext,
    projectId: string,
    decisionId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const store = this.requireModelStore(projectId);
    const body = bodyRecord(await this.readBody(ctx));
    const taskId = stringField(body, ['taskId', 'task']);
    if (taskId !== undefined) {
      this.requireExistingTask(projectId, taskId);
    }
    let decision: LanModelDecision;
    try {
      decision = await store.updateDecision(
        projectId,
        decisionId,
        body as LanModelDecisionUpdateInput,
        { role: principal.role, nodeId: principal.nodeId } satisfies LanModelActor,
      );
    } catch (error) {
      throw this.modelWriteError(error);
    }
    let links: LanTaskLinks | undefined;
    if (taskId !== undefined) {
      links = this.mergeTaskLinksForModelWrite(projectId, taskId, principal, {
        outcomeIds: decision.outcomeId !== '' ? [decision.outcomeId] : undefined,
        decisionIds: [decision.id],
      });
    }
    this.emitLanModelEvent(
      projectId,
      'decision_updated',
      {
        decisionId: decision.id,
        outcomeId: decision.outcomeId,
        status: decision.status,
        version: decision.version,
        ...(taskId !== undefined ? { taskId } : {}),
        summary: `Decision ${decision.id} updated to version ${decision.version ?? '?'}`,
      },
      principal,
    );
    sendJson(ctx.res, 200, {
      ...decision,
      decision,
      projectId,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(links !== undefined ? { links, taskLinks: links } : {}),
    });
  }

  private async handleRecordModelEvidence(ctx: RequestContext, projectId: string): Promise<void> {
    const principal = this.requireAuth(ctx);
    const store = this.requireModelStore(projectId);
    const body = bodyRecord(await this.readBody(ctx));
    const taskId = stringField(body, ['taskId', 'task']);
    if (taskId !== undefined) {
      this.requireExistingTask(projectId, taskId);
    }
    let evidence: LanModelEvidence;
    try {
      evidence = await store.recordEvidence(projectId, body as LanModelEvidenceCreateInput, {
        role: principal.role,
        nodeId: principal.nodeId,
      } satisfies LanModelActor);
    } catch (error) {
      throw this.modelWriteError(error);
    }
    let links: LanTaskLinks | undefined;
    if (taskId !== undefined) {
      const metrics = isRecord(evidence.metrics) ? evidence.metrics : {};
      const pullRequests = this.extractPrUrls([
        body.pullRequests,
        body.prs,
        evidence.uri,
        metrics.prUrls,
        metrics.pr_urls,
        metrics.pullRequests,
      ]);
      const partial: Parameters<LanTeamServer['mergeTaskLinksForModelWrite']>[3] = {
        evidenceIds: [evidence.id],
        ...(pullRequests.length > 0 ? { pullRequests } : {}),
      };
      if (evidence.targetType === 'outcome') {
        partial.outcomeIds = [evidence.targetId];
      } else if (evidence.targetType === 'decision') {
        partial.decisionIds = [evidence.targetId];
      } else if (evidence.targetType === 'contender') {
        const separator = evidence.targetId.lastIndexOf(':');
        if (separator > 0) {
          partial.decisionIds = [evidence.targetId.slice(0, separator)];
        }
      }
      links = this.mergeTaskLinksForModelWrite(projectId, taskId, principal, partial);
    }
    this.emitLanModelEvent(
      projectId,
      'evidence_recorded',
      {
        evidenceId: evidence.id,
        targetType: evidence.targetType,
        targetId: evidence.targetId,
        result: evidence.result,
        ...(taskId !== undefined ? { taskId } : {}),
        summary: `Evidence ${evidence.id} recorded for ${evidence.targetType} ${evidence.targetId}`,
      },
      principal,
    );
    sendJson(ctx.res, 201, {
      ...evidence,
      evidence,
      projectId,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(links !== undefined ? { links, taskLinks: links } : {}),
    });
  }

  private dedupeStrings(values: readonly string[]): string[] {
    return [...new Set(values.filter((v) => typeof v === 'string' && v !== ''))];
  }

  private async handleAgentDmRoute(
    ctx: RequestContext,
    projectId: string,
    tail: string[],
  ): Promise<void> {
    // Auth + project checks mirror the legacy wrapper (same codes/messages).
    const principal = this.authenticate(ctx.req);
    if (principal === null) {
      sendJson(ctx.res, 401, {
        error: 'UNAUTHORIZED',
        message: 'A valid bearer token is required',
      });
      return;
    }
    if (this.findProject(projectId) === undefined) {
      sendJson(ctx.res, 404, { error: 'NOT_FOUND', message: `Unknown project: ${projectId}` });
      return;
    }

    const method = ctx.method;
    const sendErr = (status: number, error: string, message: string): void => {
      sendJson(ctx.res, status, { error, message });
    };
    const readDmBody = async (): Promise<Record<string, unknown> | null> => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of ctx.req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += buf.length;
        if (total > 64 * 1024) {
          throw new HttpError(413, {
            error: 'PAYLOAD_TOO_LARGE',
            message: 'Request body exceeds limit',
          });
        }
        chunks.push(buf);
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return {};
      try {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        return parsed as Record<string, unknown>;
      } catch {
        throw new HttpError(400, { error: 'BAD_REQUEST', message: 'invalid json' });
      }
    };

    try {
      // /api/lan/projects/:p/agents
      if (tail.length === 1 && tail[0] === 'agents') {
        if (method !== 'GET') return sendErr(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        const taskId = ctx.url.searchParams.get('taskId') || undefined;
        const result = this.agentDm.listAgents(projectId, taskId || undefined);
        sendJson(ctx.res, result.status, result.body);
        return;
      }
      // /api/lan/projects/:p/agents/register
      if (tail.length === 2 && tail[0] === 'agents' && tail[1] === 'register') {
        if (method !== 'POST') return sendErr(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        const body = await readDmBody();
        if (!body) return sendErr(400, 'BAD_REQUEST', 'JSON object body required');
        // Allow secret via header too.
        if (typeof body.agentSecret !== 'string') {
          const hs = getAgentSecret(ctx.req, null);
          if (hs) (body as Record<string, unknown>)._agentSecret = hs;
        } else {
          (body as Record<string, unknown>)._agentSecret = body.agentSecret;
        }
        const result = this.agentDm.register(projectId, principal, body);
        sendJson(ctx.res, result.status, result.body);
        return;
      }
      // /api/lan/projects/:p/agents/:agentId/links
      if (tail.length === 3 && tail[0] === 'agents' && tail[2] === 'links') {
        if (method !== 'POST') return sendErr(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        const agentId = tail[1] ?? '';
        const body = await readDmBody();
        if (!body) return sendErr(400, 'BAD_REQUEST', 'JSON object body required');
        const secret = getAgentSecret(ctx.req, body);
        const result = this.agentDm.linkTask(projectId, agentId, secret, body);
        sendJson(ctx.res, result.status, result.body);
        return;
      }
      // /api/lan/projects/:p/agents/:agentId
      if (tail.length === 2 && tail[0] === 'agents') {
        if (method !== 'GET') return sendErr(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        const agentId = tail[1] ?? '';
        const result = this.agentDm.getAgentPublic(projectId, agentId);
        sendJson(ctx.res, result.status, result.body);
        return;
      }
      // /api/lan/projects/:p/dm
      if (tail.length === 1 && tail[0] === 'dm') {
        if (method !== 'POST') return sendErr(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        const body = await readDmBody();
        if (!body) return sendErr(400, 'BAD_REQUEST', 'JSON object body required');
        const secret = getAgentSecret(ctx.req, body);
        const result = this.agentDm.sendDm(projectId, secret, body);
        sendJson(ctx.res, result.status, result.body);
        return;
      }
      // /api/lan/projects/:p/dm/inbox
      if (tail.length === 2 && tail[0] === 'dm' && tail[1] === 'inbox') {
        if (method !== 'GET') return sendErr(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        const agentId = getAgentIdHeader(ctx.req);
        if (!agentId) {
          return sendErr(403, 'FORBIDDEN', 'X-IntentMeans-Agent header is required');
        }
        const secret = getAgentSecret(ctx.req, null);
        if (!secret) {
          return sendErr(403, 'FORBIDDEN', 'X-IntentMeans-Agent-Secret header is required');
        }
        const since = parseDmSince(ctx.url.searchParams.get('since'));
        if (since === null)
          return sendErr(400, 'INVALID_INPUT', 'since must be a non-negative integer');
        const limit = parseDmLimit(ctx.url.searchParams.get('limit'));
        if (limit === null)
          return sendErr(400, 'INVALID_INPUT', 'limit must be a positive integer');
        const waitMs = parseDmWaitMs(ctx.url.searchParams.get('waitMs'));
        if (waitMs === null)
          return sendErr(400, 'INVALID_INPUT', 'waitMs must be a non-negative integer');
        this.agentDm.readInbox(
          projectId,
          agentId,
          secret,
          {
            since,
            limit,
            waitMs,
            excludeSelf: ctx.url.searchParams.get('excludeSelf') === '1',
          },
          ctx.req,
          ctx.res,
        );
        return;
      }
      // /api/lan/projects/:p/dm/threads/:threadId
      if (tail.length === 3 && tail[0] === 'dm' && tail[1] === 'threads') {
        if (method !== 'GET') return sendErr(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
        const agentId = getAgentIdHeader(ctx.req);
        if (!agentId) {
          return sendErr(403, 'FORBIDDEN', 'X-IntentMeans-Agent header is required');
        }
        const secret = getAgentSecret(ctx.req, null);
        if (!secret) {
          return sendErr(403, 'FORBIDDEN', 'X-IntentMeans-Agent-Secret header is required');
        }
        const threadId = tail[2] ?? '';
        const result = this.agentDm.readThread(projectId, threadId, agentId, secret);
        sendJson(ctx.res, result.status, result.body);
        return;
      }

      sendErr(404, 'NOT_FOUND', 'Route not found');
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(ctx.res, err.status, err.payload);
        return;
      }
      if (err && typeof err === 'object' && (err as { status?: number }).status === 413) {
        return sendErr(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds limit');
      }
      if (err && typeof err === 'object' && (err as { status?: number }).status === 400) {
        return sendErr(400, 'BAD_REQUEST', (err as Error).message || 'Bad request');
      }
      return sendErr(500, 'INTERNAL_ERROR', 'Internal server error');
    }
  }

  private async handleTaskContext(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    const task = project.tasks.find((entry) => entry.id === taskId);
    if (task === undefined) {
      throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
    }
    this.ensureTaskDefaults(task);
    const publicTask = cloneJson(task);
    const links = this.storedLinks(projectId, taskId);
    const parsedPrs = extractGithubPullRequestUrls(
      typeof task.description === 'string' ? task.description : null,
      typeof task.resultSummary === 'string' ? task.resultSummary : null,
    );
    const pullRequests = this.dedupeStrings([...links.pullRequests, ...parsedPrs]);

    let summary = null;
    let parentIntent = null;
    const outcomes: Array<Record<string, unknown>> = [];
    let decisions: Array<Record<string, unknown>> = [];
    let operatingMeans: Array<Record<string, unknown>> = [];
    let evidence: Array<Record<string, unknown>> = [];
    let constraints: Array<Record<string, unknown>> = [];
    let prEvaluations: Array<Record<string, unknown>> = [];
    let missingOutcomeIds: string[] = [];
    const inferredIds: string[] = [];

    const modelStore = this.modelStore;
    if (modelStore?.hasMapping(projectId)) {
      try {
        const store = modelStore;
        summary = await store.getProjectSummary(projectId);
        parentIntent = summary?.intent ?? null;
        const meansResult = await store.getMeans(projectId);
        const allEvidence = (await store.getEvidence(projectId))?.evidence ?? [];

        const hintPaths = this.dedupeStrings([...(task.filesHint ?? []), ...links.codePaths]);
        const overlaps = (prefix: string): boolean => {
          const clean = trimEndChars(prefix.trim(), '/');
          if (clean === '') {
            return false;
          }
          return hintPaths.some(
            (hint) =>
              hint === clean ||
              hint.startsWith(`${clean}/`) ||
              clean.startsWith(`${trimEndChars(hint, '/')}/`),
          );
        };
        for (const outcome of summary?.intent?.outcomes ?? []) {
          if (outcome.codePaths.some(overlaps)) {
            inferredIds.push(outcome.id);
          }
        }
        const wantedOutcomeIds = this.dedupeStrings([...links.outcomeIds, ...inferredIds]);
        const collectedDecisions: Array<Record<string, unknown>> = [];
        const collectedEvidence: Array<Record<string, unknown>> = [];
        const collectedConstraints: Array<Record<string, unknown>> = [];
        const collectedPrs: Array<Record<string, unknown>> = [];
        for (const outcomeId of wantedOutcomeIds) {
          const detail = await store.getOutcome(projectId, outcomeId);
          if (detail === null) {
            missingOutcomeIds.push(outcomeId);
            continue;
          }
          outcomes.push(detail.outcome as unknown as Record<string, unknown>);
          collectedDecisions.push(
            ...(detail.decisions as unknown as Array<Record<string, unknown>>),
          );
          collectedEvidence.push(...(detail.evidence as unknown as Array<Record<string, unknown>>));
          collectedConstraints.push(
            ...(detail.constraints as unknown as Array<Record<string, unknown>>),
          );
          collectedPrs.push(...(detail.prEvaluations as unknown as Array<Record<string, unknown>>));
        }
        missingOutcomeIds = this.dedupeStrings(missingOutcomeIds);
        const wantedDecisionIds = new Set([
          ...links.decisionIds,
          ...collectedDecisions.map((d) => String(d.id)),
        ]);
        const byId = <T extends Record<string, unknown>>(rows: T[]): T[] => {
          const seen = new Set<string>();
          return rows.filter((row) => {
            const id = String(row.id ?? '');
            if (seen.has(id)) {
              return false;
            }
            seen.add(id);
            return true;
          });
        };
        decisions =
          meansResult !== null
            ? (meansResult.decisions.filter((d) => wantedDecisionIds.has(d.id)) as unknown as Array<
                Record<string, unknown>
              >)
            : byId(collectedDecisions);
        operatingMeans =
          meansResult !== null
            ? ((links.meansKeys.length > 0
                ? meansResult.operatingMeans.filter((m) => links.meansKeys.includes(m.means_key))
                : meansResult.operatingMeans) as unknown as Array<Record<string, unknown>>)
            : [];
        const linkedEvidence = allEvidence.filter((row) => links.evidenceIds.includes(row.id));
        evidence = byId([
          ...(collectedEvidence as Array<Record<string, unknown>>),
          ...(linkedEvidence as unknown as Array<Record<string, unknown>>),
        ]);
        constraints = byId(collectedConstraints);
        prEvaluations = collectedPrs;
      } catch (error) {
        throw this.modelUnavailable(error);
      }
    }

    const codePaths = this.dedupeStrings([
      ...links.codePaths,
      ...(task.filesHint ?? []),
      ...outcomes.flatMap((outcome) =>
        Array.isArray(outcome.codePaths) ? (outcome.codePaths as string[]) : [],
      ),
    ]);
    const linkedOutcomeSet = new Set(links.outcomeIds);
    const inferredSet = new Set(inferredIds);
    const payload = {
      projectId,
      taskId,
      task: publicTask,
      intentLabel: task.intentId ?? links.intentLabel,
      intentId: task.intentId ?? links.intentLabel,
      links,
      taskLinks: links,
      parentIntent,
      intent: parentIntent,
      lanIntent: project.intent,
      approvalStatus: summary?.approvalStatus ?? 'none',
      approved: summary?.approved === true,
      model:
        summary !== null
          ? {
              mapped: true,
              modelProjectId: summary.modelProjectId,
              repoFullName: summary.repoFullName,
              intentVersion: parentIntent?.version ?? null,
              approvalStatus: summary.approvalStatus,
              approved: summary.approved,
              counts: summary.counts,
              repos: summary.repos,
              boundedContexts: summary.boundedContexts,
            }
          : { mapped: false, modelProjectId: null },
      outcomes,
      linkedOutcomes: outcomes.filter((o) => linkedOutcomeSet.has(String(o.id))),
      inferredOutcomes: outcomes.filter(
        (o) => inferredSet.has(String(o.id)) && !linkedOutcomeSet.has(String(o.id)),
      ),
      missingOutcomeIds,
      decisions,
      means: operatingMeans,
      operatingMeans,
      evidence,
      constraints,
      pullRequests,
      prLinks: pullRequests,
      prEvaluations,
      codePaths,
      watchPaths: outcomes.flatMap((outcome) =>
        Array.isArray(outcome.watchPaths) ? outcome.watchPaths : [],
      ),
      execution: publicTask.execution ?? null,
      lastProgressAt: publicTask.lastProgressAt ?? null,
      progress: publicTask.progress ?? [],
      directives: publicTask.directives ?? [],
      unackedDirectives: getUnackedDirectives(publicTask.directives),
      handoffs: publicTask.handoffs ?? [],
      pendingHandoff: publicTask.pendingHandoff ?? null,
      failedApproaches: publicTask.failedApproaches ?? [],
      readiness: assessTaskReadiness(
        publicTask as { title?: string; description?: string | null; ready?: boolean | null },
      ),
      stall: assessTaskStall(publicTask, {
        nowMs: this.nowMs(),
        staleLease: this.isTaskStale(task),
      }),
      coordination: summarizeTaskCoordination(publicTask, {
        nowMs: this.nowMs(),
        staleLease: this.isTaskStale(task),
      }),
    };
    // Stable revision token: volatile fields (stall assessedAt) must not bust the cache.
    const stable = {
      projectId,
      taskId,
      taskVersion: publicTask.version,
      taskUpdatedAt: publicTask.updatedAt,
      taskStatus: publicTask.status,
      linksVersion: links.version ?? 0,
      linksUpdatedAt: links.updatedAt ?? '',
      projectSeq: project.seq,
      progressCount: Array.isArray(publicTask.progress) ? publicTask.progress.length : 0,
      directivesCount: Array.isArray(publicTask.directives) ? publicTask.directives.length : 0,
      handoffsCount: Array.isArray(publicTask.handoffs) ? publicTask.handoffs.length : 0,
      failedApproachesCount: Array.isArray(publicTask.failedApproaches)
        ? publicTask.failedApproaches.length
        : 0,
      lastProgressAt: publicTask.lastProgressAt ?? null,
      pendingHandoffId: publicTask.pendingHandoff?.id ?? null,
    };
    const kernelCacheToken = createHash('sha256')
      .update(JSON.stringify(stable))
      .digest('hex')
      .slice(0, 32);
    // Linked agent identities are surfaced in context (no secrets/notes/DM content).
    // The cache token is combined so a link/unlink/session change busts client caches.
    let linkedAgents: ReturnType<typeof linkedAgentsForTask> = [];
    try {
      linkedAgents = linkedAgentsForTask(
        this.agentDm.agentsForProject(projectId),
        taskId,
        publicTask,
        projectId,
      );
    } catch {
      // Never break context on augmentation failure.
      linkedAgents = [];
    }
    const cacheToken = combinedDmCacheToken(kernelCacheToken, linkedAgents);
    const ifNoneMatch =
      ctx.url.searchParams.get('ifNoneMatch') ??
      ctx.url.searchParams.get('cacheToken') ??
      ctx.req.headers['if-none-match'];
    if (
      typeof ifNoneMatch === 'string' &&
      ifNoneMatch.replace(/^W\/"|"$/g, '').replace(/^"|"$/g, '') === cacheToken
    ) {
      sendJson(ctx.res, 200, {
        projectId,
        taskId,
        unchanged: true,
        cacheToken,
        revision: cacheToken,
        linkedAgents,
      });
      return;
    }
    sendJson(ctx.res, 200, {
      ...payload,
      cacheToken,
      revision: cacheToken,
      unchanged: false,
      linkedAgents,
    });
  }

  private async handleGetTaskLinks(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    if (!project.tasks.some((entry) => entry.id === taskId)) {
      throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
    }
    const links = this.storedLinks(projectId, taskId);
    sendJson(ctx.res, 200, { projectId, taskId, links, taskLinks: links });
  }

  private parseLinkList(
    body: Record<string, unknown>,
    keys: readonly string[],
    field: string,
  ): string[] | undefined {
    for (const key of keys) {
      if (!Object.hasOwn(body, key)) {
        continue;
      }
      const raw = body[key];
      const values: unknown[] = Array.isArray(raw)
        ? raw
        : typeof raw === 'string'
          ? raw
              .split(',')
              .map((e) => e.trim())
              .filter((e) => e !== '')
          : [];
      if (!Array.isArray(raw) && typeof raw !== 'string') {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `${field} must be an array of strings`,
        });
      }
      const out: string[] = [];
      for (const entry of values) {
        if (typeof entry !== 'string' || entry.trim() === '' || entry.trim().length > 512) {
          throw new HttpError(400, {
            error: 'VALIDATION_ERROR',
            message: `${field} entries must be non-empty strings`,
          });
        }
        if (!out.includes(entry.trim())) {
          out.push(entry.trim());
        }
      }
      return out;
    }
    return undefined;
  }

  private async handlePutTaskLinks(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    // Links are relationships only: they can never carry intent content or
    // approval changes, for any role. Reject attempts explicitly.
    const forbidden = [
      'approvalStatus',
      'approved',
      'approve',
      'approval',
      'purpose',
      'endState',
      'end_state',
      'forbidden',
      'unlocked',
      'intentVersion',
      'actorId',
      'actor_id',
    ];
    for (const key of forbidden) {
      if (Object.hasOwn(body, key)) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `Field "${key}" cannot be changed through task links`,
        });
      }
    }
    if (isRecord(body.intent)) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'Intent content cannot be changed through task links',
      });
    }
    const project = this.requireProject(projectId);
    if (!project.tasks.some((entry) => entry.id === taskId)) {
      throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
    }
    const outcomeIds = this.parseLinkList(body, ['outcomeIds', 'outcomes'], 'outcomeIds');
    const decisionIds = this.parseLinkList(body, ['decisionIds', 'decisions'], 'decisionIds');
    const meansKeys = this.parseLinkList(body, ['meansKeys', 'means'], 'meansKeys');
    const evidenceIds = this.parseLinkList(body, ['evidenceIds', 'evidence'], 'evidenceIds');
    const rawPrs = this.parseLinkList(body, ['pullRequests', 'prs', 'prLinks'], 'pullRequests');
    let pullRequests: string[] | undefined;
    if (rawPrs !== undefined) {
      pullRequests = [];
      for (const raw of rawPrs) {
        const normalized = normalizeGithubPullRequestUrl(raw);
        if (normalized === null) {
          throw new HttpError(400, {
            error: 'VALIDATION_ERROR',
            message: `Invalid pull request URL "${raw}": expected https://github.com/<owner>/<repo>/pull/<n>`,
          });
        }
        if (!pullRequests.includes(normalized)) {
          pullRequests.push(normalized);
        }
      }
    }
    const rawCodePaths = this.parseLinkList(body, ['codePaths', 'code'], 'codePaths');
    let codePaths: string[] | undefined;
    if (rawCodePaths !== undefined) {
      codePaths = normalizeFilesStrict(rawCodePaths, 'codePaths');
    }
    let intentLabel: string | null | undefined;
    if (Object.hasOwn(body, 'intentLabel')) {
      intentLabel =
        body.intentLabel === null
          ? null
          : typeof body.intentLabel === 'string' && body.intentLabel.trim() !== ''
            ? body.intentLabel.trim().slice(0, MAX_TASK_INTENT_ID_LENGTH)
            : (() => {
                throw new HttpError(400, {
                  error: 'VALIDATION_ERROR',
                  message: 'intentLabel must be a non-empty string or null',
                });
              })();
    } else if (Object.hasOwn(body, 'intentId') && typeof body.intentId === 'string') {
      intentLabel = body.intentId.trim() || null;
    }

    const modeRaw = stringField(body, ['mode']) ?? ctx.url.searchParams.get('mode') ?? undefined;
    if (
      modeRaw !== undefined &&
      modeRaw !== 'merge' &&
      modeRaw !== 'replace' &&
      modeRaw !== 'add' &&
      modeRaw !== 'append'
    ) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'mode must be "merge" or "replace"',
      });
    }
    // PUT/POST keep the historical per-field replace behaviour; PATCH (or
    // mode:"merge" / merge:true) unions provided lists into the stored
    // lists so adding a PR link cannot wipe outcome/decision links.
    const mergeMode =
      modeRaw !== undefined ? modeRaw !== 'replace' : body.merge === true || ctx.method === 'PATCH';

    const provided: LanTaskLinksInput = {
      ...(outcomeIds !== undefined ? { outcomeIds } : {}),
      ...(decisionIds !== undefined ? { decisionIds } : {}),
      ...(meansKeys !== undefined ? { meansKeys } : {}),
      ...(evidenceIds !== undefined ? { evidenceIds } : {}),
      ...(pullRequests !== undefined ? { pullRequests } : {}),
      ...(codePaths !== undefined ? { codePaths } : {}),
      ...(intentLabel !== undefined ? { intentLabel } : {}),
    };
    const referencesModel =
      (outcomeIds?.length ?? 0) > 0 ||
      (decisionIds?.length ?? 0) > 0 ||
      (meansKeys?.length ?? 0) > 0 ||
      (evidenceIds?.length ?? 0) > 0;
    if (referencesModel) {
      if (this.modelStore === null || !this.modelStore.hasMapping(projectId)) {
        throw new HttpError(400, {
          error: 'MODEL_NOT_CONFIGURED',
          message:
            'Cannot validate model references: no full-model database is configured for this project',
        });
      }
      let errors: string[];
      try {
        errors = await this.modelStore.validateLinks(projectId, provided);
      } catch (error) {
        throw this.modelUnavailable(error);
      }
      if (errors.length > 0) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: errors.join('; '),
          errors,
        });
      }
    }

    const existing = this.storedLinks(projectId, taskId);
    const unionOrReplace = (
      current: string[],
      incoming: string[] | undefined,
    ): string[] | undefined => {
      if (incoming === undefined) {
        return undefined;
      }
      return mergeMode ? this.dedupeStrings([...current, ...incoming]) : incoming;
    };
    const mergedOutcomeIds = unionOrReplace(existing.outcomeIds, outcomeIds);
    const mergedDecisionIds = unionOrReplace(existing.decisionIds, decisionIds);
    const mergedMeansKeys = unionOrReplace(existing.meansKeys, meansKeys);
    const mergedEvidenceIds = unionOrReplace(existing.evidenceIds, evidenceIds);
    const mergedPullRequests = unionOrReplace(existing.pullRequests, pullRequests);
    const mergedCodePaths = unionOrReplace(existing.codePaths, codePaths);
    const candidate: LanTaskLinks = {
      ...existing,
      ...(mergedOutcomeIds !== undefined ? { outcomeIds: mergedOutcomeIds } : {}),
      ...(mergedDecisionIds !== undefined ? { decisionIds: mergedDecisionIds } : {}),
      ...(mergedMeansKeys !== undefined ? { meansKeys: mergedMeansKeys } : {}),
      ...(mergedEvidenceIds !== undefined ? { evidenceIds: mergedEvidenceIds } : {}),
      ...(mergedPullRequests !== undefined ? { pullRequests: mergedPullRequests } : {}),
      ...(mergedCodePaths !== undefined ? { codePaths: mergedCodePaths } : {}),
      ...(intentLabel !== undefined && !(mergeMode && intentLabel === null) ? { intentLabel } : {}),
      version: existing.version + 1,
      updatedAt: this.nowIso(),
      updatedBy: principal.nodeId,
    };
    let snapshot = '';
    try {
      snapshot = JSON.stringify(this.modelLinkRecords);
    } catch {
      snapshot = '';
    }
    try {
      this.modelLinkRecords[LanTeamServer.linkKey(projectId, taskId)] = candidate;
      this.persistModelLinks();
    } catch (error) {
      if (snapshot !== '') {
        try {
          this.modelLinkRecords = JSON.parse(snapshot) as Record<string, LanTaskLinks>;
        } catch {
          // Keep original error.
        }
      }
      throw error;
    }
    try {
      this.appendNdjson({
        type: 'task_links_updated',
        projectId,
        taskId,
        version: candidate.version,
        at: candidate.updatedAt,
      });
    } catch {
      // Audit log is best-effort relative to durable links file.
    }
    sendJson(ctx.res, 200, {
      projectId,
      taskId,
      links: candidate,
      taskLinks: candidate,
    });
  }

  private async handlePairCreate(ctx: RequestContext): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const ttlSeconds = clampPairingTtlSeconds(body);
    const created = this.commitMutation(() => {
      this.requireOwner(ctx, 'Owner role required to create pairing codes');
      const pairingId = `pair_${randomHex(12)}`;
      const code = randomHex(12);
      const expiresAtMs = this.nowMs() + ttlSeconds * 1000;
      const record: PairingRecord = {
        pairingId,
        codeHash: hashToken(code),
        role: 'agent-worker',
        createdAt: this.nowIso(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresAtMs,
        usedAt: null,
      };
      this.state.pairings.push(record);
      return {
        pairingId,
        code,
        expiresAt: record.expiresAt,
        expiresAtMs,
        createdAt: record.createdAt,
      };
    });
    try {
      this.appendNdjson({
        type: 'pairing_created',
        pairingId: created.pairingId,
        expiresAt: created.expiresAt,
        at: created.createdAt,
      });
    } catch {
      // Audit log is best-effort relative to durable state.
    }
    sendJson(ctx.res, 201, {
      pairingId: created.pairingId,
      code: created.code,
      expiresAt: created.expiresAt,
      expiresAtMs: created.expiresAtMs,
      role: 'agent-worker',
    } satisfies LanPairCreateResult & { expiresAtMs: number });
  }

  private checkPairExchangeRateLimit(ctx: RequestContext): void {
    const ip = ctx.req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const recent = (this.pairExchangeAttempts.get(ip) ?? []).filter(
      (timestamp) => now - timestamp < PAIR_EXCHANGE_WINDOW_MS,
    );
    if (recent.length >= PAIR_EXCHANGE_RATE_LIMIT) {
      this.pairExchangeAttempts.set(ip, recent);
      throw new HttpError(429, {
        error: 'RATE_LIMITED',
        message: 'Too many pairing exchange attempts; retry after the rate-limit window',
      });
    }
    recent.push(now);
    this.pairExchangeAttempts.set(ip, recent);
  }

  private async handlePairExchange(ctx: RequestContext): Promise<void> {
    this.checkPairExchangeRateLimit(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const code = stringField(body, ['code', 'pairingCode']);
    if (code === undefined) {
      throw new HttpError(400, { error: 'VALIDATION_ERROR', message: 'Pairing code is required' });
    }
    const agentsInput =
      body.agents ?? body.report ?? body.discovery ?? body.agentReport ?? body.agentDiscovery ?? [];
    const platform =
      stringField(body, ['platform']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['platform']) : undefined);
    const arch =
      stringField(body, ['arch']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['arch']) : undefined);
    try {
      assertNoSecretsInReport(agentsInput);
      if (body.report !== undefined && body.agents !== undefined) {
        assertNoSecretsInReport(body.report);
      }
      // nodeName, hostname, platform, and arch are stored on the node, so
      // scan them explicitly even when the agents payload is clean.
      assertNoSecretsInReport({
        nodeName: stringField(body, ['nodeName', 'name']) ?? '',
        hostname:
          stringField(body, ['hostname']) ??
          (isRecord(agentsInput) ? stringField(agentsInput, ['hostname']) : undefined) ??
          '',
        platform: platform ?? '',
        arch: arch ?? '',
      });
    } catch {
      throw new HttpError(400, {
        error: 'SECRET_DETECTED',
        message: 'Pairing payload contains a forbidden secret pattern',
      });
    }
    assertSafePlatformArchToken(platform, 'platform');
    assertSafePlatformArchToken(arch, 'arch');
    const result = this.commitMutation(() => {
      const presentedHash = hashToken(code);
      const pairing = this.state.pairings.find((entry) => safeEqual(presentedHash, entry.codeHash));
      if (pairing === undefined) {
        throw new HttpError(401, {
          error: 'INVALID_PAIRING_CODE',
          message: 'Pairing code is invalid',
        });
      }
      if (pairing.usedAt !== null) {
        throw new HttpError(410, {
          error: 'PAIRING_CODE_USED',
          message: 'Pairing code has already been used',
        });
      }
      if (pairing.expiresAtMs <= this.nowMs()) {
        throw new HttpError(410, {
          error: 'PAIRING_CODE_EXPIRED',
          message: 'Pairing code has expired',
        });
      }
      // Consume the code in the same synchronous step as node creation so a
      // code can never be redeemed twice.
      pairing.usedAt = this.nowIso();
      const nodeId = `node_${randomHex(12)}`;
      const token = `im_lan_${randomHex(32)}`;
      const now = this.nowIso();
      const hostname =
        stringField(body, ['hostname']) ??
        (isRecord(agentsInput) ? stringField(agentsInput, ['hostname']) : undefined) ??
        '';
      const node: InternalNode = {
        nodeId,
        nodeName: stringField(body, ['nodeName', 'name']) ?? 'unknown-node',
        hostname,
        platform: platform ?? '',
        arch: arch ?? '',
        agents: extractAgentList(agentsInput),
        ...('capabilities' in body
          ? { capabilities: this.parseCapabilitiesInput(body.capabilities) }
          : 'cap' in body
            ? { capabilities: this.parseCapabilitiesInput(body.cap) }
            : {}),
        role: 'agent-worker',
        tokenHash: hashToken(token),
        createdAt: now,
        lastSeenAt: now,
        revoked: false,
      };
      this.state.nodes.push(node);
      const payload: LanPairExchangeResult = {
        nodeId,
        token,
        role: 'agent-worker',
        projects: this.state.projects.map((project) => this.publicProject(project)),
        credentials: { nodeId, token, role: 'agent-worker' },
        node: this.publicNode(node),
      };
      return { payload, nodeId, now };
    });
    try {
      this.appendNdjson({ type: 'node_joined', nodeId: result.nodeId, at: result.now });
    } catch {
      // Audit log is best-effort relative to durable state.
    }
    sendJson(ctx.res, 201, result.payload);
  }

  private async handleCreateProject(ctx: RequestContext): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireOwner(ctx, 'Owner role required to create projects');
      const rawId =
        stringField(body, ['id', 'projectId', 'slug']) ?? stringField(body, ['name', 'title']);
      const id = projectIdFromInput(rawId);
      if (id === null) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'Project id or name is required',
        });
      }
      if (this.findProject(id) !== undefined) {
        throw new HttpError(409, {
          error: 'PROJECT_EXISTS',
          message: `Project "${id}" already exists`,
          project: this.publicProject(this.requireProject(id)),
        });
      }
      const name = stringField(body, ['name', 'title']) ?? id;
      const project = this.newProject(id, name);
      this.state.projects.push(project);
      this.appendProjectEvent(project, 'project_created', { name }, principal);
      return {
        ...this.publicProject(project),
        project: this.publicProject(project),
      };
    });
    sendJson(ctx.res, 201, result);
  }

  private intentContent(body: Record<string, unknown>): string | null {
    const direct = stringField(body, ['content', 'summary', 'description', 'text', 'body']);
    if (direct !== undefined) {
      return direct;
    }
    if (isRecord(body.intent)) {
      return (
        stringField(body.intent, ['content', 'summary', 'description', 'text', 'body']) ?? null
      );
    }
    return null;
  }

  private async handleUpsertIntent(ctx: RequestContext, projectId: string): Promise<void> {
    const rawBody = bodyRecord(await this.readBody(ctx));
    const body: Record<string, unknown> = isRecord(rawBody.intent)
      ? { ...rawBody.intent, ...rawBody }
      : rawBody;
    if (isRecord(body.intent)) {
      delete body.intent;
    }
    const result = this.commitMutation(() => {
      const principal = this.requireOwner(
        ctx,
        'Intent changes require human owner approval; workers should submit a proposal via POST /intent-proposals (proposalKind "intent") instead',
      );
      const project = this.requireProject(projectId);
      const existing = project.intent;
      const currentVersion = existing?.version ?? 0;
      const expected = numberField(body, ['expectedVersion']);
      if (expected !== undefined && expected !== currentVersion) {
        throw new HttpError(409, {
          error: 'VERSION_CONFLICT',
          message: `Stale expectedVersion ${expected}; current version is ${currentVersion}`,
          currentVersion,
          current: existing,
        });
      }
      const now = this.nowIso();
      const status =
        stringField(body, ['status']) ??
        (body.action === 'approve' || body.approve === true ? 'approved' : 'active');
      const intent: LanIntentRecord = {
        ...(cloneJson(body) as Record<string, unknown>),
        id: stringField(body, ['id']) ?? existing?.id ?? `intent_${randomHex(12)}`,
        projectId,
        version: currentVersion + 1,
        title: stringField(body, ['title', 'name']) ?? existing?.title ?? null,
        content: this.intentContent(body) ?? existing?.content ?? null,
        status,
        updatedBy: principal.nodeId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      delete intent.expectedVersion;
      project.intent = intent;
      this.appendProjectEvent(
        project,
        'intent_updated',
        { intentId: intent.id, version: intent.version, status: intent.status },
        principal,
      );
      return { status: existing === null ? 201 : 200, payload: { ...intent, intent, projectId } };
    });
    sendJson(ctx.res, result.status, result.payload);
  }

  private async handleCreateProposal(ctx: RequestContext, projectId: string): Promise<void> {
    const rawBody = bodyRecord(await this.readBody(ctx));
    const body: Record<string, unknown> = isRecord(rawBody.intent)
      ? { ...rawBody.intent, ...rawBody }
      : rawBody;
    if (isRecord(body.intent)) {
      delete body.intent;
    }
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const now = this.nowIso();
      const rationale = stringField(body, ['rationale']) ?? null;
      const proposalKindRaw = stringField(body, ['proposalKind', 'proposal_kind']);
      if (
        proposalKindRaw !== undefined &&
        proposalKindRaw !== 'intent' &&
        proposalKindRaw !== 'high_risk_means'
      ) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'proposalKind must be "intent" or "high_risk_means"',
        });
      }
      const targetDecisionId =
        stringField(body, ['targetDecisionId', 'target_decision_id', 'decisionId']) ?? null;
      // Strict allowlist: the id is always minted here and every other
      // client-supplied field (approvedBy, a forged status/proposedBy,
      // arbitrary extras) is ignored so a worker cannot forge the human
      // approval gate by smuggling fields into the stored proposal. The
      // only extra allowlisted fields are proposalKind/targetDecisionId,
      // which let workers formally propose certifying, retiring, or
      // changing a certified decision for owner approval.
      const proposal: LanIntentProposal = {
        id: `proposal_${randomHex(12)}`,
        projectId,
        status: 'pending_human_approval',
        proposedBy: principal.nodeId,
        nodeId: principal.nodeId,
        agentId: stringField(body, ['agentId', 'agent']) ?? null,
        title: stringField(body, ['title', 'name']) ?? null,
        content: this.intentContent(body) ?? rationale,
        rationale,
        proposalKind: proposalKindRaw ?? 'intent',
        targetDecisionId,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      project.proposals.push(proposal);
      this.appendProjectEvent(
        project,
        'intent_proposal_created',
        {
          proposalId: proposal.id,
          agentId: proposal.agentId,
          proposalKind: proposal.proposalKind,
          targetDecisionId: proposal.targetDecisionId,
        },
        principal,
      );
      return { ...proposal, proposal, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private claimFilesFromBody(body: Record<string, unknown>): string[] {
    const files = normalizeFilesStrict(body.files ?? body.paths ?? body.path ?? body.file, 'files');
    if (files.length === 0) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'At least one file path is required to create a claim',
      });
    }
    return files;
  }

  private claimTtlFromBody(body: Record<string, unknown>): number {
    const ttl = numberField(body, ['ttlMs', 'expiresInMs']);
    if (ttl === undefined) {
      return DEFAULT_CLAIM_TTL_MS;
    }
    if (!Number.isInteger(ttl) || ttl <= 0) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'ttlMs must be a positive integer number of milliseconds',
      });
    }
    return Math.min(ttl, MAX_CLAIM_TTL_MS);
  }

  private async handleCreateClaim(ctx: RequestContext, projectId: string): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const files = this.claimFilesFromBody(body);
      const agentId = stringField(body, ['agentId', 'agent']) ?? principal.nodeId;
      const conflicts = this.claimConflicts(project, files, agentId, principal.nodeId);
      if (conflicts.length > 0) {
        throw new HttpError(409, {
          error: 'CLAIM_CONFLICT',
          message: 'One or more requested files are already claimed by another node or agent',
          conflicts,
        });
      }
      const ttlMs = this.claimTtlFromBody(body);
      const now = this.nowIso();
      const claim: LanClaimRecord = {
        id: `claim_${randomHex(12)}`,
        claimId: '',
        projectId,
        nodeId: principal.nodeId,
        agentId,
        worktree: stringField(body, ['worktree']) ?? '',
        branch: stringField(body, ['branch']) ?? '',
        files,
        status: 'active',
        version: 1,
        ttlMs,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(this.nowMs() + ttlMs).toISOString(),
      };
      claim.claimId = claim.id;
      project.claims.push(claim);
      this.appendProjectEvent(
        project,
        'claim_created',
        { claimId: claim.id, agentId, branch: claim.branch, files },
        principal,
      );
      return { ...claim, claim, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private findClaim(project: InternalProject, claimId: string): LanClaimRecord {
    const claim = project.claims.find((entry) => entry.id === claimId);
    if (claim === undefined) {
      throw new HttpError(404, { error: 'CLAIM_NOT_FOUND', message: 'Claim was not found' });
    }
    return claim;
  }

  private async handlePatchClaim(
    ctx: RequestContext,
    projectId: string,
    claimId: string,
  ): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const claim = this.findClaim(project, claimId);
      this.enforceClaimOwnership(claim, principal);
      if (claim.status === 'released') {
        throw new HttpError(409, {
          error: 'CLAIM_RELEASED',
          message: 'Cannot patch a released claim',
        });
      }
      this.expectVersion(ctx, body, claim.version, claim);
      const nextFiles =
        body.files !== undefined || body.paths !== undefined || body.path !== undefined
          ? this.claimFilesFromBody(body)
          : claim.files;
      const nextAgentId = stringField(body, ['agentId', 'agent']) ?? claim.agentId;
      // Recheck overlap on every patch (not only when files change): an
      // agent-only change can move this claim into another holder's files.
      const conflicts = this.claimConflicts(
        project,
        nextFiles,
        nextAgentId,
        claim.nodeId,
        claim.id,
      );
      if (conflicts.length > 0) {
        throw new HttpError(409, {
          error: 'CLAIM_CONFLICT',
          message: 'One or more requested files are already claimed by another node or agent',
          conflicts,
        });
      }
      const branch = stringField(body, ['branch']);
      if (branch !== undefined) {
        claim.branch = branch;
      }
      const worktree = stringField(body, ['worktree']);
      if (worktree !== undefined) {
        claim.worktree = worktree;
      }
      claim.agentId = nextAgentId;
      claim.files = nextFiles;
      const ttl = numberField(body, ['ttlMs', 'expiresInMs']);
      if (ttl !== undefined) {
        const ttlMs = this.claimTtlFromBody(body);
        claim.ttlMs = ttlMs;
        claim.expiresAt = new Date(this.nowMs() + ttlMs).toISOString();
      }
      claim.version += 1;
      claim.updatedAt = this.nowIso();
      this.appendProjectEvent(
        project,
        'claim_updated',
        { claimId: claim.id, version: claim.version, files: claim.files, branch: claim.branch },
        principal,
      );
      return { ...claim, claim, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleDeleteClaim(
    ctx: RequestContext,
    projectId: string,
    claimId: string,
  ): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const claim = this.findClaim(project, claimId);
      this.enforceClaimOwnership(claim, principal);
      this.expectVersion(ctx, body, claim.version, claim);
      claim.status = 'released';
      claim.releasedAt = this.nowIso();
      claim.version += 1;
      claim.updatedAt = claim.releasedAt;
      this.appendProjectEvent(
        project,
        'claim_released',
        { claimId: claim.id, version: claim.version },
        principal,
      );
      return { ok: true, claim, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleCreateTask(ctx: RequestContext, projectId: string): Promise<void> {
    // Authenticate before reading the body or entering commitMutation so
    // unauthenticated requests fail fast without snapshotting state.
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const description = this.boundedStringField(
        body,
        ['description'],
        'description',
        MAX_TASK_DESCRIPTION_LENGTH,
      );
      const title =
        this.boundedStringField(
          body,
          ['title', 'name', 'summary'],
          'title',
          MAX_TASK_TITLE_LENGTH,
        ) ?? description;
      this.assertBoundedLength(title, 'title', MAX_TASK_TITLE_LENGTH);
      if (title === undefined) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'Task title is required',
        });
      }
      // A non-owner worker may not pre-assign a task to any node, even
      // itself; workers must use the claim/claim-next endpoints instead.
      // Supplying null/absent (an unassigned task) is allowed.
      let assignedNodeId: string | null = null;
      if (body.assignedNodeId !== null && body.assignedNodeId !== undefined) {
        if (typeof body.assignedNodeId !== 'string') {
          throw new HttpError(400, {
            error: 'VALIDATION_ERROR',
            message: 'assignedNodeId must be a string',
          });
        }
        const requestedNodeId = body.assignedNodeId.trim();
        if (requestedNodeId !== '') {
          if (principal.role !== 'owner') {
            throw new HttpError(403, {
              error: 'FORBIDDEN',
              message: 'Workers may not assign a task; use claim/claim-next instead',
            });
          }
          this.assertBoundedLength(requestedNodeId, 'assignedNodeId', MAX_TASK_INTENT_ID_LENGTH);
          assignedNodeId = requestedNodeId;
        }
      }
      const preferredAgent = this.parseTaskRequiredAgent(body, 'preferredAgent');
      const requiredAgent = this.parseTaskRequiredAgent(body, 'requiredAgent');
      const intentId = this.parseTaskIntentId(body);
      const priority = this.parseTaskPriority(body);
      const requiredCapabilities = this.parseTaskRequiredCapabilities(body);
      const filesHint = this.parseTaskFilesHint(body);
      const status = this.boundedStringField(body, ['status'], 'status', MAX_TASK_STATUS_LENGTH);
      if (status !== undefined && !VALID_LAN_TASK_STATUS_SET.has(status)) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `status must be one of: ${LAN_TASK_STATUSES.join(', ')}`,
        });
      }
      const assignedAgent = this.boundedStringField(
        body,
        ['assignedAgent', 'agentId', 'agent'],
        'assignedAgent',
        MAX_TASK_AGENT_LENGTH,
      );
      const resultSummary = this.boundedStringField(
        body,
        ['resultSummary'],
        'resultSummary',
        MAX_TASK_SUMMARY_LENGTH,
      );
      const now = this.nowIso();
      const taskId = `task_${randomHex(12)}`;
      // Lifecycle timestamps are generated server-side from the effective
      // status; client-supplied claimedAt/completedAt values are ignored.
      const effectiveStatus = status ?? 'open';
      const claimedAt =
        effectiveStatus === 'claimed' ||
        effectiveStatus === 'in_progress' ||
        effectiveStatus === 'completed' ||
        effectiveStatus === 'failed'
          ? now
          : null;
      const completedAt =
        effectiveStatus === 'completed' || effectiveStatus === 'failed' ? now : null;
      const leaseMs =
        effectiveStatus === 'claimed' || effectiveStatus === 'in_progress'
          ? DEFAULT_TASK_LEASE_MS
          : null;
      const leaseExpiresAt =
        leaseMs !== null ? new Date(Date.parse(now) + leaseMs).toISOString() : null;
      // Explicit allowlist only: unknown body properties (e.g. accidental
      // secrets) are never persisted or echoed via the spread of `body`.
      const task: LanTaskRecord = {
        id: taskId,
        taskId,
        projectId,
        title,
        description: description ?? null,
        status: status ?? 'open',
        preferredAgent,
        requiredAgent,
        intentId,
        priority,
        requiredCapabilities,
        filesHint,
        claimedAt,
        completedAt,
        leaseMs,
        leaseExpiresAt,
        stale: false,
        assignedAgent: assignedAgent ?? null,
        assignedNodeId,
        resultSummary: resultSummary ?? null,
        ready: typeof body.ready === 'boolean' ? body.ready : undefined,
        failedApproaches: [],
        version: 1,
        createdBy: principal.nodeId,
        createdAt: now,
        updatedAt: now,
      };
      this.ensureTaskDefaults(task);
      // Re-assert the validated queue fields after defaults/backfill.
      task.intentId = intentId;
      task.priority = priority;
      task.requiredCapabilities = requiredCapabilities;
      task.requiredAgent = requiredAgent;
      task.preferredAgent = preferredAgent;
      task.filesHint = filesHint;
      project.tasks.push(task);
      this.appendProjectEvent(
        project,
        'task_created',
        { taskId, title, status: task.status },
        principal,
      );
      return { ...task, task, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private async handlePatchTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = project.tasks.find((entry) => entry.id === taskId);
      if (task === undefined) {
        throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
      }
      this.ensureTaskDefaults(task);
      // Ownership enforcement for non-owner workers:
      // - a claimed/assigned task may only be patched by its assignee;
      // - an open task may only be patched by its creator;
      // - scheduling fields may only be altered by the creator (and
      //   never on an actively claimed task);
      // - assignedNodeId may not be set to any non-null value by a
      //   non-owner, regardless of the task status (even to oneself) -
      //   workers must use the claim/claim-next endpoints instead.
      //   Setting it to null is allowed only on a task already assigned
      //   to the principal (unassigning oneself).
      if (principal.role !== 'owner') {
        const forbidden = (): HttpError =>
          new HttpError(403, {
            error: 'FORBIDDEN',
            message: 'This task belongs to another node',
          });
        const isAssignee =
          task.assignedNodeId !== null &&
          task.assignedNodeId !== undefined &&
          task.assignedNodeId === principal.nodeId;
        const isCreator = task.createdBy === principal.nodeId;
        const isActivelyClaimed = task.status === 'claimed' || task.status === 'in_progress';
        const isAssigned = Boolean(task.assignedNodeId) || isActivelyClaimed;
        if (isAssigned && !isAssignee) {
          throw forbidden();
        }
        if (!isAssigned && !isCreator && !isAssignee) {
          throw forbidden();
        }
        if (typeof body.assignedNodeId === 'string') {
          const requestedNodeId = body.assignedNodeId.trim();
          if (requestedNodeId !== '') {
            throw new HttpError(403, {
              error: 'FORBIDDEN',
              message: 'Workers may not assign a task; use claim/claim-next instead',
            });
          }
        } else if (body.assignedNodeId === null) {
          if (!isAssignee) {
            throw forbidden();
          }
        } else if (
          body.assignedNodeId !== null &&
          body.assignedNodeId !== undefined &&
          'assignedNodeId' in body
        ) {
          throw new HttpError(400, {
            error: 'VALIDATION_ERROR',
            message: 'assignedNodeId must be a string',
          });
        }
        const schedulingFields = [
          'priority',
          'requiredCapabilities',
          'requiredAgent',
          'intentId',
          'preferredAgent',
          'filesHint',
        ] as const;
        const otherSchedulingFields = [
          'priority',
          'requiredCapabilities',
          'requiredAgent',
          'preferredAgent',
          'filesHint',
        ] as const;
        // Linking a task to an intent is coordination metadata, not a
        // scheduling change. The creator or the current assignee may set
        // intentId, including while the task is actively claimed, so an
        // unlinked task can be linked retroactively. Other scheduling
        // fields keep the stricter creator-only, not-while-claimed rule.
        const intentLinkOnly =
          'intentId' in body && !otherSchedulingFields.some((field) => field in body);
        if (intentLinkOnly) {
          if (!isCreator && !isAssignee) {
            throw forbidden();
          }
        } else if (
          (!isCreator || isActivelyClaimed) &&
          schedulingFields.some((field) => field in body)
        ) {
          throw forbidden();
        }
      }
      this.expectVersion(ctx, body, task.version, task);
      const status = this.boundedStringField(body, ['status'], 'status', MAX_TASK_STATUS_LENGTH);
      if (status !== undefined && !VALID_LAN_TASK_STATUS_SET.has(status)) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `status must be one of: ${LAN_TASK_STATUSES.join(', ')}`,
        });
      }
      if (status !== undefined) {
        // Synchronize lifecycle timestamps server-side from the new
        // status; client-supplied claimedAt/completedAt are ignored.
        const now = this.nowIso();
        if (status === 'open' || status === 'pending') {
          task.claimedAt = null;
          task.completedAt = null;
          task.leaseMs = null;
          task.leaseExpiresAt = null;
        } else if (status === 'deferred' || status === 'hold') {
          task.claimedAt = null;
          task.completedAt = null;
          task.leaseMs = null;
          task.leaseExpiresAt = null;
          if (!('assignedNodeId' in body)) {
            task.assignedNodeId = null;
            task.assignedAgent = null;
          }
          task.stale = false;
        } else if (status === 'claimed' || status === 'in_progress') {
          task.claimedAt = task.claimedAt ?? now;
          task.completedAt = null;
          if (task.leaseExpiresAt === null || task.leaseExpiresAt === undefined) {
            const existingLeaseMs =
              typeof task.leaseMs === 'number' &&
              Number.isInteger(task.leaseMs) &&
              task.leaseMs >= MIN_TASK_LEASE_MS &&
              task.leaseMs <= MAX_TASK_LEASE_MS
                ? task.leaseMs
                : DEFAULT_TASK_LEASE_MS;
            task.leaseMs = existingLeaseMs;
            task.leaseExpiresAt = new Date(
              Date.parse(task.claimedAt) + existingLeaseMs,
            ).toISOString();
          }
        } else if (status === 'completed' || status === 'failed') {
          task.completedAt = now;
        } else if (status === 'cancelled') {
          task.completedAt = task.completedAt ?? now;
        }
        task.status = status;
      }
      const title = this.boundedStringField(
        body,
        ['title', 'name'],
        'title',
        MAX_TASK_TITLE_LENGTH,
      );
      if (title !== undefined) {
        task.title = title;
      }
      const description = this.boundedStringField(
        body,
        ['description'],
        'description',
        MAX_TASK_DESCRIPTION_LENGTH,
      );
      if (description !== undefined) {
        task.description = description;
      }
      if ('assignedNodeId' in body) {
        const requestedNodeId = stringField(body, ['assignedNodeId']);
        this.assertBoundedLength(requestedNodeId, 'assignedNodeId', MAX_TASK_INTENT_ID_LENGTH);
        task.assignedNodeId =
          body.assignedNodeId === null ? null : (requestedNodeId ?? task.assignedNodeId);
      }
      const assignedAgent = this.boundedStringField(
        body,
        ['assignedAgent', 'agentId', 'agent'],
        'assignedAgent',
        MAX_TASK_AGENT_LENGTH,
      );
      if (assignedAgent !== undefined) {
        task.assignedAgent = assignedAgent;
      }
      if ('resultSummary' in body) {
        if (body.resultSummary === null) {
          task.resultSummary = null;
        } else {
          const resultSummary = this.boundedStringField(
            body,
            ['resultSummary'],
            'resultSummary',
            MAX_TASK_SUMMARY_LENGTH,
          );
          task.resultSummary = resultSummary ?? task.resultSummary;
        }
      }
      if ('preferredAgent' in body) {
        const preferred = body.preferredAgent;
        if (preferred === null) {
          task.preferredAgent = null;
        } else if (typeof preferred === 'string' && CODING_AGENT_IDS.has(preferred)) {
          task.preferredAgent = preferred as CodingAgentId;
        } else {
          throw new HttpError(400, {
            error: 'VALIDATION_ERROR',
            message:
              'preferredAgent must be one of claude, codex, grok, opencode, cursor, antigravity',
          });
        }
      }
      this.ensureTaskDefaults(task);
      if ('intentId' in body) {
        task.intentId = this.parseTaskIntentId(body);
      }
      if ('priority' in body) {
        task.priority = this.parseTaskPriority(body);
      }
      if ('requiredCapabilities' in body) {
        task.requiredCapabilities = this.parseTaskRequiredCapabilities(body);
      }
      if ('requiredAgent' in body) {
        task.requiredAgent = this.parseTaskRequiredAgent(body, 'requiredAgent');
      }
      if ('filesHint' in body) {
        task.filesHint = this.parseTaskFilesHint(body);
      }
      task.version += 1;
      task.updatedAt = this.nowIso();
      this.appendProjectEvent(
        project,
        'task_updated',
        { taskId, version: task.version, status: task.status },
        principal,
      );
      return { ...task, task, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private findTask(project: InternalProject, taskId: string): LanTaskRecord {
    const task = project.tasks.find((entry) => entry.id === taskId);
    if (task === undefined) {
      throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
    }
    this.ensureTaskDefaults(task);
    return task;
  }

  private assignedAgentForClaim(
    task: LanTaskRecord,
    ctx: TaskMatchContext,
    explicitAgentId: string | undefined,
  ): string | null {
    if (explicitAgentId !== undefined && explicitAgentId !== '') {
      return explicitAgentId;
    }
    if (
      task.preferredAgent !== null &&
      task.preferredAgent !== undefined &&
      ctx.agents.includes(task.preferredAgent)
    ) {
      return task.preferredAgent;
    }
    return ctx.agents[0] ?? null;
  }

  private async handleClaimNextTask(ctx: RequestContext, projectId: string): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const sweepNowMs = this.nowMs();
      const sweepNowIso = new Date(sweepNowMs).toISOString();
      for (const task of project.tasks) {
        this.ensureTaskDefaults(task);
        if (task.status === 'claimed' && this.isTaskStale(task, sweepNowMs)) {
          const previousAssignedNodeId = task.assignedNodeId;
          const previousAssignedAgent = task.assignedAgent;
          task.status = 'open';
          task.assignedNodeId = null;
          task.assignedAgent = null;
          task.claimedAt = null;
          task.completedAt = null;
          task.leaseMs = null;
          task.leaseExpiresAt = null;
          this.refreshTaskStale(task);
          task.version += 1;
          task.updatedAt = sweepNowIso;
          this.appendProjectEvent(
            project,
            'task_reclaimed',
            {
              taskId: task.id,
              mode: 'release',
              auto: true,
              reason: 'lease_expired',
              previousAssignedNodeId,
              previousAssignedAgent,
              assignedNodeId: null,
              assignedAgent: null,
              version: task.version,
            },
            principal,
          );
        }
      }
      // expectedVersion is not part of ClaimNextTaskInput (there is no
      // specific task version to compare against), so any supplied
      // version - in the body, the query string, or a version header -
      // is rejected rather than ignored.
      if (
        'expectedVersion' in body ||
        'version' in body ||
        ctx.url.searchParams.has('expectedVersion') ||
        ctx.url.searchParams.has('version') ||
        ctx.req.headers['x-expected-version'] !== undefined ||
        ctx.req.headers['if-match'] !== undefined
      ) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'expectedVersion is not supported on claim-next',
        });
      }
      const { agentId, intentId, minPriority, leaseMs } = this.parseClaimNextBody(body);
      const matchCtx = this.buildTaskMatchContext(principal, {
        capabilities: body.capabilities ?? body.capability ?? body.caps,
        agents: body.agents,
        agentId: body.agentId,
        agent: body.agent,
      });
      const requireReady = body.requireReady === true || body.readyOnly === true;
      let candidates = rankTasks(project.tasks, {
        suitableFor: matchCtx,
        intentId,
        minPriority,
      }) as LanTaskRecord[];
      candidates = candidates.filter((t) => {
        if (t.ready === false) return false;
        if (requireReady) return assessTaskReadiness(t).ready;
        return true;
      });
      const task = candidates[0];
      if (task === undefined) {
        return { claimed: false, task: null, projectId };
      }
      const now = this.nowIso();
      task.status = 'claimed';
      task.assignedNodeId = principal.nodeId;
      task.assignedAgent = this.assignedAgentForClaim(task, matchCtx, agentId);
      task.claimedAt = now;
      task.leaseMs = leaseMs;
      task.leaseExpiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
      this.applyClaimCoordination(task, body, principal, now);
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_claimed',
        {
          taskId: task.id,
          assignedNodeId: task.assignedNodeId,
          assignedAgent: task.assignedAgent,
          intentId: task.intentId,
          priority: task.priority,
          leaseMs: task.leaseMs,
          leaseExpiresAt: task.leaseExpiresAt,
          execution: task.execution ?? null,
          version: task.version,
        },
        principal,
      );
      const claimedTask = cloneJson(task);
      return { claimed: true, ...claimedTask, task: claimedTask, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleClaimTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      // Reject a malformed expectedVersion up front (400), before any
      // suitability/open checks mask it; the conflict check runs below.
      this.queryVersion(ctx, body);
      if (!isTaskOpen(task)) {
        throw new HttpError(409, {
          error: 'TASK_ALREADY_CLAIMED',
          message: 'Task is not open for claiming',
          task,
        });
      }
      const { agentId, leaseMs } = this.parseClaimNextBody(body);
      const matchCtx = this.buildTaskMatchContext(principal, {
        capabilities: body.capabilities ?? body.capability ?? body.caps,
        agents: body.agents,
        agentId: body.agentId,
        agent: body.agent,
      });
      if (!isTaskSuitableForNode(task, matchCtx)) {
        throw new HttpError(400, {
          error: 'CAPABILITY_MISMATCH',
          message: 'Task requirements are not met by this node/agent',
          task,
        });
      }
      this.checkOptionalVersion(ctx, body, task.version, task);
      const now = this.nowIso();
      task.status = 'claimed';
      task.assignedNodeId = principal.nodeId;
      task.assignedAgent = this.assignedAgentForClaim(task, matchCtx, agentId);
      task.claimedAt = now;
      task.leaseMs = leaseMs;
      task.leaseExpiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
      this.applyClaimCoordination(task, body, principal, now);
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_claimed',
        {
          taskId: task.id,
          assignedNodeId: task.assignedNodeId,
          assignedAgent: task.assignedAgent,
          intentId: task.intentId,
          priority: task.priority,
          leaseMs: task.leaseMs,
          leaseExpiresAt: task.leaseExpiresAt,
          execution: task.execution ?? null,
          version: task.version,
        },
        principal,
      );
      const claimedTask = cloneJson(task);
      return { ...claimedTask, task: claimedTask, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private parseStallThresholdParams(
    noProgressMsRaw: string | null,
    unackedMsRaw: string | null,
  ): { noProgressMs: number; unackedDirectiveMs: number } {
    const parsePositive = (raw: string | null, fallback: number, name: string): number => {
      if (raw === null || raw.trim() === '') {
        return fallback;
      }
      const parsed = Number(raw.trim());
      if (!Number.isFinite(parsed) || parsed < 1_000) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `${name} must be a number >= 1000`,
        });
      }
      return Math.floor(parsed);
    };
    return {
      noProgressMs: parsePositive(noProgressMsRaw, DEFAULT_NO_PROGRESS_STALL_MS, 'noProgressMs'),
      unackedDirectiveMs: parsePositive(
        unackedMsRaw,
        DEFAULT_UNACKED_DIRECTIVE_STALL_MS,
        'unackedMs',
      ),
    };
  }

  private extractExecutionPatch(body: Record<string, unknown>): TaskExecutionPatch | null {
    const nested =
      typeof body.execution === 'object' && body.execution !== null
        ? (body.execution as Record<string, unknown>)
        : {};
    const pick = (keys: readonly string[], maxLen = 500): string | null | undefined => {
      for (const source of [nested, body]) {
        for (const key of keys) {
          if (key in source && source[key] !== undefined) {
            const val = source[key];
            if (val === null) {
              return null;
            }
            if (typeof val !== 'string') {
              throw new HttpError(400, {
                error: 'VALIDATION_ERROR',
                message: `${key} must be a string or null`,
              });
            }
            if (val.length > maxLen) {
              throw new HttpError(400, {
                error: 'VALIDATION_ERROR',
                message: `${key} must be at most ${maxLen} characters`,
              });
            }
            return val;
          }
        }
      }
      return undefined;
    };
    const patch: TaskExecutionPatch = {
      branch: pick(['branch', 'gitBranch'], 240),
      worktree: pick(['worktree', 'worktreePath', 'cwd'], 500),
      machine: pick(['machine', 'machineLabel', 'machineId'], 200),
      hostname: pick(['hostname', 'host'], 200),
      commitSha: pick(['commitSha', 'commit', 'sha'], 120),
      prUrl: pick(['prUrl', 'pr', 'pullRequestUrl'], 500),
    };
    if (
      patch.branch === undefined &&
      patch.worktree === undefined &&
      patch.machine === undefined &&
      patch.hostname === undefined &&
      patch.commitSha === undefined &&
      patch.prUrl === undefined
    ) {
      return null;
    }
    return patch;
  }

  private applyClaimCoordination(
    task: LanTaskRecord,
    body: Record<string, unknown>,
    principal: Principal,
    now: string,
  ): void {
    const patch = this.extractExecutionPatch(body);
    if (patch !== null) {
      task.execution = mergeExecutionContext(task.execution, patch, now);
    }
    if (task.pendingHandoff) {
      task.pendingHandoff.acceptedAt = now;
      task.pendingHandoff.acceptedBy = task.assignedAgent ?? principal.nodeId;
      task.pendingHandoff.acceptedByNodeId = principal.nodeId;
      const stored = task.handoffs?.find((h) => h.id === task.pendingHandoff?.id);
      if (stored) {
        stored.acceptedAt = now;
        stored.acceptedBy = task.pendingHandoff.acceptedBy;
        stored.acceptedByNodeId = principal.nodeId;
      }
      if (!task.execution && task.pendingHandoff.execution) {
        task.execution = cloneJson(task.pendingHandoff.execution);
      }
      task.pendingHandoff = null;
    }
  }

  private async handleTaskProgress(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      this.ensureTaskDefaults(task);
      if (task.status !== 'claimed') {
        throw new HttpError(409, {
          error: 'TASK_NOT_CLAIMED',
          message: 'Progress can only be recorded on a claimed task',
          task,
        });
      }
      if (
        principal.role !== 'owner' &&
        task.assignedNodeId !== null &&
        task.assignedNodeId !== principal.nodeId
      ) {
        throw new HttpError(403, {
          error: 'FORBIDDEN',
          message: 'Only the claiming node or owner can record task progress',
          task,
        });
      }
      const summary = this.boundedStringField(
        body,
        ['summary', 'message', 'note'],
        'summary',
        2000,
      );
      if (summary === undefined || summary.trim() === '') {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'summary is required',
        });
      }
      const stage = this.boundedStringField(body, ['stage', 'phase'], 'stage', 120) ?? null;
      const agent =
        this.boundedStringField(body, ['agent', 'agentId'], 'agent', 160) ??
        task.assignedAgent ??
        null;
      let percent: number | null = null;
      if (body.percent !== undefined && body.percent !== null) {
        const parsed = typeof body.percent === 'number' ? body.percent : Number(body.percent);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          throw new HttpError(400, {
            error: 'VALIDATION_ERROR',
            message: 'percent must be between 0 and 100',
          });
        }
        percent = Math.round(parsed);
      }
      const blockers = normalizeStringList(body.blockers, 20, 400);
      const now = this.nowIso();
      const patch = this.extractExecutionPatch(body);
      if (patch !== null) {
        task.execution = mergeExecutionContext(task.execution, patch, now);
      }
      if (body.renewLeaseMs !== undefined && body.renewLeaseMs !== null) {
        const leaseMs = this.parseTaskLeaseMs(
          { leaseMs: body.renewLeaseMs },
          task.leaseMs ?? undefined,
        );
        task.leaseMs = leaseMs;
        task.leaseExpiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
      }
      const history = task.progress ?? [];
      const entry: TaskProgressEntry = {
        id: `prog_${randomBytes(8).toString('hex')}`,
        seq: history.length > 0 ? (history[history.length - 1]?.seq ?? 0) + 1 : 1,
        stage,
        summary: summary.trim(),
        percent,
        blockers,
        execution: task.execution ? cloneJson(task.execution) : null,
        agent,
        nodeId: principal.nodeId,
        createdAt: now,
      };
      history.push(entry);
      if (history.length > 100) {
        history.splice(0, history.length - 100);
      }
      task.progress = history;
      task.lastProgressAt = now;
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_progress',
        {
          taskId: task.id,
          progressId: entry.id,
          seq: entry.seq,
          stage: entry.stage,
          summary: entry.summary,
          percent: entry.percent,
          blockers: entry.blockers,
          execution: task.execution ?? null,
          agent: entry.agent,
          version: task.version,
        },
        principal,
      );
      const publicTask = cloneJson(task);
      const unackedDirectives = getUnackedDirectives(publicTask.directives);
      const stall = assessTaskStall(publicTask, {
        nowMs: this.nowMs(),
        staleLease: this.isTaskStale(task),
      });
      return {
        projectId,
        taskId: task.id,
        progress: entry,
        execution: publicTask.execution ?? null,
        unackedDirectives,
        stall,
        task: publicTask,
      };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleIssueTaskDirective(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      this.ensureTaskDefaults(task);
      const summary = this.boundedStringField(
        body,
        ['summary', 'message', 'directive'],
        'summary',
        2000,
      );
      if (summary === undefined || summary.trim() === '') {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'summary is required',
        });
      }
      const kindRaw =
        this.boundedStringField(body, ['kind', 'type'], 'kind', 64) ?? 'direction_change';
      if (!isTaskDirectiveKind(kindRaw)) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: `Invalid directive kind: ${kindRaw}`,
        });
      }
      const details =
        this.boundedStringField(body, ['details', 'body', 'context'], 'details', 8000) ?? null;
      const issuedBy =
        this.boundedStringField(body, ['issuedBy', 'from', 'agent'], 'issuedBy', 160) ??
        principal.nodeId;
      const requiresAck = body.requiresAck === undefined ? true : Boolean(body.requiresAck);
      const now = this.nowIso();
      const directives = task.directives ?? [];
      const directive: TaskDirective = {
        id: `dir_${randomBytes(8).toString('hex')}`,
        seq: directives.length > 0 ? (directives[directives.length - 1]?.seq ?? 0) + 1 : 1,
        kind: kindRaw,
        summary: summary.trim(),
        details,
        requiresAck,
        issuedBy,
        issuedByNodeId: principal.nodeId,
        createdAt: now,
        acknowledgedAt: null,
        acknowledgedBy: null,
        acknowledgedByNodeId: null,
        ackNote: null,
      };
      directives.push(directive);
      if (directives.length > 100) {
        directives.splice(0, directives.length - 100);
      }
      task.directives = directives;
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_directive',
        {
          taskId: task.id,
          directiveId: directive.id,
          seq: directive.seq,
          kind: directive.kind,
          summary: directive.summary,
          requiresAck: directive.requiresAck,
          issuedBy: directive.issuedBy,
          version: task.version,
        },
        principal,
      );
      const publicTask = cloneJson(task);
      return {
        projectId,
        taskId: task.id,
        directive,
        unackedDirectives: getUnackedDirectives(publicTask.directives),
        task: publicTask,
      };
    });
    sendJson(ctx.res, 201, result);
  }

  private async handleListTaskDirectives(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    const task = this.findTask(project, taskId);
    this.ensureTaskDefaults(task);
    const unackedOnly =
      ctx.url.searchParams.get('unacked') === '1' ||
      (ctx.url.searchParams.get('unacked') ?? '').toLowerCase() === 'true';
    const all = cloneJson(task.directives ?? []);
    const directives = unackedOnly ? getUnackedDirectives(all) : all;
    sendJson(ctx.res, 200, {
      projectId,
      taskId: task.id,
      directives,
      unackedCount: getUnackedDirectives(all).length,
      totalCount: all.length,
    });
  }

  private async handleAckTaskDirective(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
    directiveId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      this.ensureTaskDefaults(task);
      const directive = (task.directives ?? []).find((entry) => entry.id === directiveId);
      if (directive === undefined) {
        throw new HttpError(404, {
          error: 'DIRECTIVE_NOT_FOUND',
          message: 'Task directive was not found',
        });
      }
      const note =
        this.boundedStringField(body, ['note', 'summary', 'response'], 'note', 2000) ?? null;
      const agent =
        this.boundedStringField(body, ['agent', 'agentId', 'acknowledgedBy'], 'agent', 160) ??
        task.assignedAgent ??
        principal.nodeId;
      const now = this.nowIso();
      if (directive.acknowledgedAt === null) {
        directive.acknowledgedAt = now;
        directive.acknowledgedBy = agent;
        directive.acknowledgedByNodeId = principal.nodeId;
        directive.ackNote = note;
      } else if (note !== null) {
        directive.ackNote = note;
      }
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_directive_acked',
        {
          taskId: task.id,
          directiveId: directive.id,
          acknowledgedBy: directive.acknowledgedBy,
          acknowledgedAt: directive.acknowledgedAt,
          ackNote: directive.ackNote,
          version: task.version,
        },
        principal,
      );
      const publicTask = cloneJson(task);
      return {
        projectId,
        taskId: task.id,
        directive: cloneJson(directive),
        unackedDirectives: getUnackedDirectives(publicTask.directives),
        task: publicTask,
      };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleListFailedApproaches(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    const task = project.tasks.find((entry) => entry.id === taskId);
    if (task === undefined) {
      throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
    }
    this.ensureTaskDefaults(task);
    sendJson(ctx.res, 200, {
      projectId,
      taskId,
      failedApproaches: Array.isArray(task.failedApproaches) ? task.failedApproaches : [],
    });
  }

  private async handleRecordFailedApproach(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const parsed = await this.readBody(ctx);
    const body = isRecord(parsed) ? parsed : {};
    const approach = stringField(body, ['approach', 'title', 'summary']);
    const resultText = stringField(body, ['result', 'outcome', 'details', 'reason']);
    if (approach === undefined || resultText === undefined) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'Failed approach requires approach and result',
      });
    }
    const evidence =
      stringField(body, ['evidence', 'evidenceLink', 'evidence_link', 'uri', 'url']) ?? null;
    const recordedBy = stringField(body, ['agent', 'recordedBy', 'actor']) ?? null;
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const task = project.tasks.find((entry) => entry.id === taskId);
      if (task === undefined) {
        throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
      }
      this.ensureTaskDefaults(task);
      const entries = Array.isArray(task.failedApproaches) ? task.failedApproaches : [];
      const seq = (entries.at(-1)?.seq ?? 0) + 1;
      const entry: TaskFailedApproach = {
        id: `fa_${randomHex(8)}`,
        seq,
        approach,
        result: resultText,
        evidence,
        recordedBy,
        recordedByNodeId: principal.nodeId,
        createdAt: this.nowIso(),
      };
      // append-only
      task.failedApproaches = [...entries, entry];
      task.updatedAt = entry.createdAt;
      task.version += 1;
      this.appendProjectEvent(
        project,
        'task_failed_approach',
        {
          taskId: task.id,
          failedApproachId: entry.id,
          approach: entry.approach,
          result: entry.result,
          evidence: entry.evidence,
          recordedBy: entry.recordedBy,
          recordedByNodeId: entry.recordedByNodeId,
          version: task.version,
        },
        principal,
      );
      return {
        projectId,
        taskId: task.id,
        failedApproach: entry,
        failedApproaches: task.failedApproaches,
        task: cloneJson(task),
      };
    });
    sendJson(ctx.res, 201, result);
  }

  private async handleHandoffTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      this.ensureTaskDefaults(task);
      if (task.status !== 'claimed') {
        throw new HttpError(409, {
          error: 'TASK_NOT_CLAIMED',
          message: 'Only a claimed task can be handed off',
          task,
        });
      }
      if (
        principal.role !== 'owner' &&
        task.assignedNodeId !== null &&
        task.assignedNodeId !== principal.nodeId
      ) {
        throw new HttpError(403, {
          error: 'FORBIDDEN',
          message: 'Only the claiming node or owner can hand off this task',
          task,
        });
      }
      const summary = this.boundedStringField(body, ['summary', 'message'], 'summary', 4000);
      if (summary === undefined || summary.trim() === '') {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'summary is required for handoff',
        });
      }
      const reason = this.boundedStringField(body, ['reason'], 'reason', 1000) ?? null;
      const toAgent =
        this.boundedStringField(body, ['toAgent', 'targetAgent'], 'targetAgent', 160) ?? null;
      const toNodeId =
        this.boundedStringField(body, ['toNodeId', 'targetNodeId'], 'targetNodeId', 160) ?? null;
      const fromAgent =
        this.boundedStringField(body, ['fromAgent', 'agent', 'agentId'], 'agent', 160) ??
        task.assignedAgent ??
        null;
      const nextSteps = normalizeStringList(body.nextSteps ?? body.next_steps, 25, 400);
      const blockers = normalizeStringList(body.blockers, 20, 400);
      const now = this.nowIso();
      const patch = this.extractExecutionPatch(body);
      if (patch !== null) {
        task.execution = mergeExecutionContext(task.execution, patch, now);
      }
      const handoffs = task.handoffs ?? [];
      const handoff: TaskHandoffPacket = {
        id: `hoff_${randomBytes(8).toString('hex')}`,
        seq: handoffs.length > 0 ? (handoffs[handoffs.length - 1]?.seq ?? 0) + 1 : 1,
        fromAgent,
        fromNodeId: principal.nodeId,
        toAgent,
        toNodeId,
        reason,
        summary: summary.trim(),
        nextSteps,
        blockers,
        execution: task.execution ? cloneJson(task.execution) : null,
        failedApproaches: Array.isArray(task.failedApproaches)
          ? (cloneJson(task.failedApproaches) as TaskFailedApproach[])
          : [],
        createdAt: now,
        acceptedAt: null,
        acceptedBy: null,
        acceptedByNodeId: null,
      };
      handoffs.push(handoff);
      if (handoffs.length > 50) {
        handoffs.splice(0, handoffs.length - 50);
      }
      task.handoffs = handoffs;
      task.pendingHandoff = cloneJson(handoff);
      task.status = 'open';
      task.assignedAgent = null;
      task.assignedNodeId = null;
      task.claimedAt = null;
      task.leaseMs = null;
      task.leaseExpiresAt = null;
      if (toAgent !== null && CODING_AGENT_IDS.has(toAgent)) {
        task.preferredAgent = toAgent as CodingAgentId;
      }
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_handoff',
        {
          taskId: task.id,
          handoffId: handoff.id,
          fromAgent: handoff.fromAgent,
          toAgent: handoff.toAgent,
          toNodeId: handoff.toNodeId,
          reason: handoff.reason,
          summary: handoff.summary,
          nextSteps: handoff.nextSteps,
          execution: handoff.execution,
          version: task.version,
        },
        principal,
      );
      const publicTask = cloneJson(task);
      return { projectId, taskId: task.id, handoff, task: publicTask };
    });
    try {
      const linkedAgents = linkedAgentsForTask(
        this.agentDm.agentsForProject(projectId),
        taskId,
        (result as Record<string, unknown>).task ?? {},
        projectId,
      );
      (result as Record<string, unknown>).linkedAgents = linkedAgents;
      const handoffObj = (result as Record<string, unknown>).handoff;
      if (handoffObj && typeof handoffObj === 'object' && !Array.isArray(handoffObj)) {
        (result as Record<string, unknown>).handoff = {
          ...(handoffObj as Record<string, unknown>),
          linkedAgents,
        };
      }
    } catch {
      // Never break handoff on augmentation failure.
    }
    sendJson(ctx.res, 200, result);
  }
  private async handleProjectCoordinationStatus(
    ctx: RequestContext,
    projectId: string,
  ): Promise<void> {
    this.requireAuth(ctx);
    const project = this.requireProject(projectId);
    for (const task of project.tasks) {
      this.ensureTaskDefaults(task);
    }
    const thresholds = this.parseStallThresholdParams(
      ctx.url.searchParams.get('noProgressMs'),
      ctx.url.searchParams.get('unackedMs'),
    );
    const status = computeProjectCoordinationStatus(projectId, project.tasks, {
      nowMs: this.nowMs(),
      ...thresholds,
    });
    sendJson(ctx.res, 200, status);
  }

  private async handleCompleteTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      this.enforceTaskOwnership(task, principal);
      this.checkOptionalVersion(ctx, body, task.version, task);
      const statusRaw = stringField(body, ['status']);
      const finalStatus: 'completed' | 'failed' =
        statusRaw === undefined ? 'completed' : statusRaw === 'failed' ? 'failed' : 'completed';
      if (statusRaw !== undefined && statusRaw !== 'completed' && statusRaw !== 'failed') {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: "status must be 'completed' or 'failed'",
        });
      }
      const summary =
        this.boundedStringField(
          body,
          ['resultSummary', 'summary'],
          'resultSummary',
          MAX_TASK_SUMMARY_LENGTH,
        ) ??
        task.resultSummary ??
        null;
      const now = this.nowIso();
      if (finalStatus === 'failed') {
        if (summary === null || summary.trim() === '') {
          throw new HttpError(400, {
            error: 'SUMMARY_REQUIRED',
            message:
              'Marking a task as failed needs a summary: what was tried and what stopped it. The next worker reads it.',
          });
        }
        this.noteFailedAttempt(task, 'Marked as failed', summary, principal, now);
      }
      task.status = finalStatus;
      task.resultSummary = summary;
      task.completedAt = now;
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        finalStatus === 'failed' ? 'task_failed' : 'task_completed',
        {
          taskId: task.id,
          status: finalStatus,
          resultSummary: summary,
          summary: summary ?? undefined,
          version: task.version,
        },
        principal,
      );
      const completedTask = cloneJson(task);
      return { ...completedTask, task: completedTask, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  /** Keeps what went wrong on the task itself, where the next worker sees it. */
  private noteFailedAttempt(
    task: LanTaskRecord,
    approach: string,
    result: string,
    principal: Principal,
    createdAt: string,
  ): void {
    this.ensureTaskDefaults(task);
    const notes = task.failedApproaches ?? [];
    const note: TaskFailedApproach = {
      id: `fa_${randomHex(8)}`,
      seq: (notes.at(-1)?.seq ?? 0) + 1,
      approach,
      result,
      evidence: null,
      recordedBy: task.assignedAgent ?? null,
      recordedByNodeId: principal.nodeId,
      createdAt,
    };
    task.failedApproaches = [...notes, note].slice(-MAX_FAILURE_NOTES);
  }

  private async handleReleaseTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      this.enforceTaskOwnership(task, principal);
      this.checkOptionalVersion(ctx, body, task.version, task);
      const reason = this.boundedStringField(body, ['reason'], 'reason', MAX_TASK_SUMMARY_LENGTH);
      const now = this.nowIso();
      if (task.status === 'claimed') {
        if (reason === undefined || reason.trim() === '') {
          throw new HttpError(400, {
            error: 'REASON_REQUIRED',
            message:
              'Releasing a claimed task needs a reason: what was tried and what stopped it. The next worker reads it.',
          });
        }
        if (body.notTried !== true) {
          this.noteFailedAttempt(task, 'Released without finishing', reason, principal, now);
        }
      }
      task.status = 'open';
      task.assignedNodeId = null;
      task.assignedAgent = null;
      task.claimedAt = null;
      task.completedAt = null;
      task.leaseMs = null;
      task.leaseExpiresAt = null;
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_released',
        {
          taskId: task.id,
          status: task.status,
          ...(reason !== undefined ? { reason } : {}),
          version: task.version,
        },
        principal,
      );
      const releasedTask = cloneJson(task);
      return { ...releasedTask, task: releasedTask, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleRenewTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      if (task.status !== 'claimed') {
        throw new HttpError(409, {
          error: 'TASK_NOT_CLAIMED',
          message: 'Only a claimed task can be renewed',
          task,
        });
      }
      this.enforceTaskOwnership(task, principal);
      this.checkOptionalVersion(ctx, body, task.version, task);
      const leaseMs = this.parseTaskLeaseMs(
        body,
        typeof task.leaseMs === 'number' ? task.leaseMs : undefined,
      );
      const now = this.nowIso();
      task.leaseMs = leaseMs;
      task.leaseExpiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_renewed',
        {
          taskId: task.id,
          assignedNodeId: task.assignedNodeId,
          assignedAgent: task.assignedAgent,
          leaseMs: task.leaseMs,
          leaseExpiresAt: task.leaseExpiresAt,
          version: task.version,
        },
        principal,
      );
      const renewedTask = cloneJson(task);
      return { ...renewedTask, task: renewedTask, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleReclaimTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const principal = this.requireAuth(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const project = this.requireProject(projectId);
      const task = this.findTask(project, taskId);
      // The whole check-and-reassign runs inside the synchronous
      // commitMutation block (no awaits), so parallel reclaim attempts
      // are serialized: the first commits a fresh lease (or an open
      // status) and every later attempt observes a non-stale task.
      if (task.status !== 'claimed') {
        throw new HttpError(409, {
          error: 'TASK_NOT_CLAIMED',
          message: 'Only a claimed task with an expired lease can be reclaimed',
          task,
        });
      }
      if (!this.isTaskStale(task)) {
        throw new HttpError(409, {
          error: 'TASK_LEASE_ACTIVE',
          message: 'Task lease has not expired yet',
          task,
        });
      }
      this.checkOptionalVersion(ctx, body, task.version, task);
      const agentId = this.boundedStringField(
        body,
        ['agentId', 'agent'],
        'agentId',
        MAX_TASK_AGENT_LENGTH,
      );
      const release = body.release === true || body.mode === 'release' || body.action === 'release';
      const previousAssignedNodeId = task.assignedNodeId;
      const previousAssignedAgent = task.assignedAgent;
      const now = this.nowIso();
      if (release) {
        task.status = 'open';
        task.assignedNodeId = null;
        task.assignedAgent = null;
        task.claimedAt = null;
        task.completedAt = null;
        task.leaseMs = null;
        task.leaseExpiresAt = null;
      } else {
        const leaseMs = this.parseTaskLeaseMs(body);
        const matchCtx = this.buildTaskMatchContext(principal, {
          capabilities: body.capabilities ?? body.capability ?? body.caps,
          agents: body.agents,
          agentId: body.agentId,
          agent: body.agent,
        });
        task.status = 'claimed';
        task.assignedNodeId = principal.nodeId;
        task.assignedAgent = this.assignedAgentForClaim(task, matchCtx, agentId);
        task.claimedAt = now;
        task.leaseMs = leaseMs;
        task.leaseExpiresAt = new Date(Date.parse(now) + leaseMs).toISOString();
      }
      this.refreshTaskStale(task);
      task.version += 1;
      task.updatedAt = now;
      this.appendProjectEvent(
        project,
        'task_reclaimed',
        {
          taskId: task.id,
          status: task.status,
          release,
          previousAssignedNodeId,
          previousAssignedAgent,
          assignedNodeId: task.assignedNodeId,
          assignedAgent: task.assignedAgent,
          leaseMs: task.leaseMs,
          leaseExpiresAt: task.leaseExpiresAt,
          version: task.version,
        },
        principal,
      );
      const reclaimedTask = cloneJson(task);
      return { ...reclaimedTask, task: reclaimedTask, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handlePublishUpdate(ctx: RequestContext, projectId: string): Promise<void> {
    const parsed = await this.readBody(ctx);
    const body: Record<string, unknown> = isRecord(parsed)
      ? parsed
      : typeof parsed === 'string' && parsed.trim() !== ''
        ? { summary: parsed }
        : {};
    const payloadRecord: Record<string, unknown> = isRecord(body.payload)
      ? body.payload
      : isRecord(body.data)
        ? body.data
        : body;
    const summary =
      stringField(body, ['summary', 'message', 'text', 'title']) ??
      stringField(payloadRecord, ['summary', 'message', 'text', 'title']) ??
      '';
    const paths = normalizeFilesTolerant(
      body.paths ?? body.files ?? payloadRecord.paths ?? payloadRecord.files,
    );
    const symbols = Array.isArray(body.symbols)
      ? body.symbols.filter((entry): entry is string => typeof entry === 'string')
      : Array.isArray(payloadRecord.symbols)
        ? payloadRecord.symbols.filter((entry): entry is string => typeof entry === 'string')
        : [];
    const kind =
      stringField(body, ['kind', 'type']) ??
      stringField(payloadRecord, ['kind', 'type']) ??
      'update';
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      // Workers must not spoof server/owner event kinds (intent_updated,
      // claim_created, ...) through the free-form updates endpoint. Every
      // client-supplied kind/type string — at the top level or nested in
      // payload/data — must match the strict kind pattern and, after
      // normalizing '-' to '_', must not start with a reserved prefix.
      // This rejects newline/space/control/zero-width smuggling and a
      // forged `type` such as { kind: "note", type: "intent_updated" }.
      const suppliedKinds = [
        ...rawStringFieldValues(body, ['kind', 'type']),
        ...(payloadRecord !== body ? rawStringFieldValues(payloadRecord, ['kind', 'type']) : []),
      ];
      for (const candidate of suppliedKinds) {
        assertValidClientUpdateKind(candidate);
      }
      assertValidClientUpdateKind(kind);
      const eventPayload: Record<string, unknown> = {
        ...cloneJson(payloadRecord),
        summary,
        kind,
        paths,
        symbols,
      };
      // Never store a client-supplied `type`: the server-stamped event
      // type is authoritative and a smuggled payload.type must not be
      // able to masquerade as one in stored/poll output.
      delete eventPayload.type;
      const event = this.appendProjectEvent(project, 'update', eventPayload, principal);
      return { ok: true, update: event, event, seq: event.seq, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private async handleHeartbeat(ctx: RequestContext, nodeId: string | undefined): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const agentsInput =
      body.agents ??
      body.report ??
      body.discovery ??
      body.agentReport ??
      body.agentDiscovery ??
      body;
    const platform =
      stringField(body, ['platform']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['platform']) : undefined);
    const arch =
      stringField(body, ['arch']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['arch']) : undefined);
    const extracted = extractAgentList(agentsInput);
    const result = this.commitMutation((): LanHeartbeatResult => {
      const principal = this.requireAuth(ctx);
      const targetNodeId = nodeId ?? principal.nodeId;
      if (principal.role !== 'owner' && principal.nodeId !== targetNodeId) {
        throw new HttpError(403, {
          error: 'FORBIDDEN',
          message: 'A node may only heartbeat as itself',
        });
      }
      try {
        assertNoSecretsInReport(agentsInput);
        assertNoSecretsInReport({
          nodeName: stringField(body, ['nodeName', 'name']) ?? '',
          hostname: stringField(body, ['hostname']) ?? '',
          platform: platform ?? '',
          arch: arch ?? '',
        });
      } catch {
        throw new HttpError(400, {
          error: 'SECRET_DETECTED',
          message: 'Heartbeat payload contains a forbidden secret pattern',
        });
      }
      const capacity =
        body.capacity !== undefined
          ? sanitizeCapacitySnapshot(body.capacity, this.nowIso())
          : undefined;
      assertSafePlatformArchToken(platform, 'platform');
      assertSafePlatformArchToken(arch, 'arch');
      let publicNode: TeamNode | undefined;
      if (targetNodeId !== 'owner') {
        const node = this.state.nodes.find((entry) => entry.nodeId === targetNodeId);
        if (node === undefined) {
          throw new HttpError(404, { error: 'NODE_NOT_FOUND', message: 'Node was not found' });
        }
        if (extracted.length > 0 || 'agents' in body || 'report' in body) {
          node.agents = extracted;
        }
        if (capacity !== undefined) {
          node.capacity = capacity;
        }
        if ('capabilities' in body) {
          node.capabilities = this.parseCapabilitiesInput(body.capabilities);
        } else if ('cap' in body) {
          node.capabilities = this.parseCapabilitiesInput(body.cap);
        } else if ('caps' in body) {
          node.capabilities = this.parseCapabilitiesInput(body.caps);
        }
        node.lastSeenAt = this.nowIso();
        publicNode = this.publicNode(node);
      }
      return {
        ok: true,
        serverTime: this.nowIso(),
        latestSeqByProject: this.latestSeqByProject(),
        ...(publicNode !== undefined ? { node: publicNode } : {}),
      };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleRevokeNode(ctx: RequestContext, nodeId: string): Promise<void> {
    // Drain an optional body first so keep-alive connections stay
    // consistent, then re-verify owner auth before mutating.
    await this.readBody(ctx).catch(() => undefined);
    const result = this.commitMutation(() => {
      this.requireOwner(ctx, 'Owner role required to revoke nodes');
      const node = this.state.nodes.find((entry) => entry.nodeId === nodeId);
      if (node === undefined) {
        throw new HttpError(404, { error: 'NODE_NOT_FOUND', message: 'Node was not found' });
      }
      node.revoked = true;
      return { ok: true, node: this.publicNode(node) };
    });
    sendJson(ctx.res, 200, result);
  }
}

export function createLanTeamServer(options: LanTeamServerOptions = {}): LanTeamServer {
  return new LanTeamServer(options);
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

interface LanTeamClientOptions {
  serverUrl?: string;
  baseUrl?: string;
  url?: string;
  token?: string;
  nodeId?: string;
  role?: LanRole;
  tlsFingerprint?: string | null;
  tlsPin?: string | null;
  tlsCertPem?: string | null;
  tlsCert?: string | null;
  maxRetries?: number;
  baseDelayMs?: number;
  fetchFn?: FetchFn;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface LanJoinOptions {
  serverUrl?: string;
  baseUrl?: string;
  url?: string;
  code: string;
  pairingCode?: string;
  nodeName?: string;
  name?: string;
  hostname?: string;
  platform?: string;
  arch?: string;
  report?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  agents?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  capabilities?: string[] | string;
  tlsFingerprint?: string | null;
  tlsPin?: string | null;
  tlsCertPem?: string | null;
  tlsCert?: string | null;
  maxRetries?: number;
  baseDelayMs?: number;
  fetchFn?: FetchFn;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface LanTeamClientJoinResult extends LanJoinCredentials {
  credentials: LanJoinCredentials;
  client: LanTeamClient;
  projects: LanProject[];
}

interface LanRequestInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string> | Headers | Array<[string, string]>;
  unauthenticated?: boolean;
  [key: string]: unknown;
}

interface RequestCall {
  path: string;
  init: RequestInit | undefined;
  unauthenticated: boolean;
}

function normalizeBaseUrl(value: string): string {
  return trimEndChars(value.trim(), '/');
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class LanTeamClient {
  readonly serverUrl: string;
  readonly baseUrl: string;
  token: string | undefined;
  nodeId: string | undefined;
  role: LanRole | undefined;
  credentials: LanJoinCredentials | undefined;
  projects: LanProject[] | undefined;
  client: LanTeamClient | undefined;
  readonly tlsFingerprint: string | null;
  readonly tlsCertPem: string | null;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly fetchFn: FetchFn;
  private readonly hasCustomFetchFn: boolean;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly cursors = new Map<string, number>();

  constructor(
    options?: LanTeamClientOptions | string,
    token?: string | LanTeamClientOptions,
    maybeOptions?: LanTeamClientOptions | string,
  ) {
    const extraOptions: LanTeamClientOptions =
      typeof maybeOptions === 'string' ? { nodeId: maybeOptions } : (maybeOptions ?? {});
    const tokenOptions: LanTeamClientOptions =
      typeof token === 'object' && token !== null ? token : {};
    const opts: LanTeamClientOptions =
      typeof options === 'string'
        ? {
            ...tokenOptions,
            ...extraOptions,
            serverUrl: options,
            token:
              (typeof token === 'string' ? token : undefined) ??
              tokenOptions.token ??
              extraOptions.token,
            nodeId: extraOptions.nodeId ?? tokenOptions.nodeId,
          }
        : { ...(options ?? {}), ...tokenOptions, ...extraOptions };
    const rawUrl = opts.serverUrl ?? opts.baseUrl ?? opts.url ?? 'http://127.0.0.1:0';
    this.serverUrl = normalizeBaseUrl(rawUrl);
    this.baseUrl = this.serverUrl;
    this.token = opts.token;
    this.nodeId = opts.nodeId;
    this.role = opts.role;
    this.maxRetries = Math.max(
      0,
      Math.floor(
        typeof opts.maxRetries === 'number' && Number.isFinite(opts.maxRetries)
          ? opts.maxRetries
          : 3,
      ),
    );
    this.baseDelayMs =
      typeof opts.baseDelayMs === 'number' &&
      Number.isFinite(opts.baseDelayMs) &&
      opts.baseDelayMs >= 0
        ? opts.baseDelayMs
        : 100;
    const rawTlsPin = opts.tlsFingerprint ?? opts.tlsPin ?? null;
    const rawTlsCert = opts.tlsCertPem ?? opts.tlsCert ?? null;
    let resolvedTlsCert: ResolvedPinnedCert | null = null;
    let tlsFingerprint: string | null = null;
    let tlsCertPem: string | null = null;
    if (rawTlsCert !== null && rawTlsCert !== undefined && rawTlsCert !== '') {
      // Throws before any socket is opened when the supplied fingerprint
      // does not match the supplied certificate.
      resolvedTlsCert = resolvePinnedCert(
        rawTlsCert,
        rawTlsPin === null || rawTlsPin === undefined || rawTlsPin === '' ? null : rawTlsPin,
      );
      tlsCertPem = resolvedTlsCert.pem;
      tlsFingerprint = resolvedTlsCert.fingerprint;
    } else if (rawTlsPin !== null && rawTlsPin !== undefined && rawTlsPin !== '') {
      tlsFingerprint = normalizeCertFingerprintSha256(rawTlsPin);
    }
    this.tlsFingerprint = tlsFingerprint;
    this.tlsCertPem = tlsCertPem;
    const customFetch = opts.fetchFn ?? opts.fetch;
    this.hasCustomFetchFn = customFetch !== undefined;
    this.fetchFn =
      customFetch ??
      (tlsCertPem !== null
        ? createPinnedFetch(tlsCertPem, tlsFingerprint ?? undefined)
        : (input, init) => fetch(input, init));
    this.sleepFn = opts.sleepFn ?? opts.sleep ?? sleepDefault;
    this.randomFn = opts.random ?? Math.random;
  }

  static async join(options: LanJoinOptions): Promise<LanTeamClient & LanTeamClientJoinResult> {
    const serverUrl = options.serverUrl ?? options.baseUrl ?? options.url ?? '';
    if (serverUrl.trim() === '') {
      throw new Error('LanTeamClient.join requires a serverUrl');
    }
    const code = options.code ?? options.pairingCode ?? '';
    if (code.trim() === '') {
      throw new Error('LanTeamClient.join requires a pairing code');
    }
    const tlsFingerprint = options.tlsFingerprint ?? options.tlsPin ?? null;
    const tlsCertPem = options.tlsCertPem ?? options.tlsCert ?? null;
    const probeClient = new LanTeamClient({
      serverUrl,
      tlsFingerprint,
      tlsCertPem,
      maxRetries: options.maxRetries,
      baseDelayMs: options.baseDelayMs,
      fetchFn: options.fetchFn ?? options.fetch,
      sleep: options.sleep ?? options.sleepFn,
      random: options.random,
    });
    const report = options.report ?? options.agents;
    const reportRecord = isRecord(report) ? report : undefined;
    const hostname =
      options.hostname ??
      (reportRecord !== undefined ? stringField(reportRecord, ['hostname']) : undefined) ??
      '';
    const platform =
      options.platform ??
      (reportRecord !== undefined ? stringField(reportRecord, ['platform']) : undefined) ??
      '';
    const arch =
      options.arch ??
      (reportRecord !== undefined ? stringField(reportRecord, ['arch']) : undefined) ??
      '';
    const body: Record<string, unknown> = {
      code,
      nodeName: options.nodeName ?? options.name ?? 'unknown-node',
      hostname,
      platform,
      arch,
      agents: report ?? [],
      ...(options.capabilities !== undefined
        ? { capabilities: normalizeCapabilities(options.capabilities) }
        : {}),
    };
    const response = (await probeClient.requestInternal({
      path: '/api/lan/pair/exchange',
      init: { method: 'POST', body: JSON.stringify(body) },
      unauthenticated: true,
    })) as Record<string, unknown>;
    const credentialsRecord = isRecord(response.credentials) ? response.credentials : response;
    const nodeId =
      typeof credentialsRecord.nodeId === 'string' ? credentialsRecord.nodeId : undefined;
    const token = typeof credentialsRecord.token === 'string' ? credentialsRecord.token : undefined;
    const role =
      credentialsRecord.role === 'owner' || credentialsRecord.role === 'agent-worker'
        ? (credentialsRecord.role as LanRole)
        : 'agent-worker';
    if (token === undefined || nodeId === undefined) {
      throw new LanTeamError(
        'Pairing exchange response did not include credentials',
        502,
        response,
      );
    }
    const projects = Array.isArray(response.projects) ? (response.projects as LanProject[]) : [];
    const client = new LanTeamClient({
      serverUrl,
      token,
      nodeId,
      role,
      tlsFingerprint,
      tlsCertPem,
      maxRetries: options.maxRetries,
      baseDelayMs: options.baseDelayMs,
      fetchFn: options.fetchFn ?? options.fetch,
      sleep: options.sleep ?? options.sleepFn,
      random: options.random,
    });
    const credentials: LanJoinCredentials = {
      nodeId,
      token,
      role,
      ...(client.tlsCertPem !== null
        ? {
            tlsCertPem: client.tlsCertPem,
            ...(client.tlsFingerprint !== null ? { tlsFingerprint: client.tlsFingerprint } : {}),
          }
        : client.tlsFingerprint !== null
          ? { tlsFingerprint: client.tlsFingerprint }
          : {}),
    };
    client.credentials = credentials;
    client.projects = projects;
    const joined = Object.assign(client, credentials, { credentials, projects }) as LanTeamClient &
      LanTeamClientJoinResult;
    // `client` is exposed for destructuring callers (`const { client } = …`)
    // but defined non-enumerably so the joined client stays serializable.
    Object.defineProperty(joined, 'client', {
      value: client,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    return joined;
  }

  async join(options: LanJoinOptions): Promise<LanTeamClient & LanTeamClientJoinResult> {
    return LanTeamClient.join({
      ...options,
      serverUrl: options.serverUrl ?? this.serverUrl,
      tlsFingerprint: options.tlsFingerprint ?? options.tlsPin ?? this.tlsFingerprint,
      tlsCertPem: options.tlsCertPem ?? options.tlsCert ?? this.tlsCertPem,
    });
  }

  request<T = unknown>(path: string, init?: LanRequestInit): Promise<T>;
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  async request(pathOrMethod: string, pathOrInit?: unknown, maybeBody?: unknown): Promise<unknown> {
    const call = this.parseRequestCall(pathOrMethod, pathOrInit, maybeBody);
    return this.requestInternal(call);
  }

  private parseRequestCall(
    pathOrMethod: string,
    pathOrInit: unknown,
    maybeBody: unknown,
  ): RequestCall {
    const upper = pathOrMethod.trim().toUpperCase();
    const isMethodCall =
      typeof pathOrInit === 'string' &&
      (upper === 'GET' ||
        upper === 'POST' ||
        upper === 'PUT' ||
        upper === 'PATCH' ||
        upper === 'DELETE' ||
        upper === 'HEAD');
    if (isMethodCall) {
      const init: RequestInit = { method: upper };
      if (maybeBody !== undefined) {
        init.body = typeof maybeBody === 'string' ? maybeBody : JSON.stringify(maybeBody);
      }
      return { path: pathOrInit as string, init, unauthenticated: false };
    }
    const initRecord = isRecord(pathOrInit) ? pathOrInit : undefined;
    const init: RequestInit = initRecord !== undefined ? { ...(initRecord as RequestInit) } : {};
    if (maybeBody !== undefined) {
      init.body = typeof maybeBody === 'string' ? maybeBody : JSON.stringify(maybeBody);
    } else if (init.body !== undefined && typeof init.body !== 'string') {
      init.body = JSON.stringify(init.body);
    }
    const unauthenticated = initRecord !== undefined && initRecord.unauthenticated === true;
    delete (init as Record<string, unknown>).unauthenticated;
    return { path: pathOrMethod, init, unauthenticated };
  }

  private urlFor(requestPath: string): string {
    if (/^https?:\/\//i.test(requestPath)) {
      return requestPath;
    }
    const suffix = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
    return `${this.serverUrl}${suffix}`;
  }

  private delayForAttempt(attempt: number): number {
    const exponential = this.baseDelayMs * 2 ** attempt;
    const jitter = this.randomFn() * this.baseDelayMs;
    return exponential + jitter;
  }

  private async requestInternal(call: RequestCall): Promise<unknown> {
    const headers = new Headers(call.init?.headers ?? {});
    if (!headers.has('content-type') && call.init?.body !== undefined) {
      headers.set('content-type', 'application/json');
    }
    if (!call.unauthenticated && this.token !== undefined && this.token !== '') {
      headers.set('authorization', `Bearer ${this.token}`);
    }
    const init: RequestInit = { ...(call.init ?? {}), headers };
    const targetUrl = this.urlFor(call.path);
    // Fail closed before sending any credential: an https:// server with a
    // self-signed certificate must be reached only with the exact pinned
    // certificate (`ca` + `rejectUnauthorized: true` + SHA-256 pin check).
    // A fingerprint alone is not sufficient, and the default global fetch
    // must not silently downgrade this either.
    let targetProtocol: string | null = null;
    try {
      targetProtocol = new URL(targetUrl).protocol;
    } catch {
      targetProtocol = null;
    }
    if (targetProtocol === 'https:' && this.tlsCertPem === null && !this.hasCustomFetchFn) {
      throw new LanTeamError(
        'Refusing to contact https:// LAN team server without a pinned TLS certificate. ' +
          'Pass tlsCertPem / tlsCert / --tls-cert <base64url-der> (printed by `serve --lan` / `pair create`); ' +
          'a tlsFingerprint / --tls-pin alone is not sufficient.',
        0,
        {
          error: 'TLS_PIN_REQUIRED',
          message:
            'https:// LAN team server requires a pinned TLS certificate (tlsCertPem / --tls-cert)',
        },
      );
    }
    if (
      targetProtocol === 'http:' &&
      (this.tlsCertPem !== null || this.tlsFingerprint !== null) &&
      !this.hasCustomFetchFn
    ) {
      throw new LanTeamError(
        'Refusing to send credentials over cleartext http:// when a pinned TLS certificate is configured. ' +
          'Use the https:// server URL with --tls-cert, a loopback http:// URL through an SSH tunnel without a pin, or remove tlsCertPem/tlsFingerprint.',
        0,
        {
          error: 'TLS_PIN_REQUIRES_HTTPS',
          message: 'tlsCertPem/tlsFingerprint requires an https:// server URL',
        },
      );
    }
    let lastNetworkError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchFn(this.urlFor(call.path), init);
      } catch (error) {
        lastNetworkError = error;
        if (isFingerprintMismatchError(error)) {
          // A pin mismatch is never retryable and no HTTP was sent: fail
          // immediately with the mismatch preserved in the message.
          const detail = error instanceof Error ? error.message : String(error);
          const wrapped = new LanTeamError(
            `Network request to LAN team server failed: ${detail}`,
            0,
            { error: 'TLS_FINGERPRINT_MISMATCH', message: detail },
          ) as LanTeamError & { cause?: unknown; code?: string };
          wrapped.cause = error;
          wrapped.code = 'TLS_FINGERPRINT_MISMATCH';
          throw wrapped;
        }
        if (attempt < this.maxRetries) {
          await this.sleepFn(this.delayForAttempt(attempt));
          continue;
        }
        const detail = error instanceof Error ? error.message : String(error);
        const wrapped = new LanTeamError(
          `Network request to LAN team server failed: ${detail}`,
          0,
          { error: 'NETWORK_ERROR', message: detail },
        );
        (wrapped as LanTeamError & { cause?: unknown }).cause = error;
        throw wrapped;
      }
      const retryable =
        response.status === 502 || response.status === 503 || response.status === 504;
      if (retryable && attempt < this.maxRetries) {
        await response.text().catch(() => '');
        await this.sleepFn(this.delayForAttempt(attempt));
        continue;
      }
      const text = await response.text().catch(() => '');
      let parsed: unknown = null;
      if (text.trim() !== '') {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          parsed = text;
        }
      }
      if (!response.ok) {
        throw new LanTeamError(
          `LAN team request failed with status ${response.status}`,
          response.status,
          parsed,
        );
      }
      return parsed;
    }
    // Unreachable in practice; kept for exhaustiveness.
    throw lastNetworkError instanceof Error ? lastNetworkError : new Error('LAN request failed');
  }

  private unwrap<T>(result: unknown, key: string): T {
    if (isRecord(result) && key in result) {
      return result[key] as T;
    }
    return result as T;
  }

  private projectPath(projectId: string, suffix = ''): string {
    return `/api/lan/projects/${encodeURIComponent(projectId)}${suffix}`;
  }

  sinceSeqFor(projectId: string): number {
    return this.cursors.get(projectId) ?? 0;
  }

  getCursor(projectId: string): number {
    return this.sinceSeqFor(projectId);
  }

  setCursor(projectId: string, seq: number): void {
    if (Number.isInteger(seq) && seq >= 0) {
      this.cursors.set(projectId, seq);
    }
  }

  async heartbeat(
    agentsOrInput: AgentDiscoveryReport | DiscoveredAgent[] | LanHeartbeatInput | unknown,
    optionsOrCapabilities?:
      | LanHeartbeatOptions
      | MachineCapacitySnapshot
      | string[]
      | string
      | undefined,
  ): Promise<LanHeartbeatResult> {
    let agents: unknown = agentsOrInput;
    let capacity: MachineCapacitySnapshot | undefined;
    let capabilities: string[] | undefined;
    if (isRecord(agentsOrInput) && ('capacity' in agentsOrInput || 'agents' in agentsOrInput)) {
      const input = agentsOrInput as LanHeartbeatInput;
      // A discovery report also carries `agents` (plus hostname/platform/
      // arch) but never a top-level `capacity`; only treat the object as a
      // LanHeartbeatInput wrapper when it carries capacity or when its
      // agents value is not a discovery report shape. Report objects keep
      // their original pass-through behaviour.
      const looksLikeReport =
        'hostname' in agentsOrInput || 'platform' in agentsOrInput || 'detectedAt' in agentsOrInput;
      if (input.capacity !== undefined || !looksLikeReport) {
        capacity = input.capacity;
        const wrapperCapabilities = input.capabilities ?? input.cap;
        if (wrapperCapabilities !== undefined) {
          capabilities = normalizeCapabilities(wrapperCapabilities);
        }
        agents = input.agents ?? input.report;
      }
    }
    if (optionsOrCapabilities !== undefined) {
      if (Array.isArray(optionsOrCapabilities) || typeof optionsOrCapabilities === 'string') {
        capabilities = normalizeCapabilities(optionsOrCapabilities);
      } else if (isRecord(optionsOrCapabilities)) {
        const options = optionsOrCapabilities as LanHeartbeatOptions;
        let isOptionsObject = false;
        if ('capacity' in options) {
          capacity = options.capacity;
          isOptionsObject = true;
        }
        const optionCapabilities = options.capabilities ?? options.cap;
        if (optionCapabilities !== undefined) {
          capabilities = normalizeCapabilities(optionCapabilities);
          isOptionsObject = true;
        } else if ('capabilities' in options || 'cap' in options) {
          isOptionsObject = true;
        }
        if (
          !isOptionsObject &&
          Object.keys(options).some((key) => MACHINE_CAPACITY_SNAPSHOT_KEYS.has(key))
        ) {
          capacity = optionsOrCapabilities as unknown as MachineCapacitySnapshot;
        }
      }
    }
    if (
      capabilities === undefined &&
      isRecord(agents) &&
      ('capabilities' in agents || 'cap' in agents)
    ) {
      // A report object (`{ agents, capabilities, ... }`) passed as the first
      // argument already embeds any capabilities; only add the key when the
      // caller supplied capabilities separately (or embedded them).
      const embeddedCapabilities = agents.capabilities ?? agents.cap;
      if (embeddedCapabilities !== undefined) {
        capabilities = normalizeCapabilities(embeddedCapabilities);
      }
    }
    const nodeId = this.nodeId ?? 'owner';
    const result = await this.request<unknown>(
      `/api/lan/nodes/${encodeURIComponent(nodeId)}/heartbeat`,
      {
        method: 'POST',
        body: {
          agents,
          ...(capacity !== undefined ? { capacity } : {}),
          ...(capabilities !== undefined ? { capabilities } : {}),
        },
      },
    );
    return result as LanHeartbeatResult;
  }

  async claim(projectId: string, input: ClaimInput): Promise<LanClaimRecord> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/claims'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanClaimRecord>(result, 'claim');
  }

  async updateClaim(
    projectId: string,
    claimId: string,
    input: UpdateClaimInput,
  ): Promise<LanClaimRecord> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/claims/${encodeURIComponent(claimId)}`),
      { method: 'PATCH', body: input },
    );
    return this.unwrap<LanClaimRecord>(result, 'claim');
  }

  async releaseClaim(
    projectId: string,
    claimId: string,
    expectedVersion: number,
  ): Promise<LanClaimRecord> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/claims/${encodeURIComponent(claimId)}`),
      { method: 'DELETE', body: { expectedVersion } },
    );
    return this.unwrap<LanClaimRecord>(result, 'claim');
  }

  async listClaims(projectId: string): Promise<LanClaimRecord[]> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/claims'));
    return this.unwrap<LanClaimRecord[]>(result, 'claims');
  }

  async publishUpdate(projectId: string, payload: PublishUpdateInput | string): Promise<LanEvent> {
    const body = typeof payload === 'string' ? { summary: payload } : payload;
    const result = await this.request<unknown>(this.projectPath(projectId, '/updates'), {
      method: 'POST',
      body,
    });
    const record = isRecord(result) ? result : {};
    const event = (record.update ?? record.event ?? result) as LanEvent;
    // Deliberately do not advance the poll cursor here: pollEvents owns the
    // cursor so a publish-then-poll flow still observes every missed event.
    return event;
  }

  async pollEvents(
    projectId: string,
    options?:
      | {
          sinceSeq?: number;
          since?: number;
          waitMs?: number;
          limit?: number;
          taskId?: string | string[];
          taskIds?: string | string[];
          kind?: string | string[];
          kinds?: string | string[];
          type?: string | string[];
          excludeNodeId?: string | string[];
          excludeAgent?: string | string[];
          excludeSelf?: boolean;
          selfAgent?: string;
          agent?: string;
        }
      | number,
  ): Promise<LanPollEventsResult> {
    const opts = typeof options === 'number' ? { sinceSeq: options } : (options ?? {});
    const sinceSeq = opts.sinceSeq ?? opts.since ?? this.sinceSeqFor(projectId);
    const params = new URLSearchParams();
    params.set('sinceSeq', String(sinceSeq));
    if (opts.waitMs !== undefined) params.set('waitMs', String(opts.waitMs));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const addList = (key: string, value: string | string[] | undefined) => {
      if (value === undefined) return;
      const items = Array.isArray(value) ? value : [value];
      for (const item of items) {
        if (typeof item === 'string' && item.trim()) params.append(key, item);
      }
    };
    addList('taskId', opts.taskId);
    addList('taskId', opts.taskIds);
    addList('kind', opts.kind);
    addList('kind', opts.kinds);
    addList('kind', opts.type);
    addList('excludeNodeId', opts.excludeNodeId);
    addList('excludeAgent', opts.excludeAgent);
    if (opts.excludeSelf === true) {
      params.set('excludeSelf', '1');
      const selfAgent = opts.selfAgent ?? opts.agent;
      if (typeof selfAgent === 'string' && selfAgent.trim())
        params.set('selfAgent', selfAgent.trim());
    }
    const result = await this.request<unknown>(
      `${this.projectPath(projectId, '/events')}?${params.toString()}`,
    );
    const record = isRecord(result) ? result : {};
    const events = (
      Array.isArray(record.events)
        ? record.events
        : Array.isArray(record.updates)
          ? record.updates
          : Array.isArray(result)
            ? result
            : []
    ) as LanEvent[];
    const latestFromEvents = events.reduce(
      (max, event) => Math.max(max, typeof event.seq === 'number' ? event.seq : 0),
      0,
    );
    const latestSeq = typeof record.latestSeq === 'number' ? record.latestSeq : latestFromEvents;
    const nextSince =
      typeof record.nextSince === 'number'
        ? record.nextSince
        : typeof record.cursor === 'number'
          ? record.cursor
          : Math.max(latestSeq, latestFromEvents);
    // Advance only to nextSince (last delivered/scanned boundary). Do NOT jump to
    // latestSeq when hasMore or a limit truncated the page - that would skip events.
    // Server is authoritative for nextSince; Math.max keeps cursor monotonic.
    this.cursors.set(projectId, Math.max(sinceSeq, nextSince, latestFromEvents));
    return {
      projectId,
      events,
      updates: events,
      sinceSeq,
      latestSeq,
      cursor: typeof record.cursor === 'number' ? record.cursor : nextSince,
      nextSince,
      hasMore: record.hasMore === true,
      nextPollMs: typeof record.nextPollMs === 'number' ? record.nextPollMs : undefined,
      waitedMs: typeof record.waitedMs === 'number' ? record.waitedMs : undefined,
    };
  }

  async createTask(projectId: string, input: TaskInput): Promise<LanTaskRecord> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/tasks'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async updateTask(
    projectId: string,
    taskId: string,
    input: UpdateTaskInput,
  ): Promise<LanTaskRecord> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}`),
      { method: 'PATCH', body: input },
    );
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async listTasks(projectId: string, options?: ListRankedTasksOptions): Promise<LanTaskRecord[]> {
    const params = new URLSearchParams();
    if (options !== undefined) {
      if (options.status !== undefined) {
        params.set(
          'status',
          Array.isArray(options.status) ? options.status.join(',') : String(options.status),
        );
      }
      if (options.intentId !== undefined) {
        params.set('intentId', options.intentId === null ? 'null' : String(options.intentId));
      }
      if (options.minPriority !== undefined) {
        params.set('minPriority', String(options.minPriority));
      }
      if (options.ranked === true) {
        params.set('ranked', '1');
      }
      if (options.suitable === true) {
        params.set('suitable', '1');
      }
      if (options.stale === true) {
        params.set('stale', 'true');
      }
      const caps = normalizeCapabilities(options.capabilities);
      if (caps.length > 0) {
        params.set('capabilities', caps.join(','));
      }
      const agentsList =
        options.agents !== undefined
          ? Array.isArray(options.agents)
            ? options.agents
            : String(options.agents).split(',')
          : options.agentId !== undefined || options.agent !== undefined
            ? [String(options.agentId ?? options.agent)]
            : [];
      const cleanAgents = agentsList
        .map((entry) => String(entry).trim())
        .filter((entry) => entry !== '');
      if (cleanAgents.length > 0) {
        params.set('agents', cleanAgents.join(','));
      }
    }
    const query = params.toString();
    const result = await this.request<unknown>(
      `${this.projectPath(projectId, '/tasks')}${query === '' ? '' : `?${query}`}`,
    );
    return this.unwrap<LanTaskRecord[]>(result, 'tasks');
  }

  async listRankedTasks(
    projectId: string,
    options?: ListRankedTasksOptions,
  ): Promise<LanTaskRecord[]> {
    return this.listTasks(projectId, { ...options, ranked: true });
  }

  async claimNextTask(
    projectId: string,
    input: ClaimNextTaskInput = {},
  ): Promise<ClaimNextTaskResult> {
    const body: Record<string, unknown> = { ...(input as Record<string, unknown>) };
    if (body.capabilities !== undefined) {
      body.capabilities = normalizeCapabilities(body.capabilities);
    }
    const result = await this.request<unknown>(this.projectPath(projectId, '/tasks/claim-next'), {
      method: 'POST',
      body,
    });
    return result as ClaimNextTaskResult;
  }

  async claimTask(
    projectId: string,
    taskId: string,
    input: ClaimTaskInput | string = {},
  ): Promise<LanTaskRecord> {
    const body: Record<string, unknown> =
      typeof input === 'string' ? { agentId: input } : { ...(input as Record<string, unknown>) };
    if (body.capabilities !== undefined) {
      body.capabilities = normalizeCapabilities(body.capabilities);
    }
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/claim`),
      { method: 'POST', body },
    );
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async completeTask(
    projectId: string,
    taskId: string,
    input: CompleteTaskInput | string = {},
  ): Promise<LanTaskRecord> {
    const body: Record<string, unknown> =
      typeof input === 'string' ? { summary: input } : { ...(input as Record<string, unknown>) };
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/complete`),
      { method: 'POST', body },
    );
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async releaseTask(
    projectId: string,
    taskId: string,
    input: ReleaseTaskInput | string = {},
  ): Promise<LanTaskRecord> {
    const body: Record<string, unknown> =
      typeof input === 'string' ? { reason: input } : { ...(input as Record<string, unknown>) };
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/release`),
      { method: 'POST', body },
    );
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async renewTask(
    projectId: string,
    taskId: string,
    input: RenewTaskInput | number = {},
  ): Promise<LanTaskRecord> {
    const body: Record<string, unknown> =
      typeof input === 'number' ? { leaseMs: input } : { ...(input as Record<string, unknown>) };
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/renew`),
      { method: 'POST', body },
    );
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async reclaimTask(
    projectId: string,
    taskId: string,
    input: ReclaimTaskInput = {},
  ): Promise<LanTaskRecord> {
    const body: Record<string, unknown> = { ...(input as Record<string, unknown>) };
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/reclaim`),
      { method: 'POST', body },
    );
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async proposeIntent(
    projectId: string,
    input: Record<string, unknown>,
  ): Promise<LanIntentProposal> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intent-proposals'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanIntentProposal>(result, 'proposal');
  }

  async listProposals(projectId: string): Promise<LanIntentProposal[]> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intent-proposals'));
    return this.unwrap<LanIntentProposal[]>(result, 'proposals');
  }

  async createIntent(projectId: string, input: Record<string, unknown>): Promise<LanIntentRecord> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intents'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanIntentRecord>(result, 'intent');
  }

  async getIntent(projectId: string): Promise<LanIntentRecord | null> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intent'));
    return this.unwrap<LanIntentRecord | null>(result, 'intent');
  }

  async getTeamOverview(): Promise<LanTeamOverview> {
    const result = await this.request<unknown>('/api/team/overview');
    if (isRecord(result) && 'overview' in result && isRecord(result.overview)) {
      return result.overview as unknown as LanTeamOverview;
    }
    return result as LanTeamOverview;
  }

  async listNodes(): Promise<TeamNode[]> {
    const result = await this.request<unknown>('/api/lan/nodes');
    return this.unwrap<TeamNode[]>(result, 'nodes');
  }

  async listProjects(): Promise<LanProject[]> {
    const result = await this.request<unknown>('/api/lan/projects');
    return this.unwrap<LanProject[]>(result, 'projects');
  }

  async createProject(input: string | Record<string, unknown>): Promise<LanProject> {
    const body = typeof input === 'string' ? { id: input, name: input } : input;
    const result = await this.request<unknown>('/api/lan/projects', {
      method: 'POST',
      body,
    });
    return this.unwrap<LanProject>(result, 'project');
  }

  async getProject(projectId: string): Promise<LanProject> {
    const result = await this.request<unknown>(this.projectPath(projectId));
    return this.unwrap<LanProject>(result, 'project');
  }

  async getModel(projectId: string): Promise<Record<string, unknown>> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/model'));
    return (result ?? {}) as Record<string, unknown>;
  }

  async getModelOutcome(projectId: string, outcomeId: string): Promise<Record<string, unknown>> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/model/outcomes/${encodeURIComponent(outcomeId)}`),
    );
    return (result ?? {}) as Record<string, unknown>;
  }

  async getModelMeans(projectId: string): Promise<Record<string, unknown>> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/model/means'));
    return (result ?? {}) as Record<string, unknown>;
  }

  async getModelEvidence(
    projectId: string,
    filter?: { targetType?: string; targetId?: string },
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (filter?.targetType !== undefined) {
      params.set('targetType', filter.targetType);
    }
    if (filter?.targetId !== undefined) {
      params.set('targetId', filter.targetId);
    }
    const query = params.toString();
    const result = await this.request<unknown>(
      `${this.projectPath(projectId, '/model/evidence')}${query === '' ? '' : `?${query}`}`,
    );
    return (result ?? {}) as Record<string, unknown>;
  }

  async getTaskContext(
    projectId: string,
    taskId: string,
    options?: { cacheToken?: string; ifNoneMatch?: string; full?: boolean },
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    const token = options?.full ? undefined : (options?.cacheToken ?? options?.ifNoneMatch);
    if (token) params.set('cacheToken', token);
    const query = params.toString();
    const result = await this.request<unknown>(
      `${this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/context`)}${query ? `?${query}` : ''}`,
    );
    return (result ?? {}) as Record<string, unknown>;
  }

  async getTaskLinks(projectId: string, taskId: string): Promise<LanTaskLinks> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/links`),
    );
    return this.unwrap<LanTaskLinks>(result, 'links');
  }

  async putTaskLinks(
    projectId: string,
    taskId: string,
    links: LanTaskLinksInput,
  ): Promise<LanTaskLinks> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/links`),
      { method: 'PUT', body: links },
    );
    return this.unwrap<LanTaskLinks>(result, 'links');
  }

  async linkTask(
    projectId: string,
    taskId: string,
    links: LanTaskLinksInput,
  ): Promise<LanTaskLinks> {
    return this.putTaskLinks(projectId, taskId, links);
  }

  /** Additive union merge of task links (PATCH; never wipes existing lists). */
  async patchTaskLinks(
    projectId: string,
    taskId: string,
    links: LanTaskLinksInput,
  ): Promise<LanTaskLinks> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/links`),
      { method: 'PATCH', body: { ...links, mode: links.mode ?? 'merge' } },
    );
    return this.unwrap<LanTaskLinks>(result, 'links');
  }

  async createDecision(
    projectId: string,
    input: LanModelDecisionCreateInput & { taskId?: string },
  ): Promise<LanModelDecision> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/decisions'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanModelDecision>(result, 'decision');
  }

  async createMeans(
    projectId: string,
    input: LanModelDecisionCreateInput & { taskId?: string },
  ): Promise<LanModelDecision> {
    return this.createDecision(projectId, input);
  }

  async updateDecision(
    projectId: string,
    decisionId: string,
    input: LanModelDecisionUpdateInput & { taskId?: string },
  ): Promise<LanModelDecision> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/decisions/${encodeURIComponent(decisionId)}`),
      { method: 'PATCH', body: input },
    );
    return this.unwrap<LanModelDecision>(result, 'decision');
  }

  async updateMeans(
    projectId: string,
    decisionId: string,
    input: LanModelDecisionUpdateInput & { taskId?: string },
  ): Promise<LanModelDecision> {
    return this.updateDecision(projectId, decisionId, input);
  }

  async recordEvidence(
    projectId: string,
    input: LanModelEvidenceCreateInput & { taskId?: string },
  ): Promise<LanModelEvidence> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/evidence'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanModelEvidence>(result, 'evidence');
  }

  async recordTaskProgress(
    projectId: string,
    taskId: string,
    input: {
      summary: string;
      stage?: string;
      percent?: number;
      blockers?: string[];
      branch?: string | null;
      worktree?: string | null;
      machine?: string | null;
      hostname?: string | null;
      commitSha?: string | null;
      prUrl?: string | null;
      agent?: string;
      renewLeaseMs?: number;
    },
  ): Promise<{
    projectId: string;
    taskId: string;
    progress: TaskProgressEntry;
    execution: TaskExecutionContext | null;
    unackedDirectives: TaskDirective[];
    stall: TaskStallAssessment;
    task: LanTaskRecord;
  }> {
    return this.request(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/progress`),
      { method: 'POST', body: input },
    );
  }

  async issueTaskDirective(
    projectId: string,
    taskId: string,
    input: {
      summary: string;
      kind?: TaskDirectiveKind;
      details?: string;
      requiresAck?: boolean;
      issuedBy?: string;
    },
  ): Promise<{
    projectId: string;
    taskId: string;
    directive: TaskDirective;
    unackedDirectives: TaskDirective[];
    task: LanTaskRecord;
  }> {
    return this.request(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/directives`),
      { method: 'POST', body: input },
    );
  }

  async listTaskDirectives(
    projectId: string,
    taskId: string,
    options: { unacked?: boolean } = {},
  ): Promise<{
    projectId: string;
    taskId: string;
    directives: TaskDirective[];
    unackedCount: number;
    totalCount: number;
  }> {
    const query = options.unacked ? '?unacked=true' : '';
    return this.request(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/directives${query}`),
    );
  }

  async ackTaskDirective(
    projectId: string,
    taskId: string,
    directiveId: string,
    input: { note?: string; agent?: string } = {},
  ): Promise<{
    projectId: string;
    taskId: string;
    directive: TaskDirective;
    unackedDirectives: TaskDirective[];
    task: LanTaskRecord;
  }> {
    return this.request(
      this.projectPath(
        projectId,
        `/tasks/${encodeURIComponent(taskId)}/directives/${encodeURIComponent(directiveId)}/ack`,
      ),
      { method: 'POST', body: input },
    );
  }

  async handoffTask(
    projectId: string,
    taskId: string,
    input: {
      summary: string;
      reason?: string;
      nextSteps?: string[];
      blockers?: string[];
      targetAgent?: string;
      targetNodeId?: string;
      branch?: string | null;
      worktree?: string | null;
      machine?: string | null;
      hostname?: string | null;
      commitSha?: string | null;
      prUrl?: string | null;
      agent?: string;
    },
  ): Promise<{
    projectId: string;
    taskId: string;
    handoff: TaskHandoffPacket;
    task: LanTaskRecord;
  }> {
    return this.request(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/handoff`),
      { method: 'POST', body: input },
    );
  }

  async recordTaskFailedApproach(
    projectId: string,
    taskId: string,
    input: { approach: string; result: string; evidence?: string | null; agent?: string },
  ): Promise<{
    projectId: string;
    taskId: string;
    failedApproach: TaskFailedApproach;
    failedApproaches: TaskFailedApproach[];
    task: LanTaskRecord;
  }> {
    return this.request(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/failed-approach`),
      { method: 'POST', body: input },
    );
  }

  async listTaskFailedApproaches(
    projectId: string,
    taskId: string,
  ): Promise<{ projectId: string; taskId: string; failedApproaches: TaskFailedApproach[] }> {
    return this.request(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}/failed-approaches`),
    );
  }

  async getProjectCoordinationStatus(
    projectId: string,
    options: { noProgressMs?: number; unackedMs?: number } = {},
  ): Promise<ProjectCoordinationStatus> {
    const params = new URLSearchParams();
    if (options.noProgressMs !== undefined) {
      params.set('noProgressMs', String(options.noProgressMs));
    }
    if (options.unackedMs !== undefined) {
      params.set('unackedMs', String(options.unackedMs));
    }
    const qs = params.toString();
    return this.request(this.projectPath(projectId, `/coordination/status${qs ? `?${qs}` : ''}`));
  }

  async revokeNode(nodeId: string): Promise<TeamNode> {
    const result = await this.request<unknown>(`/api/lan/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'DELETE',
    });
    return this.unwrap<TeamNode>(result, 'node');
  }
}
