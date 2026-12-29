import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  cpus,
  freemem,
  loadavg,
  homedir as osHomedir,
  hostname as osHostname,
  totalmem,
} from 'node:os';
import path from 'node:path';

export const UNREADABLE_GRACE_MS = 10_000;

export const DEFAULT_POOL_SIZES: Record<string, number> = {
  blender: 2,
  'browser-capture': 1,
  gpu: 1,
  heavy: 2,
  'xr-headset': 1,
};

const QUIESCE_ENV_KEY = 'INTENTMEANS_QUIESCE_HELD';
const QUIESCE_DIR_NAME = 'quiesce';
const DEFAULT_POLL_INTERVAL_MS = 20;
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
const DEFAULT_QUIESCE_LEASE_MS = 10 * 60_000;

export interface MachineCoordinatorOptions {
  lockRoot?: string;
  root?: string;
  interopOpenClinXR?: boolean;
  poolSizes?: Record<string, number>;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  homeDir?: string;
  hostname?: string;
  cwd?: string;
  pollIntervalMs?: number;
  unreadableGraceMs?: number;
  graceMs?: number;
  now?: () => number;
  abortSignal?: AbortSignal;
  signal?: AbortSignal;
}

export interface MachineSlotOptions extends MachineCoordinatorOptions {
  pool?: string;
  label?: string;
  waitTimeoutMs?: number;
  timeoutMs?: number;
  waitMs?: number;
  timeout?: number;
  ttlMs?: number;
  leaseMs?: number;
  expiresInMs?: number;
  expiresAt?: string | number | Date;
}

export type WithMachineSlotOptions = MachineSlotOptions;

export interface SlotHolder {
  pid: number;
  hostname: string;
  startedAt: string;
  cwd: string;
  label: string;
  token: string;
  expiresAt?: string;
}

export interface QueueTicket {
  pid: number;
  hostname: string;
  createdAt: string;
  label: string;
  cwd: string;
}

export interface MachineSlotHandle {
  pool: string;
  root: string;
  index: number;
  slotIndex: number;
  token: string;
  holder: SlotHolder;
  slotPath: string;
  path: string;
  waitedMs: number;
  acquiredAt: string;
  acquiredAtMs: number;
  reentrant: boolean;
  released: boolean;
  release: (exit?: string | number | { exit?: string | number; reason?: string }) => boolean;
}

export interface MachineQuiesceOptions extends MachineCoordinatorOptions {
  label?: string;
  pools?: string[];
  waitTimeoutMs?: number;
  timeoutMs?: number;
  waitMs?: number;
  timeout?: number;
  drainTimeoutMs?: number;
  leaseMs?: number;
  ttlMs?: number;
  expiresInMs?: number;
  expiresAt?: string | number | Date;
}

export interface QuiesceHolder {
  pid: number;
  hostname: string;
  startedAt: string;
  expiresAt?: string;
  label: string;
  cwd: string;
  token: string;
  state: 'draining' | 'active' | string;
  pools: string[];
}

export interface QuiesceHandle {
  root: string;
  token: string;
  label: string;
  pools: string[];
  holder: QuiesceHolder;
  acquiredAt: string;
  acquiredAtMs: number;
  reentrant: boolean;
  released: boolean;
  release: () => boolean;
}

export interface MachinePoolStatus {
  pool: string;
  size: number;
  active: number;
  waiting: number;
  holders: Array<Omit<SlotHolder, 'token'> & { token?: undefined }>;
}

export interface MachineQuiesceStatus {
  active: boolean;
  state: string;
  pid: number;
  hostname: string;
  startedAt: string;
  expiresAt?: string;
  label: string;
  cwd: string;
  pools: string[];
}

export interface MachineCapacitySnapshot {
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

export interface MachineCoordinatorStatus {
  root: string;
  interopOpenClinXR: boolean;
  quiesce: MachineQuiesceStatus | null;
  pools: MachinePoolStatus[];
  capacity: MachineCapacitySnapshot;
}

export interface BuildSlotChildEnvOptions {
  cores?: number;
  jobWidth?: number;
  quiesceToken?: string | null;
}

export interface RunCommandWithMachineSlotOptions extends MachineSlotOptions {
  command?: string | string[];
  cmd?: string | string[];
  argv?: string[];
  args?: string[];
  cwd?: string;
  stdio?: SpawnOptions['stdio'];
  inheritStdio?: boolean;
  cores?: number;
  commandTimeoutMs?: number;
  runTimeoutMs?: number;
}

export interface RunCommandWithMachineSlotResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  waitedMs: number;
  heldMs: number;
  slot: MachineSlotHandle | null;
  pool: string;
  quiesced: boolean;
  stdout?: string;
  stderr?: string;
}

export class MachineCoordinatorError extends Error {
  readonly code: string = 'MACHINE_COORDINATOR_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'MachineCoordinatorError';
  }
}

export class MachineCoordinatorTimeoutError extends MachineCoordinatorError {
  override readonly code: string = 'MACHINE_COORDINATOR_TIMEOUT';
  readonly pool?: string;
  readonly waitedMs: number;
  readonly timeoutMs: number;

  constructor(message: string, options: { pool?: string; waitedMs: number; timeoutMs: number }) {
    super(message);
    this.name = 'MachineCoordinatorTimeoutError';
    this.pool = options.pool;
    this.waitedMs = options.waitedMs;
    this.timeoutMs = options.timeoutMs;
  }
}

export class MachineSlotTimeoutError extends MachineCoordinatorTimeoutError {
  constructor(message: string, options: { pool?: string; waitedMs: number; timeoutMs: number }) {
    super(message, options);
    this.name = 'MachineSlotTimeoutError';
  }
}

interface ResolvedContext {
  root: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  hostname: string;
  pollIntervalMs: number;
  unreadableGraceMs: number;
  now: () => number;
  options: MachineCoordinatorOptions;
}

interface CoordinatorAsyncContext {
  pools: Set<string>;
  quiesceToken?: string;
  quiesceRoot?: string;
}

interface RawSlotClaim {
  pool: string;
  index: number;
  slotPath: string;
  holder: SlotHolder;
}

type HolderClassification =
  | { state: 'absent' }
  | { state: 'live'; holder: SlotHolder; mtimeMs: number }
  | { state: 'dead'; holder: SlotHolder; mtimeMs: number }
  | { state: 'corrupt-live'; mtimeMs: number }
  | { state: 'corrupt-dead'; mtimeMs: number };

type TicketClassification = {
  fileName: string;
  path: string;
  ticket: QueueTicket | null;
  state: 'live' | 'dead' | 'corrupt-live' | 'corrupt-dead';
  mtimeMs: number;
};

type QuiesceClassification =
  | { state: 'absent' }
  | { state: 'live'; holder: QuiesceHolder; mtimeMs: number }
  | { state: 'stale'; holder: QuiesceHolder; mtimeMs: number }
  | { state: 'corrupt-live'; mtimeMs: number }
  | { state: 'corrupt-dead'; mtimeMs: number };

const coordinatorContext = new AsyncLocalStorage<CoordinatorAsyncContext>();
const envRefCounts = new Map<
  string,
  { count: number; original: string | undefined; value: string }
>();
const processReleaseCallbacks = new Set<() => void>();
let signalHandler: ((signal: NodeJS.Signals) => void) | null = null;
let handlingSignal = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function normalizePool(pool: string): string {
  const normalized = pool.trim().toLowerCase();
  if (
    !/^[a-z0-9][a-z0-9._-]*$/.test(normalized) ||
    normalized === '.' ||
    normalized.includes('..')
  ) {
    throw new MachineCoordinatorError(`Invalid machine pool name: ${pool}`);
  }
  return normalized;
}

export function slotHeldEnvKey(pool: string): string {
  return `INTENTMEANS_SLOT_HELD_${pool.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function poolEnvSuffix(pool: string): string {
  return pool.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function resolveContext(options: MachineCoordinatorOptions | string | undefined): ResolvedContext {
  const opts: MachineCoordinatorOptions =
    typeof options === 'string' ? { lockRoot: options } : (options ?? {});
  const env = opts.env ?? process.env;
  const homeDir = opts.homedir ?? opts.homeDir ?? osHomedir();
  const root = resolveMachineLockRoot({ ...opts, env, homedir: homeDir });
  const graceRaw = opts.unreadableGraceMs ?? opts.graceMs;
  return {
    root,
    env,
    homeDir,
    hostname: opts.hostname ?? osHostname(),
    pollIntervalMs: positiveFinite(opts.pollIntervalMs) ?? DEFAULT_POLL_INTERVAL_MS,
    unreadableGraceMs:
      typeof graceRaw === 'number' && Number.isFinite(graceRaw) && graceRaw >= 0
        ? graceRaw
        : UNREADABLE_GRACE_MS,
    now: opts.now ?? (() => Date.now()),
    options: opts,
  };
}

function isAbortRequested(ctx: ResolvedContext): boolean {
  return Boolean(ctx.options.abortSignal?.aborted || ctx.options.signal?.aborted);
}

export function resolveMachineLockRoot(options: MachineCoordinatorOptions | string = {}): string {
  const opts: MachineCoordinatorOptions =
    typeof options === 'string' ? { lockRoot: options } : options;
  if (opts.lockRoot) {
    return path.resolve(opts.lockRoot);
  }
  if (opts.root) {
    return path.resolve(opts.root);
  }
  const env = opts.env ?? process.env;
  if (env.INTENTMEANS_LOCK_ROOT) {
    return path.resolve(env.INTENTMEANS_LOCK_ROOT);
  }
  if (opts.interopOpenClinXR !== false) {
    if (env.OPENCLINXR_LOCK_ROOT) {
      return path.resolve(env.OPENCLINXR_LOCK_ROOT);
    }
    const homeDir = opts.homedir ?? opts.homeDir ?? osHomedir();
    const candidate = path.join(homeDir, '.openclinxr', 'locks');
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // Fall through to the IntentMeans-local root.
    }
  }
  const homeDir = opts.homedir ?? opts.homeDir ?? osHomedir();
  return path.join(homeDir, '.intentmeans', 'locks');
}

export function resolvePoolSizes(
  options: MachineCoordinatorOptions | string = {},
): Record<string, number> {
  const opts: MachineCoordinatorOptions =
    typeof options === 'string' ? { lockRoot: options } : options;
  const env = opts.env ?? process.env;
  const result: Record<string, number> = { ...DEFAULT_POOL_SIZES };
  for (const pool of Object.keys(result)) {
    const fromEnv = parsePoolSizeEnv(env, pool, opts);
    if (fromEnv !== undefined) {
      result[pool] = fromEnv;
    }
  }
  if (opts.poolSizes) {
    for (const [pool, size] of Object.entries(opts.poolSizes)) {
      const parsed = positiveFinite(size);
      if (parsed !== undefined) {
        result[normalizePool(pool)] = Math.floor(parsed);
      }
    }
  }
  return result;
}

function parsePoolSizeEnv(
  env: NodeJS.ProcessEnv,
  pool: string,
  opts: MachineCoordinatorOptions,
): number | undefined {
  if (opts.poolSizes?.[pool] !== undefined) {
    return undefined;
  }
  const suffix = poolEnvSuffix(pool);
  const raw = env[`INTENTMEANS_SLOTS_${suffix}`] ?? env[`OPENCLINXR_SLOTS_${suffix}`];
  if (!raw) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolvePoolSize(
  pool: string,
  options: MachineCoordinatorOptions | string = {},
): number {
  const normalized = normalizePool(pool);
  const opts: MachineCoordinatorOptions =
    typeof options === 'string' ? { lockRoot: options } : options;
  const explicit = opts.poolSizes?.[normalized] ?? opts.poolSizes?.[pool];
  const explicitParsed = positiveFinite(explicit);
  if (explicitParsed !== undefined) {
    return Math.floor(explicitParsed);
  }
  const env = opts.env ?? process.env;
  const suffix = poolEnvSuffix(normalized);
  const raw = env[`INTENTMEANS_SLOTS_${suffix}`] ?? env[`OPENCLINXR_SLOTS_${suffix}`];
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_POOL_SIZES[normalized] ?? 1;
}

export function computeJobWidth(cores: number, poolSize: number): number {
  const coreCount = Number.isFinite(cores) && cores > 0 ? Math.floor(cores) : 1;
  const slots = Number.isFinite(poolSize) && poolSize > 0 ? Math.floor(poolSize) : 1;
  return Math.max(1, Math.floor(coreCount / slots));
}

function externalEnvValue(ctx: ResolvedContext, key: string): string | undefined {
  const value = ctx.env[key];
  if (value === undefined) {
    return undefined;
  }
  if (ctx.env === process.env && (envRefCounts.get(key)?.count ?? 0) > 0) {
    return undefined;
  }
  return value;
}

function retainProcessEnv(key: string, value: string): void {
  const existing = envRefCounts.get(key);
  if (existing && existing.value === value) {
    existing.count += 1;
  } else if (existing) {
    existing.count += 1;
    existing.value = value;
  } else {
    envRefCounts.set(key, { count: 1, original: process.env[key], value });
  }
  process.env[key] = value;
}

function releaseProcessEnv(key: string, value: string): void {
  const existing = envRefCounts.get(key);
  if (!existing || existing.value !== value) {
    return;
  }
  existing.count -= 1;
  if (existing.count > 0) {
    return;
  }
  envRefCounts.delete(key);
  if (existing.original === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = existing.original;
  }
}

function registerProcessCleanup(callback: () => void): void {
  processReleaseCallbacks.add(callback);
  if (!signalHandler) {
    signalHandler = (signal: NodeJS.Signals) => {
      if (handlingSignal) {
        return;
      }
      handlingSignal = true;
      try {
        for (const release of [...processReleaseCallbacks]) {
          try {
            release();
          } catch {
            // Signal cleanup is best effort; the process is exiting anyway.
          }
        }
      } finally {
        uninstallSignalHandlers();
        handlingSignal = false;
        try {
          process.kill(process.pid, signal);
        } catch {
          process.exit(signal === 'SIGINT' ? 130 : 143);
        }
      }
    };
    process.on('SIGINT', signalHandler);
    process.on('SIGTERM', signalHandler);
  }
}

function unregisterProcessCleanup(callback: () => void): void {
  processReleaseCallbacks.delete(callback);
  if (processReleaseCallbacks.size === 0) {
    uninstallSignalHandlers();
  }
}

function uninstallSignalHandlers(): void {
  if (!signalHandler) {
    return;
  }
  process.removeListener('SIGINT', signalHandler);
  process.removeListener('SIGTERM', signalHandler);
  signalHandler = null;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) {
    return false;
  }
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errCode(error) === 'EPERM';
  }
}

function atomicPublishJson(targetPath: string, value: unknown): boolean {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const draftPath = `${targetPath}.draft-${process.pid}-${randomUUID()}.tmp`;
  try {
    writeFileSync(draftPath, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx' });
    try {
      linkSync(draftPath, targetPath);
      return true;
    } catch (error) {
      if (errCode(error) === 'EEXIST') {
        return false;
      }
      throw error;
    }
  } finally {
    rmSync(draftPath, { force: true });
  }
}

function readJsonFile(filePath: string): unknown | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

function fileMtimeMs(filePath: string): number | null {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

function normalizeHolder(
  value: Record<string, unknown>,
  ctx: ResolvedContext,
  mtimeMs: number,
): SlotHolder | null {
  const pid = value.pid;
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) {
    return null;
  }
  const holder: SlotHolder = {
    pid,
    hostname: typeof value.hostname === 'string' ? value.hostname : ctx.hostname,
    startedAt:
      typeof value.startedAt === 'string' ? value.startedAt : new Date(mtimeMs).toISOString(),
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
    label: typeof value.label === 'string' ? value.label : '',
    token: typeof value.token === 'string' ? value.token : '',
  };
  if (typeof value.expiresAt === 'string') {
    holder.expiresAt = value.expiresAt;
  }
  return holder;
}

function classifyHolderFile(filePath: string, ctx: ResolvedContext): HolderClassification {
  const mtimeMs = fileMtimeMs(filePath);
  if (mtimeMs === null) {
    return { state: 'absent' };
  }
  const parsed = readJsonFile(filePath);
  if (isRecord(parsed)) {
    const holder = normalizeHolder(parsed, ctx, mtimeMs);
    if (holder) {
      return isPidAlive(holder.pid)
        ? { state: 'live', holder, mtimeMs }
        : { state: 'dead', holder, mtimeMs };
    }
  }
  const ageMs = Math.max(0, ctx.now() - mtimeMs);
  return ageMs > ctx.unreadableGraceMs
    ? { state: 'corrupt-dead', mtimeMs }
    : { state: 'corrupt-live', mtimeMs };
}

function releaseTokenVerifiedFile(filePath: string, token: string): boolean {
  if (!token) {
    return false;
  }
  const parsed = readJsonFile(filePath);
  if (!isRecord(parsed) || parsed.token !== token) {
    return false;
  }
  try {
    rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function reclaimStaleFile(
  filePath: string,
  classification: HolderClassification | QuiesceClassification,
): void {
  if (classification.state === 'dead' || classification.state === 'stale') {
    const token = classification.holder.token;
    if (token && releaseTokenVerifiedFile(filePath, token)) {
      return;
    }
  }
  if (classification.state !== 'absent' && classification.state !== 'live') {
    const trashPath = `${filePath}.stale-${process.pid}-${randomUUID()}.tmp`;
    try {
      renameSync(filePath, trashPath);
      rmSync(trashPath, { force: true });
    } catch {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Another process may have reclaimed it first.
      }
    }
  }
}

function ttlMsFromOptions(options: MachineSlotOptions | MachineQuiesceOptions): number | undefined {
  if (options.expiresAt !== undefined) {
    const when =
      options.expiresAt instanceof Date
        ? options.expiresAt.getTime()
        : typeof options.expiresAt === 'number'
          ? options.expiresAt
          : Date.parse(options.expiresAt);
    return Number.isFinite(when) ? when : undefined;
  }
  return options.ttlMs ?? options.leaseMs ?? options.expiresInMs;
}

function expiryFromOptions(
  options: MachineSlotOptions | MachineQuiesceOptions,
  startedAtMs: number,
): string | undefined {
  const ttl = ttlMsFromOptions(options);
  if (ttl === undefined) {
    return undefined;
  }
  if (ttl <= 0) {
    return undefined;
  }
  if (options.expiresAt !== undefined) {
    return new Date(ttl).toISOString();
  }
  return new Date(startedAtMs + ttl).toISOString();
}

function appendUsageLog(root: string, entry: Record<string, unknown>): void {
  try {
    mkdirSync(root, { recursive: true });
    appendFileSync(path.join(root, 'usage.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Usage logging must never break slot release.
  }
}

const SEQ_MARKER_DIR = '.seq.d';
const SEQ_MARKER_NAME = /^\d{16}$/;

function readSeqCounter(seqPath: string): number {
  try {
    const raw = readFileSync(seqPath, 'utf8').trim();
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  } catch {
    // Missing or corrupt sequence file starts at 0.
  }
  return 0;
}

function seqMarkerName(n: number): string {
  return String(n).padStart(16, '0');
}

function listSeqMarkers(markerDir: string): number[] {
  let names: string[];
  try {
    names = readdirSync(markerDir);
  } catch {
    return [];
  }
  const markers: number[] = [];
  for (const name of names) {
    if (!SEQ_MARKER_NAME.test(name)) {
      continue;
    }
    const parsed = Number.parseInt(name, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      markers.push(parsed);
    }
  }
  return markers;
}

/** Creates marker n exclusively; returns false when another allocator already created it. */
function tryCreateSeqMarker(markerDir: string, n: number): boolean {
  const target = path.join(markerDir, seqMarkerName(n));
  const draft = path.join(markerDir, `.draft-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(draft, `${n}\n`, { encoding: 'utf8', flag: 'wx' });
    try {
      linkSync(draft, target);
      return true;
    } catch (error) {
      if (errCode(error) === 'EEXIST') {
        return false;
      }
      throw error;
    }
  } finally {
    rmSync(draft, { force: true });
  }
}

/**
 * Best-effort monotonic update of the legacy `.seq` counter so older readers and
 * downgraded processes keep counting upward. The marker files stay authoritative.
 */
function publishSeqCounter(seqPath: string, n: number): void {
  if (readSeqCounter(seqPath) >= n) {
    return;
  }
  const tmp = `${seqPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, `${n}\n`, 'utf8');
    if (readSeqCounter(seqPath) >= n) {
      return;
    }
    renameSync(tmp, seqPath);
  } catch {
    // Marker files remain authoritative if the legacy counter cannot be written.
  } finally {
    rmSync(tmp, { force: true });
  }
}

const SEQ_ISSUED_LOG = '.issued';
const SEQ_TEST_PAUSE_ENV = 'INTENTMEANS_QUEUE_SEQ_TEST_PAUSE_DIR';

interface IssuedSeqLog {
  /** Every number at or below the floor was issued before the log existed. */
  floor: number;
  issued: Set<number>;
  max: number;
}

function readIssuedSeqLog(markerDir: string): IssuedSeqLog | null {
  let raw: string;
  try {
    raw = readFileSync(path.join(markerDir, SEQ_ISSUED_LOG), 'utf8');
  } catch {
    return null;
  }
  let floor = 0;
  let max = 0;
  const issued = new Set<number>();
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (text.startsWith('floor ')) {
      const parsed = Number.parseInt(text.slice(6), 10);
      if (Number.isSafeInteger(parsed) && parsed > floor) {
        floor = parsed;
      }
      continue;
    }
    if (!/^\d+$/.test(text)) {
      continue;
    }
    const parsed = Number.parseInt(text, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      issued.add(parsed);
      if (parsed > max) {
        max = parsed;
      }
    }
  }
  return { floor, issued, max: Math.max(max, floor) };
}

/**
 * Creates the issued-number log once. Its floor is the high-water mark observed at
 * creation, so numbers issued (and compacted away) before the log existed still
 * count as issued.
 */
function ensureIssuedSeqLog(markerDir: string, seqPath: string): IssuedSeqLog {
  const existing = readIssuedSeqLog(markerDir);
  if (existing) {
    return existing;
  }
  const markers = listSeqMarkers(markerDir);
  const highestMarker = markers.length > 0 ? Math.max(...markers) : 0;
  const floor = Math.max(readSeqCounter(seqPath), highestMarker);
  const logPath = path.join(markerDir, SEQ_ISSUED_LOG);
  const draft = path.join(markerDir, `.draft-issued-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(draft, `floor ${floor}\n`, { encoding: 'utf8', flag: 'wx' });
    try {
      linkSync(draft, logPath);
    } catch (error) {
      if (errCode(error) !== 'EEXIST') {
        throw error;
      }
    }
  } finally {
    rmSync(draft, { force: true });
  }
  return readIssuedSeqLog(markerDir) ?? { floor, issued: new Set<number>(), max: floor };
}

function wasSeqIssued(log: IssuedSeqLog, n: number): boolean {
  return n <= log.floor || log.issued.has(n);
}

/**
 * Test-only scheduling gate: when INTENTMEANS_QUEUE_SEQ_TEST_PAUSE_DIR is set, an
 * allocator signals `arrived` after computing its candidate and waits for
 * `release`, which lets a test pause one allocator between reading the
 * high-water mark and claiming its number. Unset in normal operation.
 */
function pauseForSeqTestGate(): void {
  const gateDir = process.env[SEQ_TEST_PAUSE_ENV];
  if (!gateDir) {
    return;
  }
  try {
    writeFileSync(path.join(gateDir, 'arrived'), `${process.pid}\n`, 'utf8');
  } catch {
    return;
  }
  const release = path.join(gateDir, 'release');
  const deadline = Date.now() + 20_000;
  while (!existsSync(release) && Date.now() < deadline) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    } catch {
      const until = Date.now() + 5;
      while (Date.now() < until) {
        // Busy-wait fallback.
      }
    }
  }
}

/**
 * Removes logged markers strictly below the current highest marker, which is
 * always kept. A marker that is not yet recorded in the issued log belongs to an
 * allocator that has claimed it but not finished, so it is left in place.
 */
function compactSeqMarkers(markerDir: string, log: IssuedSeqLog): void {
  const markers = listSeqMarkers(markerDir);
  if (markers.length < 2) {
    return;
  }
  const highest = Math.max(...markers);
  for (const marker of markers) {
    if (marker < highest && wasSeqIssued(log, marker)) {
      try {
        rmSync(path.join(markerDir, seqMarkerName(marker)), { force: true });
      } catch {
        // Another allocator may have compacted it first.
      }
    }
  }
}

/**
 * Allocates a unique, monotonically increasing queue sequence number.
 *
 * Each number is claimed by exclusively creating a marker file (hard link, which
 * fails with EEXIST if the marker already exists). Because a claim never depends
 * on removing another process's lock, a paused, suspended, or slow allocator can
 * never be displaced and hand out a duplicate. This replaces the earlier
 * `.seq.lock` directory lock, whose age-based (>10 s) stale-lock removal could
 * let two allocators write the same sequence. A leftover `.seq.lock` is ignored.
 * The legacy `.seq` counter is still read (so upgrades continue from it) and
 * written monotonically for older readers.
 *
 * Compaction removes markers below the highest one, so a marker's absence does
 * not prove its number was never issued: an allocator paused after computing its
 * candidate can resume after that marker was compacted and re-create it. Every
 * issued number is therefore recorded in the append-only `.seq.d/.issued` log
 * before it is returned, and a successful claim of a number already in the log is
 * rejected and retried from the current high-water mark.
 */
function allocateQueueSequence(dir: string): number {
  mkdirSync(dir, { recursive: true });
  const seqPath = path.join(dir, '.seq');
  const markerDir = path.join(dir, SEQ_MARKER_DIR);
  mkdirSync(markerDir, { recursive: true });
  const logPath = path.join(markerDir, SEQ_ISSUED_LOG);
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    let log = ensureIssuedSeqLog(markerDir, seqPath);
    const markers = listSeqMarkers(markerDir);
    const highestMarker = markers.length > 0 ? Math.max(...markers) : 0;
    const next = Math.max(readSeqCounter(seqPath), highestMarker, log.max) + 1;
    pauseForSeqTestGate();
    if (tryCreateSeqMarker(markerDir, next)) {
      // Re-read: the number may have been issued and compacted while we were paused.
      log = readIssuedSeqLog(markerDir) ?? log;
      if (wasSeqIssued(log, next)) {
        // Lost a claim to an already issued number; recompute from the high-water mark.
      } else {
        appendFileSync(logPath, `${next}\n`, 'utf8');
        publishSeqCounter(seqPath, next);
        log.issued.add(next);
        compactSeqMarkers(markerDir, log);
        return next;
      }
    }
    // Lost the race for this number; brief backoff, then recompute the high-water mark.
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    } catch {
      const until = Date.now() + 1;
      while (Date.now() < until) {
        // Busy-wait fallback when Atomics.wait is unavailable.
      }
    }
  }
  // Do not invent a sequence: a wall-clock fallback would reorder waiters.
  throw new MachineCoordinatorError('Could not allocate queue sequence in ' + dir);
}

function makeQueueTicket(
  ctx: ResolvedContext,
  dir: string,
  label: string,
  cwd: string,
): { ticket: QueueTicket; fileName: string } {
  const now = ctx.now();
  const ticket: QueueTicket = {
    pid: process.pid,
    hostname: ctx.hostname,
    createdAt: new Date(now).toISOString(),
    label,
    cwd,
  };
  const paddedMs = String(Math.trunc(now)).padStart(13, '0');
  const seq = allocateQueueSequence(dir);
  const paddedSeq = String(Math.trunc(seq)).padStart(8, '0');
  return {
    ticket,
    fileName: `${paddedMs}-${paddedSeq}-${process.pid}-${randomUUID()}.json`,
  };
}

function enqueueTicket(
  dir: string,
  ctx: ResolvedContext,
  label: string,
  cwd: string,
): { ticketPath: string; ticket: QueueTicket } {
  mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const { ticket, fileName } = makeQueueTicket(ctx, dir, label, cwd);
    const ticketPath = path.join(dir, fileName);
    if (atomicPublishJson(ticketPath, ticket)) {
      return { ticketPath, ticket };
    }
  }
  throw new MachineCoordinatorError(`Could not enqueue ticket in ${dir}`);
}

function normalizeTicket(
  value: Record<string, unknown>,
  ctx: ResolvedContext,
  mtimeMs: number,
): QueueTicket | null {
  const pid = value.pid;
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) {
    return null;
  }
  return {
    pid,
    hostname: typeof value.hostname === 'string' ? value.hostname : ctx.hostname,
    createdAt:
      typeof value.createdAt === 'string' ? value.createdAt : new Date(mtimeMs).toISOString(),
    label: typeof value.label === 'string' ? value.label : '',
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
  };
}

interface TicketSortKey {
  ms: number;
  seq: number;
  pid: number;
  name: string;
}

function parseTicketSortKey(fileName: string): TicketSortKey {
  // New format: <ms13>-<seq>-<pid>-<uuid>.json
  const next = /^(\d{13})-(\d+)-(\d+)-([0-9a-f-]{36})\.json$/.exec(fileName);
  if (next) {
    return {
      ms: Number(next[1]),
      seq: Number(next[2]),
      pid: Number(next[3]),
      name: fileName,
    };
  }
  // Legacy format: <ms13>-<pid>-<uuid>.json (pre-sequence; UUID tie-break was random).
  const legacy = /^(\d{13})-(\d+)-([0-9a-f-]{36})\.json$/.exec(fileName);
  if (legacy) {
    return {
      ms: Number(legacy[1]),
      seq: -1,
      pid: Number(legacy[2]),
      name: fileName,
    };
  }
  // Unknown names sort last, but remain readable/visible.
  return {
    ms: Number.POSITIVE_INFINITY,
    seq: Number.POSITIVE_INFINITY,
    pid: Number.POSITIVE_INFINITY,
    name: fileName,
  };
}

function compareTicketFileNames(a: string, b: string): number {
  const ka = parseTicketSortKey(a);
  const kb = parseTicketSortKey(b);
  if (ka.ms !== kb.ms) {
    return ka.ms - kb.ms;
  }
  if (ka.seq !== kb.seq) {
    return ka.seq - kb.seq;
  }
  if (ka.pid !== kb.pid) {
    return ka.pid - kb.pid;
  }
  return ka.name.localeCompare(kb.name);
}

function listQueueTickets(dir: string, ctx: ResolvedContext): TicketClassification[] {
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort(compareTicketFileNames);
  } catch {
    return [];
  }
  const entries: TicketClassification[] = [];
  for (const fileName of names) {
    const ticketPath = path.join(dir, fileName);
    const mtimeMs = fileMtimeMs(ticketPath);
    if (mtimeMs === null) {
      continue;
    }
    const parsed = readJsonFile(ticketPath);
    if (isRecord(parsed)) {
      const ticket = normalizeTicket(parsed, ctx, mtimeMs);
      if (ticket) {
        entries.push({
          fileName,
          path: ticketPath,
          ticket,
          state: isPidAlive(ticket.pid) ? 'live' : 'dead',
          mtimeMs,
        });
        continue;
      }
    }
    const ageMs = Math.max(0, ctx.now() - mtimeMs);
    entries.push({
      fileName,
      path: ticketPath,
      ticket: null,
      state: ageMs > ctx.unreadableGraceMs ? 'corrupt-dead' : 'corrupt-live',
      mtimeMs,
    });
  }
  return entries;
}

function pruneDeadTickets(dir: string, ctx: ResolvedContext): TicketClassification[] {
  const entries = listQueueTickets(dir, ctx);
  for (const entry of entries) {
    if (entry.state === 'dead' || entry.state === 'corrupt-dead') {
      try {
        rmSync(entry.path, { force: true });
      } catch {
        // Racing reclaim is fine.
      }
    }
  }
  return entries.filter((entry) => entry.state === 'live' || entry.state === 'corrupt-live');
}

function normalizeQuiesceHolder(
  value: Record<string, unknown>,
  ctx: ResolvedContext,
  mtimeMs: number,
): QuiesceHolder | null {
  const pid = value.pid;
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) {
    return null;
  }
  const pools = Array.isArray(value.pools)
    ? value.pools.filter((pool): pool is string => typeof pool === 'string')
    : [];
  const holder: QuiesceHolder = {
    pid,
    hostname: typeof value.hostname === 'string' ? value.hostname : ctx.hostname,
    startedAt:
      typeof value.startedAt === 'string' ? value.startedAt : new Date(mtimeMs).toISOString(),
    label: typeof value.label === 'string' ? value.label : '',
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
    token: typeof value.token === 'string' ? value.token : '',
    state: typeof value.state === 'string' ? value.state : 'active',
    pools,
  };
  if (typeof value.expiresAt === 'string') {
    holder.expiresAt = value.expiresAt;
  }
  return holder;
}

function quiesceActivePath(root: string): string {
  return path.join(root, QUIESCE_DIR_NAME, 'active.json');
}

function quiesceDir(root: string): string {
  return path.join(root, QUIESCE_DIR_NAME);
}

function classifyQuiesce(ctx: ResolvedContext): QuiesceClassification {
  const filePath = quiesceActivePath(ctx.root);
  const mtimeMs = fileMtimeMs(filePath);
  if (mtimeMs === null) {
    return { state: 'absent' };
  }
  const parsed = readJsonFile(filePath);
  if (isRecord(parsed)) {
    const holder = normalizeQuiesceHolder(parsed, ctx, mtimeMs);
    if (holder) {
      const expired =
        holder.expiresAt !== undefined &&
        Number.isFinite(Date.parse(holder.expiresAt)) &&
        Date.parse(holder.expiresAt) <= ctx.now();
      return isPidAlive(holder.pid) && !expired
        ? { state: 'live', holder, mtimeMs }
        : { state: 'stale', holder, mtimeMs };
    }
  }
  const ageMs = Math.max(0, ctx.now() - mtimeMs);
  return ageMs > ctx.unreadableGraceMs
    ? { state: 'corrupt-dead', mtimeMs }
    : { state: 'corrupt-live', mtimeMs };
}

function isQuiesceLive(classification: QuiesceClassification): boolean {
  return classification.state === 'live' || classification.state === 'corrupt-live';
}

export function isQuiesceActive(rootOrOptions: string | MachineCoordinatorOptions = {}): boolean {
  return isQuiesceLive(classifyQuiesce(resolveContext(rootOrOptions)));
}

export function readActiveQuiesce(
  rootOrOptions: string | MachineCoordinatorOptions = {},
): QuiesceHolder | null {
  const classification = classifyQuiesce(resolveContext(rootOrOptions));
  return classification.state === 'live' ? classification.holder : null;
}

function currentAsyncContext(): CoordinatorAsyncContext | undefined {
  return coordinatorContext.getStore();
}

function alsQuiesceToken(ctx: ResolvedContext): string | undefined {
  const store = currentAsyncContext();
  if (!store?.quiesceToken) {
    return undefined;
  }
  if (store.quiesceRoot && store.quiesceRoot !== ctx.root) {
    return undefined;
  }
  return store.quiesceToken;
}

function externalQuiesceToken(ctx: ResolvedContext): string | undefined {
  return externalEnvValue(ctx, QUIESCE_ENV_KEY);
}

function quiesceBypassToken(ctx: ResolvedContext): string | undefined {
  return alsQuiesceToken(ctx) ?? externalQuiesceToken(ctx);
}

function hasQuiesceBypass(ctx: ResolvedContext, liveHolder?: QuiesceHolder): boolean {
  const alsToken = alsQuiesceToken(ctx);
  if (alsToken) {
    return true;
  }
  const externalToken = externalQuiesceToken(ctx);
  if (!externalToken) {
    return false;
  }
  if (!liveHolder) {
    return true;
  }
  return !liveHolder.token || externalToken === liveHolder.token;
}

function externalSlotHeld(ctx: ResolvedContext, pool: string): boolean {
  if (externalEnvValue(ctx, slotHeldEnvKey(pool)) === '1') {
    return true;
  }
  return pool === 'heavy' && externalEnvValue(ctx, 'OPENCLINXR_HEAVY_SLOT_HELD') === '1';
}

function tryClaimRawSlot(
  ctx: ResolvedContext,
  pool: string,
  index: number,
  options: { label: string; cwd: string; ttlMs?: number; expiresAt?: string | number | Date },
): RawSlotClaim | null {
  const poolDir = path.join(ctx.root, pool);
  mkdirSync(poolDir, { recursive: true });
  const slotPath = path.join(poolDir, `slot-${index}.json`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const classification = classifyHolderFile(slotPath, ctx);
    if (classification.state === 'live' || classification.state === 'corrupt-live') {
      return null;
    }
    if (classification.state === 'dead' || classification.state === 'corrupt-dead') {
      reclaimStaleFile(slotPath, classification);
    }
    const nowMs = ctx.now();
    const holder: SlotHolder = {
      pid: process.pid,
      hostname: ctx.hostname,
      startedAt: new Date(nowMs).toISOString(),
      cwd: options.cwd,
      label: options.label,
      token: randomUUID(),
    };
    const expiresAt = expiryFromOptions(options, nowMs);
    if (expiresAt) {
      holder.expiresAt = expiresAt;
    }
    if (atomicPublishJson(slotPath, holder)) {
      return { pool, index, slotPath, holder };
    }
  }
  return null;
}

function createSlotHandle(
  ctx: ResolvedContext,
  raw: RawSlotClaim,
  waitedMs: number,
  options: { logUsage: boolean },
): MachineSlotHandle {
  const acquiredAtMs = ctx.now();
  let cleanupCallback: (() => void) | null = null;
  const handle: MachineSlotHandle = {
    pool: raw.pool,
    root: ctx.root,
    index: raw.index,
    slotIndex: raw.index,
    token: raw.holder.token,
    holder: raw.holder,
    slotPath: raw.slotPath,
    path: raw.slotPath,
    waitedMs,
    acquiredAt: raw.holder.startedAt,
    acquiredAtMs,
    reentrant: false,
    released: false,
    release: (exit) => {
      if (handle.released) {
        return false;
      }
      handle.released = true;
      if (cleanupCallback) {
        unregisterProcessCleanup(cleanupCallback);
        cleanupCallback = null;
      }
      releaseProcessEnv(slotHeldEnvKey(raw.pool), '1');
      if (raw.pool === 'heavy') {
        releaseProcessEnv('OPENCLINXR_HEAVY_SLOT_HELD', '1');
      }
      const removed = releaseTokenVerifiedFile(raw.slotPath, raw.holder.token);
      if (options.logUsage) {
        const exitValue =
          exit === undefined
            ? 'ok'
            : typeof exit === 'object'
              ? (exit.exit ?? exit.reason ?? 'ok')
              : exit;
        appendUsageLog(ctx.root, {
          pool: raw.pool,
          label: raw.holder.label,
          cwd: raw.holder.cwd,
          waitedMs,
          heldMs: Math.max(0, ctx.now() - acquiredAtMs),
          exit: exitValue,
        });
      }
      return removed;
    },
  };
  cleanupCallback = () => {
    handle.release('signal');
  };
  registerProcessCleanup(cleanupCallback);
  retainProcessEnv(slotHeldEnvKey(raw.pool), '1');
  if (raw.pool === 'heavy') {
    retainProcessEnv('OPENCLINXR_HEAVY_SLOT_HELD', '1');
  }
  return handle;
}

function createPseudoSlotHandle(
  ctx: ResolvedContext,
  pool: string,
  label: string,
  cwd: string,
): MachineSlotHandle {
  const nowMs = ctx.now();
  const holder: SlotHolder = {
    pid: process.pid,
    hostname: ctx.hostname,
    startedAt: new Date(nowMs).toISOString(),
    cwd,
    label,
    token: '',
  };
  const handle: MachineSlotHandle = {
    pool,
    root: ctx.root,
    index: -1,
    slotIndex: -1,
    token: '',
    holder,
    slotPath: '',
    path: '',
    waitedMs: 0,
    acquiredAt: holder.startedAt,
    acquiredAtMs: nowMs,
    reentrant: true,
    released: false,
    release: () => {
      handle.released = true;
      return false;
    },
  };
  return handle;
}

interface AcquiredSlotExecution {
  handle: MachineSlotHandle;
  waitedMs: number;
  quiesced: boolean;
}

async function acquireSlotExecution(
  ctx: ResolvedContext,
  options: MachineSlotOptions & { pool: string; label: string },
): Promise<AcquiredSlotExecution> {
  const pool = normalizePool(options.pool);
  const cwd = options.cwd ?? ctx.options.cwd ?? process.cwd();
  const store = currentAsyncContext();
  if (store?.pools.has(pool)) {
    return {
      handle: createPseudoSlotHandle(ctx, pool, options.label, cwd),
      waitedMs: 0,
      quiesced: false,
    };
  }
  if (externalSlotHeld(ctx, pool)) {
    return {
      handle: createPseudoSlotHandle(ctx, pool, options.label, cwd),
      waitedMs: 0,
      quiesced: false,
    };
  }
  const quiesceClassification = classifyQuiesce(ctx);
  const liveHolder =
    quiesceClassification.state === 'live' ? quiesceClassification.holder : undefined;
  if (hasQuiesceBypass(ctx, liveHolder)) {
    return {
      handle: createPseudoSlotHandle(ctx, pool, options.label, cwd),
      waitedMs: 0,
      quiesced: true,
    };
  }

  const timeoutMs = options.waitTimeoutMs ?? options.timeoutMs ?? options.waitMs ?? options.timeout;
  const startedPerf = performance.now();
  const queueDir = path.join(ctx.root, pool, 'queue');
  const { ticketPath } = enqueueTicket(queueDir, ctx, options.label, cwd);
  let raw: RawSlotClaim | null = null;
  try {
    for (;;) {
      if (isAbortRequested(ctx)) {
        throw new MachineCoordinatorError(`Aborted while waiting for ${pool} slot`);
      }
      const liveTickets = pruneDeadTickets(queueDir, ctx);
      const isHead = liveTickets[0]?.path === ticketPath;
      const currentQuiesce = classifyQuiesce(ctx);
      const quiesceLive = currentQuiesce.state === 'live' ? currentQuiesce.holder : undefined;
      const blockedByQuiesce = isQuiesceLive(currentQuiesce) && !hasQuiesceBypass(ctx, quiesceLive);
      if (isHead && !blockedByQuiesce) {
        const size = resolvePoolSize(pool, ctx.options);
        for (let index = 0; index < size; index += 1) {
          raw = tryClaimRawSlot(ctx, pool, index, {
            label: options.label,
            cwd,
            ttlMs: options.ttlMs ?? options.leaseMs ?? options.expiresInMs,
            expiresAt: options.expiresAt,
          });
          if (raw) {
            break;
          }
        }
      }
      if (raw) {
        break;
      }
      const waitedMs = Math.round(performance.now() - startedPerf);
      if (timeoutMs !== undefined && waitedMs >= timeoutMs) {
        throw new MachineSlotTimeoutError(
          `Timed out after ${waitedMs}ms waiting for ${pool} slot`,
          { pool, waitedMs, timeoutMs },
        );
      }
      await sleep(ctx.pollIntervalMs);
    }
  } catch (error) {
    rmSync(ticketPath, { force: true });
    throw error;
  }
  rmSync(ticketPath, { force: true });
  const waitedMs = Math.round(performance.now() - startedPerf);
  const handle = createSlotHandle(ctx, raw, waitedMs, { logUsage: true });
  return { handle, waitedMs, quiesced: false };
}

export function buildSlotChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  pool = 'heavy',
  poolSize?: number,
  opts: BuildSlotChildEnvOptions = {},
): NodeJS.ProcessEnv {
  const normalizedPool = normalizePool(pool);
  const result: NodeJS.ProcessEnv = { ...baseEnv };
  result[slotHeldEnvKey(normalizedPool)] = '1';
  if (normalizedPool === 'heavy') {
    result.OPENCLINXR_HEAVY_SLOT_HELD = '1';
    const width =
      opts.jobWidth ??
      computeJobWidth(
        opts.cores ?? cpus().length ?? 1,
        poolSize ?? resolvePoolSize(normalizedPool, { env: baseEnv }),
      );
    for (const key of ['TURBO_CONCURRENCY', 'CELLIX_VITEST_MAX_WORKERS', 'VITEST_MAX_WORKERS']) {
      if (result[key] === undefined) {
        result[key] = String(Math.max(1, Math.floor(width)));
      }
    }
  }
  if (opts.quiesceToken === null) {
    delete result[QUIESCE_ENV_KEY];
  } else if (opts.quiesceToken) {
    result[QUIESCE_ENV_KEY] = opts.quiesceToken;
  } else {
    const store = currentAsyncContext();
    if (store?.quiesceToken) {
      result[QUIESCE_ENV_KEY] = store.quiesceToken;
    }
  }
  return result;
}

function parseWithSlotArgs(args: unknown[]): {
  pool: string;
  label: string;
  fn: () => unknown;
  options: MachineSlotOptions;
} {
  let pool: string | undefined;
  let label: string | undefined;
  let fn: (() => unknown) | undefined;
  let options: MachineSlotOptions = {};
  for (const arg of args) {
    if (typeof arg === 'function') {
      fn = arg as () => unknown;
    } else if (typeof arg === 'string') {
      if (pool === undefined) {
        pool = arg;
      } else if (label === undefined) {
        label = arg;
      }
    } else if (isRecord(arg)) {
      options = arg as MachineSlotOptions;
    }
  }
  if (!fn) {
    throw new TypeError('withMachineSlot requires a callback');
  }
  if (options.pool) {
    pool = options.pool;
  }
  if (options.label) {
    label = options.label;
  }
  return {
    pool: pool ?? 'heavy',
    label: label ?? pool ?? 'heavy',
    fn,
    options,
  };
}

async function runWithMachineSlot<T>(parsed: {
  pool: string;
  label: string;
  fn: () => unknown;
  options: MachineSlotOptions;
}): Promise<T> {
  const ctx = resolveContext(parsed.options);
  const pool = normalizePool(parsed.pool);
  const { handle } = await acquireSlotExecution(ctx, {
    ...parsed.options,
    pool,
    label: parsed.label,
  });
  const parent = currentAsyncContext();
  const pools = new Set<string>(parent?.pools ?? []);
  pools.add(pool);
  const store: CoordinatorAsyncContext = {
    pools,
    quiesceToken: parent?.quiesceToken,
    quiesceRoot: parent?.quiesceRoot,
  };
  try {
    const result = (await coordinatorContext.run(store, async () => parsed.fn())) as T;
    handle.release(handle.reentrant ? undefined : 'ok');
    return result;
  } catch (error) {
    handle.release(handle.reentrant ? undefined : 'error');
    throw error;
  }
}

export function withMachineSlot<T>(
  pool: string,
  fn: () => Promise<T> | T,
  options?: MachineSlotOptions,
): Promise<T>;
export function withMachineSlot<T>(
  pool: string,
  label: string,
  fn: () => Promise<T> | T,
  options?: MachineSlotOptions,
): Promise<T>;
export function withMachineSlot<T>(
  options: MachineSlotOptions & { pool: string },
  fn: () => Promise<T> | T,
): Promise<T>;
export function withMachineSlot<T>(...args: unknown[]): Promise<T> {
  return runWithMachineSlot<T>(parseWithSlotArgs(args));
}

function parseAcquireSlotArgs(
  args: unknown[],
): MachineSlotOptions & { pool: string; label: string } {
  let pool: string | undefined;
  let label: string | undefined;
  let options: MachineSlotOptions = {};
  for (const arg of args) {
    if (typeof arg === 'string') {
      if (pool === undefined) {
        pool = arg;
      } else if (label === undefined) {
        label = arg;
      }
    } else if (isRecord(arg)) {
      options = arg as MachineSlotOptions;
    }
  }
  if (options.pool) {
    pool = options.pool;
  }
  if (options.label) {
    label = options.label;
  }
  return { ...options, pool: pool ?? 'heavy', label: label ?? pool ?? 'heavy' };
}

export async function acquireMachineSlot(
  poolOrOptions: string | MachineSlotOptions = 'heavy',
  labelOrOptions?: string | MachineSlotOptions,
  maybeOptions?: MachineSlotOptions,
): Promise<MachineSlotHandle> {
  const parsed = parseAcquireSlotArgs(
    [poolOrOptions, labelOrOptions, maybeOptions].filter((arg) => arg !== undefined),
  );
  const ctx = resolveContext(parsed);
  const { handle } = await acquireSlotExecution(ctx, parsed);
  return handle;
}

function discoverPools(ctx: ResolvedContext, extraPools: string[] = []): string[] {
  const pools = new Set<string>();
  for (const pool of Object.keys(DEFAULT_POOL_SIZES)) {
    pools.add(pool);
  }
  if (ctx.options.poolSizes) {
    for (const pool of Object.keys(ctx.options.poolSizes)) {
      pools.add(normalizePool(pool));
    }
  }
  for (const pool of extraPools) {
    pools.add(normalizePool(pool));
  }
  try {
    for (const entry of readdirSync(ctx.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === QUIESCE_DIR_NAME) {
        continue;
      }
      try {
        pools.add(normalizePool(entry.name));
      } catch {
        // Ignore non-pool directories at the lock root.
      }
    }
  } catch {
    // Missing root simply means only the configured pools exist.
  }
  return [...pools].sort((a, b) => a.localeCompare(b));
}

function rewriteQuiesceActive(ctx: ResolvedContext, holder: QuiesceHolder): boolean {
  const targetPath = quiesceActivePath(ctx.root);
  const current = classifyQuiesce(ctx);
  if (current.state !== 'live' || current.holder.token !== holder.token) {
    return false;
  }
  const draftPath = `${targetPath}.draft-${process.pid}-${randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(draftPath, `${JSON.stringify(holder)}\n`, { encoding: 'utf8', flag: 'wx' });
    renameSync(draftPath, targetPath);
    return true;
  } catch {
    rmSync(draftPath, { force: true });
    return false;
  }
}

async function acquireQuiesceInternal(options: MachineQuiesceOptions): Promise<QuiesceHandle> {
  const ctx = resolveContext(options);
  const label = options.label ?? 'quiesce';
  const cwd = options.cwd ?? ctx.options.cwd ?? process.cwd();
  const alsToken = alsQuiesceToken(ctx);
  const externalToken = externalQuiesceToken(ctx);
  const existingToken = alsToken ?? externalToken;
  if (existingToken) {
    const existing = readActiveQuiesce(ctx);
    const nowMs = ctx.now();
    const holder: QuiesceHolder = existing ?? {
      pid: process.pid,
      hostname: ctx.hostname,
      startedAt: new Date(nowMs).toISOString(),
      label,
      cwd,
      token: existingToken,
      state: 'active',
      pools: discoverPools(ctx, options.pools ?? []),
    };
    const handle: QuiesceHandle = {
      root: ctx.root,
      token: existingToken,
      label: holder.label,
      pools: holder.pools,
      holder,
      acquiredAt: holder.startedAt,
      acquiredAtMs: Date.parse(holder.startedAt) || nowMs,
      reentrant: true,
      released: false,
      release: () => {
        handle.released = true;
        return false;
      },
    };
    return handle;
  }

  mkdirSync(quiesceDir(ctx.root), { recursive: true });
  const queueDir = path.join(quiesceDir(ctx.root), 'queue');
  const { ticketPath } = enqueueTicket(queueDir, ctx, label, cwd);
  const token = randomUUID();
  const waitStarted = performance.now();
  const waitTimeoutMs =
    options.waitTimeoutMs ?? options.timeoutMs ?? options.waitMs ?? options.timeout;
  let holder: QuiesceHolder | null = null;
  let published = false;
  const barrierClaims = new Map<string, RawSlotClaim[]>();
  let envRetained = false;
  let cleanupCallback: (() => void) | null = null;
  let released = false;
  // A relative TTL (ttlMs/leaseMs/expiresInMs, or the default lease) is a
  // renewed lease: expiry stays as crash/hang protection, but a live holder
  // keeps pushing expiresAt forward. An explicit absolute expiresAt is a
  // hard deadline and is never renewed.
  const explicitExpiresAt = options.expiresAt !== undefined;
  const leaseDurationMs = explicitExpiresAt
    ? undefined
    : (ttlMsFromOptions(options) ?? DEFAULT_QUIESCE_LEASE_MS);
  let renewalTimer: NodeJS.Timeout | null = null;
  let renewalStopped = false;
  let ownershipLostReported = false;

  const releaseInternal = (): boolean => {
    if (released) {
      return false;
    }
    released = true;
    renewalStopped = true;
    if (renewalTimer) {
      clearInterval(renewalTimer);
      renewalTimer = null;
    }
    if (cleanupCallback) {
      unregisterProcessCleanup(cleanupCallback);
      cleanupCallback = null;
    }
    let removedAny = false;
    for (const claims of barrierClaims.values()) {
      for (const claim of claims) {
        if (releaseTokenVerifiedFile(claim.slotPath, claim.holder.token)) {
          removedAny = true;
        }
      }
    }
    barrierClaims.clear();
    if (envRetained) {
      releaseProcessEnv(QUIESCE_ENV_KEY, token);
      envRetained = false;
    }
    if (releaseTokenVerifiedFile(quiesceActivePath(ctx.root), token)) {
      removedAny = true;
    }
    return removedAny;
  };

  const handle: QuiesceHandle = {
    root: ctx.root,
    token,
    label,
    pools: [],
    holder: {
      pid: process.pid,
      hostname: ctx.hostname,
      startedAt: new Date(ctx.now()).toISOString(),
      label,
      cwd,
      token,
      state: 'draining',
      pools: [],
    },
    acquiredAt: new Date(ctx.now()).toISOString(),
    acquiredAtMs: ctx.now(),
    reentrant: false,
    released: false,
    release: () => {
      const removed = releaseInternal();
      handle.released = true;
      return removed;
    },
  };
  cleanupCallback = () => {
    handle.release();
  };

  const stopLeaseRenewal = (): void => {
    renewalStopped = true;
    if (renewalTimer) {
      clearInterval(renewalTimer);
      renewalTimer = null;
    }
  };

  const reportOwnershipLost = (): void => {
    stopLeaseRenewal();
    if (ownershipLostReported) {
      return;
    }
    ownershipLostReported = true;
    try {
      process.stderr.write(
        `[machine-coordinator] quiesce ownership lost for ${JSON.stringify(label)}; lease renewal stopped\n`,
      );
    } catch {
      // Reporting ownership loss must never break the holder.
    }
  };

  const renewLease = (): void => {
    if (released || renewalStopped || !holder) {
      return;
    }
    if (
      leaseDurationMs === undefined ||
      !Number.isFinite(leaseDurationMs) ||
      leaseDurationMs <= 0
    ) {
      return;
    }
    const targetPath = quiesceActivePath(ctx.root);
    const current = readJsonFile(targetPath);
    if (!isRecord(current) || current.token !== token) {
      reportOwnershipLost();
      return;
    }
    if (released || renewalStopped) {
      return;
    }
    const renewedHolder: QuiesceHolder = {
      ...holder,
      expiresAt: new Date(ctx.now() + leaseDurationMs).toISOString(),
    };
    if (!rewriteQuiesceActive(ctx, renewedHolder)) {
      const after = readJsonFile(targetPath);
      if (!isRecord(after) || after.token !== token) {
        reportOwnershipLost();
      }
      return;
    }
    holder = renewedHolder;
    handle.holder = renewedHolder;
  };

  const startLeaseRenewal = (): void => {
    if (explicitExpiresAt || renewalTimer || renewalStopped || released) {
      return;
    }
    if (
      leaseDurationMs === undefined ||
      !Number.isFinite(leaseDurationMs) ||
      leaseDurationMs <= 0
    ) {
      return;
    }
    const intervalMs = Math.max(1, Math.floor(leaseDurationMs / 3));
    renewalTimer = setInterval(renewLease, intervalMs);
    renewalTimer.unref?.();
  };

  try {
    for (;;) {
      if (isAbortRequested(ctx)) {
        throw new MachineCoordinatorError('Aborted while waiting for quiesce');
      }
      const liveTickets = pruneDeadTickets(queueDir, ctx);
      const isHead = liveTickets[0]?.path === ticketPath;
      let classification = classifyQuiesce(ctx);
      if (classification.state === 'stale' || classification.state === 'corrupt-dead') {
        reclaimStaleFile(quiesceActivePath(ctx.root), classification);
        classification = classifyQuiesce(ctx);
      }
      if (isHead && !isQuiesceLive(classification)) {
        const nowMs = ctx.now();
        const leaseMs = options.leaseMs ?? options.ttlMs ?? options.expiresInMs;
        const expires = expiryFromOptions(
          options.expiresAt !== undefined || leaseMs !== undefined
            ? options
            : { ...options, ttlMs: 0 },
          nowMs,
        );
        const effectiveExpiry =
          options.expiresAt !== undefined || leaseMs !== undefined
            ? expires
            : new Date(nowMs + DEFAULT_QUIESCE_LEASE_MS).toISOString();
        const candidate: QuiesceHolder = {
          pid: process.pid,
          hostname: ctx.hostname,
          startedAt: new Date(nowMs).toISOString(),
          ...(effectiveExpiry ? { expiresAt: effectiveExpiry } : {}),
          label,
          cwd,
          token,
          state: 'draining',
          pools: discoverPools(ctx, options.pools ?? []),
        };
        candidate.pools = [
          ...new Set(
            [...candidate.pools, ...(options.pools ?? [])].map((pool) => normalizePool(pool)),
          ),
        ].sort((a, b) => a.localeCompare(b));
        if (atomicPublishJson(quiesceActivePath(ctx.root), candidate)) {
          holder = candidate;
          published = true;
          handle.holder = candidate;
          handle.pools = candidate.pools;
          handle.acquiredAt = candidate.startedAt;
          handle.acquiredAtMs = nowMs;
          rmSync(ticketPath, { force: true });
          retainProcessEnv(QUIESCE_ENV_KEY, token);
          envRetained = true;
          registerProcessCleanup(cleanupCallback);
          startLeaseRenewal();
          break;
        }
      }
      const waitedMs = Math.round(performance.now() - waitStarted);
      if (waitTimeoutMs !== undefined && waitedMs >= waitTimeoutMs) {
        throw new MachineSlotTimeoutError(`Timed out after ${waitedMs}ms waiting for quiesce`, {
          pool: 'quiesce',
          waitedMs,
          timeoutMs: waitTimeoutMs,
        });
      }
      await sleep(ctx.pollIntervalMs);
    }
  } catch (error) {
    rmSync(ticketPath, { force: true });
    if (published) {
      releaseInternal();
      handle.released = true;
    }
    throw error;
  }

  if (!holder) {
    rmSync(ticketPath, { force: true });
    throw new MachineCoordinatorError('Quiesce acquisition failed without a holder');
  }

  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const drainStarted = performance.now();
  try {
    for (;;) {
      if (isAbortRequested(ctx)) {
        throw new MachineCoordinatorError('Aborted while draining for quiesce');
      }
      const current = classifyQuiesce(ctx);
      if (current.state === 'live' && current.holder.token !== token) {
        throw new MachineCoordinatorError('Quiesce ownership was lost while draining');
      }
      const pools = discoverPools(ctx, options.pools ?? []);
      const poolSetChanged =
        pools.length !== holder.pools.length || pools.some((pool) => !holder?.pools.includes(pool));
      if (poolSetChanged) {
        holder = { ...holder, pools };
        handle.holder = holder;
        handle.pools = pools;
        rewriteQuiesceActive(ctx, holder);
      }
      let allClaimed = true;
      let foundForeignHolder = false;
      for (const pool of pools) {
        const size = resolvePoolSize(pool, ctx.options);
        const heldByPool = new Map<number, RawSlotClaim>();
        for (const claim of barrierClaims.get(pool) ?? []) {
          heldByPool.set(claim.index, claim);
        }
        for (const entry of listSlotFiles(ctx, pool)) {
          const claimForIndex = heldByPool.get(entry.index);
          if (entry.classification.state === 'live') {
            if (claimForIndex && entry.classification.holder.token === claimForIndex.holder.token) {
              continue;
            }
            if (entry.classification.holder.token === token) {
              continue;
            }
            foundForeignHolder = true;
          } else if (entry.classification.state === 'corrupt-live') {
            foundForeignHolder = true;
          }
        }
        for (let index = 0; index < size; index += 1) {
          if (heldByPool.has(index)) {
            continue;
          }
          const claim = tryClaimRawSlot(ctx, pool, index, {
            label: `quiesce:${label}`,
            cwd,
          });
          if (claim) {
            heldByPool.set(index, claim);
          } else {
            allClaimed = false;
          }
        }
        barrierClaims.set(pool, [...heldByPool.values()]);
        if (heldByPool.size < size) {
          allClaimed = false;
        }
      }
      if (allClaimed && !foundForeignHolder) {
        break;
      }
      const waitedMs = Math.round(performance.now() - drainStarted);
      if (waitedMs >= drainTimeoutMs) {
        throw new MachineSlotTimeoutError(
          `Timed out after ${waitedMs}ms draining pools for quiesce`,
          { pool: 'quiesce', waitedMs, timeoutMs: drainTimeoutMs },
        );
      }
      await sleep(ctx.pollIntervalMs);
    }
    holder = { ...holder, state: 'active', pools: holder.pools };
    handle.holder = holder;
    if (!rewriteQuiesceActive(ctx, holder)) {
      throw new MachineCoordinatorError('Could not transition quiesce to active state');
    }
  } catch (error) {
    releaseInternal();
    handle.released = true;
    throw error;
  }

  return handle;
}

function listSlotFiles(
  ctx: ResolvedContext,
  pool: string,
): Array<{ index: number; slotPath: string; classification: HolderClassification }> {
  const poolDir = path.join(ctx.root, pool);
  let names: string[];
  try {
    names = readdirSync(poolDir);
  } catch {
    return [];
  }
  const files: Array<{ index: number; slotPath: string; classification: HolderClassification }> =
    [];
  for (const name of names) {
    const match = /^slot-(\d+)\.json$/.exec(name);
    if (!match?.[1]) {
      continue;
    }
    const slotPath = path.join(poolDir, name);
    files.push({
      index: Number.parseInt(match[1], 10),
      slotPath,
      classification: classifyHolderFile(slotPath, ctx),
    });
  }
  return files.sort((a, b) => a.index - b.index);
}

export async function acquireQuiesce(
  labelOrOptions: string | MachineQuiesceOptions = {},
  maybeOptions?: MachineQuiesceOptions,
): Promise<QuiesceHandle> {
  const options: MachineQuiesceOptions =
    typeof labelOrOptions === 'string'
      ? { ...(maybeOptions ?? {}), label: labelOrOptions }
      : labelOrOptions;
  return acquireQuiesceInternal(options);
}

function parseQuiesceArgs(args: unknown[]): {
  label: string;
  fn: () => unknown;
  options: MachineQuiesceOptions;
} {
  let label: string | undefined;
  let fn: (() => unknown) | undefined;
  let options: MachineQuiesceOptions = {};
  for (const arg of args) {
    if (typeof arg === 'function') {
      fn = arg as () => unknown;
    } else if (typeof arg === 'string') {
      label = arg;
    } else if (isRecord(arg)) {
      options = arg as MachineQuiesceOptions;
    }
  }
  if (!fn) {
    throw new TypeError('withQuiesce requires a callback');
  }
  if (options.label) {
    label = options.label;
  }
  return { label: label ?? 'quiesce', fn, options: { ...options, label: label ?? 'quiesce' } };
}

async function runWithQuiesce<T>(parsed: {
  label: string;
  fn: () => unknown;
  options: MachineQuiesceOptions;
}): Promise<T> {
  const handle = await acquireQuiesceInternal(parsed.options);
  const ctx = resolveContext(parsed.options);
  const parent = currentAsyncContext();
  const store: CoordinatorAsyncContext = {
    pools: new Set<string>(parent?.pools ?? []),
    quiesceToken: handle.token,
    quiesceRoot: ctx.root,
  };
  try {
    const result = (await coordinatorContext.run(store, async () => parsed.fn())) as T;
    handle.release();
    return result;
  } catch (error) {
    handle.release();
    throw error;
  }
}

export function withQuiesce<T>(
  fn: () => Promise<T> | T,
  options?: MachineQuiesceOptions,
): Promise<T>;
export function withQuiesce<T>(
  options: MachineQuiesceOptions,
  fn: () => Promise<T> | T,
): Promise<T>;
export function withQuiesce<T>(
  label: string,
  fn: () => Promise<T> | T,
  options?: MachineQuiesceOptions,
): Promise<T>;
export function withQuiesce<T>(...args: unknown[]): Promise<T> {
  return runWithQuiesce<T>(parseQuiesceArgs(args));
}

function buildPoolStatus(ctx: ResolvedContext, pool: string): MachinePoolStatus {
  const size = resolvePoolSize(pool, ctx.options);
  let active = 0;
  const holders: MachinePoolStatus['holders'] = [];
  for (const file of listSlotFiles(ctx, pool)) {
    if (file.classification.state === 'live' || file.classification.state === 'corrupt-live') {
      active += 1;
    }
    if (file.classification.state === 'live') {
      const holder = file.classification.holder;
      holders.push({
        pid: holder.pid,
        hostname: holder.hostname,
        startedAt: holder.startedAt,
        cwd: holder.cwd,
        label: holder.label,
        expiresAt: holder.expiresAt,
        token: undefined,
      });
    }
  }
  const queueDir = path.join(ctx.root, pool, 'queue');
  const waiting = listQueueTickets(queueDir, ctx).filter(
    (entry) => entry.state === 'live' || entry.state === 'corrupt-live',
  ).length;
  return { pool, size, active, waiting, holders };
}

function diskFreeGbForRoot(root: string): number | undefined {
  for (const candidate of [root, path.dirname(root)]) {
    try {
      const stats = statfsSync(candidate);
      const bytes = stats.bavail * stats.bsize;
      if (Number.isFinite(bytes) && bytes >= 0) {
        return Math.round((bytes / 1_000_000_000) * 100) / 100;
      }
    } catch {
      // Try the parent directory next.
    }
  }
  return undefined;
}

export function readMachineCoordinatorStatus(
  options: MachineCoordinatorOptions | string = {},
): MachineCoordinatorStatus {
  const ctx = resolveContext(options);
  const pools = discoverPools(ctx).map((pool) => buildPoolStatus(ctx, pool));
  const classification = classifyQuiesce(ctx);
  const quiesce: MachineQuiesceStatus | null =
    classification.state === 'live'
      ? {
          active: true,
          state: classification.holder.state,
          pid: classification.holder.pid,
          hostname: classification.holder.hostname,
          startedAt: classification.holder.startedAt,
          expiresAt: classification.holder.expiresAt,
          label: classification.holder.label,
          cwd: classification.holder.cwd,
          pools: classification.holder.pools,
        }
      : null;
  const quiesceWaiting = listQueueTickets(path.join(quiesceDir(ctx.root), 'queue'), ctx).filter(
    (entry) => entry.state === 'live' || entry.state === 'corrupt-live',
  ).length;
  const activeSlots = pools.reduce((sum, pool) => sum + pool.active, 0);
  const waitingJobs = pools.reduce((sum, pool) => sum + pool.waiting, 0) + quiesceWaiting;
  const capacity: MachineCapacitySnapshot = {
    updatedAt: new Date(ctx.now()).toISOString(),
    hostname: ctx.hostname,
    cpuCount: cpus().length,
    loadAvg1m: loadavg()[0] ?? 0,
    freeMemMb: Math.round(freemem() / 1_048_576),
    totalMemMb: Math.round(totalmem() / 1_048_576),
    quiesced: quiesce !== null,
    activeSlots,
    waitingJobs,
    pools: pools.map((pool) => ({
      pool: pool.pool,
      size: pool.size,
      active: pool.active,
      waiting: pool.waiting,
    })),
  };
  const diskFreeGb = diskFreeGbForRoot(ctx.root);
  if (diskFreeGb !== undefined) {
    capacity.diskFreeGb = diskFreeGb;
  }
  const opts = typeof options === 'string' ? {} : options;
  return {
    root: ctx.root,
    interopOpenClinXR: opts.interopOpenClinXR !== false,
    quiesce,
    pools,
    capacity,
  };
}

export function readMachineCapacitySnapshot(
  options: MachineCoordinatorOptions | string = {},
): MachineCapacitySnapshot {
  return readMachineCoordinatorStatus(options).capacity;
}

interface SpawnResultInternal {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
}

function spawnAndWait(
  command: string,
  args: string[],
  options: SpawnOptions & { captureOutput: boolean; commandTimeoutMs?: number },
): Promise<SpawnResultInternal> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const child: ChildProcess = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio ?? 'inherit',
      shell: options.shell,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    if (options.captureOutput) {
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    }
    if (options.commandTimeoutMs !== undefined && options.commandTimeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Child already exited.
        }
      }, options.commandTimeoutMs);
      timeoutTimer.unref?.();
    }
    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      const result: SpawnResultInternal = { exitCode: code, signal };
      if (options.captureOutput) {
        result.stdout = Buffer.concat(stdoutChunks).toString('utf8');
        result.stderr = Buffer.concat(stderrChunks).toString('utf8');
      }
      resolve(result);
    });
  });
}

export async function runCommandWithMachineSlot(
  options: RunCommandWithMachineSlotOptions,
): Promise<RunCommandWithMachineSlotResult> {
  const pool = normalizePool(options.pool ?? 'heavy');
  const label = options.label ?? pool;
  let command: string | undefined;
  let args: string[] = [...(options.args ?? [])];
  if (options.argv && options.argv.length > 0) {
    command = options.argv[0];
    args = [...options.argv.slice(1), ...args];
  } else if (Array.isArray(options.cmd) && options.cmd.length > 0) {
    command = options.cmd[0];
    args = [...options.cmd.slice(1), ...args];
  } else if (typeof options.cmd === 'string') {
    command = options.cmd;
  } else if (Array.isArray(options.command) && options.command.length > 0) {
    command = options.command[0];
    args = [...options.command.slice(1), ...args];
  } else if (typeof options.command === 'string') {
    command = options.command;
  }
  if (!command) {
    throw new TypeError('runCommandWithMachineSlot requires command, cmd, or argv');
  }
  const ctx = resolveContext(options);
  const quiesceTokenBefore = quiesceBypassToken(ctx);
  const { handle, waitedMs, quiesced } = await acquireSlotExecution(ctx, {
    ...options,
    pool,
    label,
  });
  const childEnv = buildSlotChildEnv(
    options.env ?? process.env,
    pool,
    resolvePoolSize(pool, options),
    {
      cores: options.cores,
      quiesceToken: quiesceTokenBefore ?? alsQuiesceToken(ctx) ?? undefined,
    },
  );
  const captureOutput = options.stdio === 'pipe';
  const useShell = args.length === 0 && /\s/.test(command);
  const heldStarted = performance.now();
  try {
    const spawned = await spawnAndWait(command, args, {
      cwd: options.cwd ?? options.cwd,
      env: childEnv,
      stdio: options.inheritStdio ? 'inherit' : (options.stdio ?? 'inherit'),
      shell: useShell,
      captureOutput,
      commandTimeoutMs: options.commandTimeoutMs ?? options.runTimeoutMs,
    });
    const heldMs = Math.round(performance.now() - heldStarted);
    const exitForLog = spawned.exitCode ?? spawned.signal ?? 'signal';
    handle.release(handle.reentrant ? undefined : exitForLog);
    const result: RunCommandWithMachineSlotResult = {
      exitCode: spawned.exitCode,
      signal: spawned.signal,
      waitedMs,
      heldMs,
      slot: handle.reentrant ? null : handle,
      pool,
      quiesced,
    };
    if (spawned.stdout !== undefined) {
      result.stdout = spawned.stdout;
    }
    if (spawned.stderr !== undefined) {
      result.stderr = spawned.stderr;
    }
    return result;
  } catch (error) {
    handle.release(handle.reentrant ? undefined : 'error');
    throw error;
  }
}
