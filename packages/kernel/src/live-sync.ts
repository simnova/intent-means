import { randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export type SyncBroadcastKind = 'contract' | 'interface' | 'schema' | 'hotspot' | 'note';

export interface LaneClaim {
  lane: string;
  paths: string[];
  branch?: string;
  host?: string;
  claimed_at: string;
  expires_at: string;
  updated_at: string;
}

export interface SyncBroadcast {
  id: string;
  seq: number;
  lane: string;
  kind: SyncBroadcastKind;
  summary: string;
  paths: string[];
  symbols: string[];
  created_at: string;
  /**
   * Only present (true) on the value returned by publishBroadcast when the
   * call is a consecutive duplicate retry of that lane's latest broadcast
   * and the existing broadcast is returned without appending a new sequence.
   * Never persisted in the ledger, so broadcasts read back from the ledger
   * (poll/status and all fresh publishes) do not carry this field.
   */
  deduplicated?: boolean;
}

export interface PathOverlap {
  other_lane: string;
  my_path: string;
  other_path: string;
}

export interface SyncStatusOverlap extends PathOverlap {
  lane: string;
}

export interface SyncStatus {
  active_claims: LaneClaim[];
  stale_count: number;
  overlaps: SyncStatusOverlap[];
  broadcasts: SyncBroadcast[];
}

export type SyncNow = Date | string | number;

export interface ClaimLaneOptions {
  lane: string;
  paths: string[];
  branch?: string;
  host?: string;
  ttlMs?: number;
  now?: SyncNow;
}

export interface ClaimLaneResult {
  claim: LaneClaim;
  overlaps: PathOverlap[];
}

export interface PublishBroadcastOptions {
  lane: string;
  kind: SyncBroadcastKind;
  summary: string;
  paths?: string[];
  symbols?: string[];
  now?: SyncNow;
}

export interface PollSyncOptions {
  lane: string;
  sinceSeq?: number;
  advanceCursor?: boolean;
  includeSelf?: boolean;
  now?: SyncNow;
}

export interface PollSyncResult {
  lane: string;
  cursor: number;
  events: SyncBroadcast[];
  overlaps: PathOverlap[];
  active_lanes: LaneClaim[];
}

export interface GetSyncStatusOptions {
  now?: SyncNow;
}

export interface ReleaseLaneOptions {
  lane: string;
}

export const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000;
const MAX_CLAIM_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const BROADCAST_KINDS: ReadonlySet<string> = new Set([
  'contract',
  'interface',
  'schema',
  'hotspot',
  'note',
]);

const LANE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}
const PUBLISH_LOCK_TIMEOUT_MS = 30000;
const PUBLISH_LOCK_STALE_MS = 10000;
const PUBLISH_LOCK_POLL_MS = 10;

interface SyncDirs {
  root: string;
  claimsDir: string;
  cursorsDir: string;
  eventsPath: string;
  lockDir: string;
}

interface LockOwner {
  token: string;
  pid: number;
  created_at: string;
}

interface CursorRecord {
  last_seq: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNow(value: SyncNow | undefined): Date {
  if (value === undefined) {
    return new Date();
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Invalid now: not a valid date');
    }
    return new Date(value.getTime());
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Invalid now: not a valid date');
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error('Invalid now: not a valid date');
    }
    return parsed;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const time = Date.parse(trimmed);
    if (trimmed === '' || Number.isNaN(time)) {
      throw new Error('Invalid now: not a valid date');
    }
    return new Date(time);
  }
  throw new Error('Invalid now: expected a Date, ISO string, or epoch milliseconds');
}

function parseStoredDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    return null;
  }
  return new Date(time).toISOString();
}

function validateSyncDir(syncDir: unknown): string {
  if (typeof syncDir !== 'string' || syncDir.trim() === '' || hasControlCharacters(syncDir)) {
    throw new Error('Invalid syncDir: expected a non-empty directory path');
  }
  return path.resolve(syncDir.trim());
}

function validateLane(lane: unknown): string {
  if (
    typeof lane !== 'string' ||
    lane === '' ||
    lane.trim() !== lane ||
    lane.length > 250 ||
    hasControlCharacters(lane) ||
    lane.includes('/') ||
    lane.includes('\\') ||
    lane.includes('..') ||
    lane.endsWith('.') ||
    !LANE_PATTERN.test(lane)
  ) {
    throw new Error(`Invalid lane: unsafe lane ID ${JSON.stringify(String(lane))}`);
  }
  return lane;
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '' || hasControlCharacters(value)) {
    throw new Error(`Invalid ${field}: expected a non-empty string`);
  }
  return value.trim();
}

function normalizeRepoPath(input: unknown, field: string): string {
  if (typeof input !== 'string' || hasControlCharacters(input)) {
    throw new Error(`Invalid ${field}: expected a repo-relative path string`);
  }
  const trimmed = input.trim();
  if (trimmed === '') {
    throw new Error(`Invalid ${field}: expected a non-empty repo-relative path`);
  }
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new Error(`Invalid ${field} "${trimmed}": paths must be repo-relative`);
  }
  const unified = trimmed.replace(/\\/g, '/');
  if (unified.startsWith('/')) {
    throw new Error(`Invalid ${field} "${trimmed}": paths must be repo-relative`);
  }
  const segments = unified.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) {
    throw new Error(`Invalid ${field} "${trimmed}": expected a non-empty repo-relative path`);
  }
  if (segments.some((segment) => segment === '..')) {
    throw new Error(`Invalid ${field} "${trimmed}": traversal paths are not allowed`);
  }
  return segments.join('/');
}

function normalizePaths(input: unknown, field: string, allowEmpty: boolean): string[] {
  if (!Array.isArray(input)) {
    throw new Error(`Invalid ${field}: expected an array of repo-relative paths`);
  }
  if (!allowEmpty && input.length === 0) {
    throw new Error(`Invalid ${field}: expected at least one path`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of input) {
    const normalized = normalizeRepoPath(entry, field);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function normalizeSymbols(input: unknown): string[] {
  if (input === undefined) {
    return [];
  }
  if (!Array.isArray(input)) {
    throw new Error('Invalid symbols: expected an array of strings');
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of input) {
    if (typeof entry !== 'string' || entry.trim() === '' || hasControlCharacters(entry)) {
      throw new Error('Invalid symbols: expected non-empty strings');
    }
    const symbol = entry.trim();
    if (!seen.has(symbol)) {
      seen.add(symbol);
      result.push(symbol);
    }
  }
  return result;
}

function validateSummary(summary: unknown): string {
  if (typeof summary !== 'string' || summary.trim() === '' || hasControlCharacters(summary)) {
    throw new Error('Invalid summary: expected a non-empty single-line string');
  }
  return summary.trim();
}

function validateKind(kind: unknown): SyncBroadcastKind {
  if (typeof kind !== 'string' || !BROADCAST_KINDS.has(kind)) {
    throw new Error(
      `Invalid kind ${JSON.stringify(String(kind))}: expected one of contract, interface, schema, hotspot, note`,
    );
  }
  return kind as SyncBroadcastKind;
}

function validateTtlMs(ttlMs: unknown): number {
  if (ttlMs === undefined) {
    return DEFAULT_CLAIM_TTL_MS;
  }
  if (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs <= 0) {
    throw new Error('Invalid ttlMs: expected a positive integer number of milliseconds');
  }
  return Math.min(ttlMs, MAX_CLAIM_TTL_MS);
}

function validateSinceSeq(sinceSeq: unknown): number | undefined {
  if (sinceSeq === undefined) {
    return undefined;
  }
  if (typeof sinceSeq !== 'number' || !Number.isInteger(sinceSeq) || sinceSeq < 0) {
    throw new Error('Invalid sinceSeq: expected a non-negative integer');
  }
  return sinceSeq;
}

function validateBooleanOption(value: unknown, field: string, defaultValue: boolean): boolean {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid ${field}: expected a boolean`);
  }
  return value;
}

function syncDirs(syncDir: string): SyncDirs {
  const root = validateSyncDir(syncDir);
  return {
    root,
    claimsDir: path.join(root, 'claims'),
    cursorsDir: path.join(root, 'cursors'),
    eventsPath: path.join(root, 'events.ndjson'),
    lockDir: path.join(root, '.publish.lock'),
  };
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function ensureLedgerDirs(dirs: SyncDirs): void {
  ensureDir(dirs.claimsDir);
  ensureDir(dirs.cursorsDir);
}

function errorCode(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function atomicWriteJson(targetPath: string, value: unknown): void {
  ensureDir(path.dirname(targetPath));
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best effort cleanup of the temporary file.
    }
    throw error;
  }
}

function parseLaneClaim(value: unknown): LaneClaim | null {
  if (!isRecord(value)) {
    return null;
  }
  let lane: string;
  let paths: string[];
  try {
    lane = validateLane(value.lane);
    paths = normalizePaths(value.paths, 'paths', false);
  } catch {
    return null;
  }
  const claimedAt = parseStoredDate(value.claimed_at);
  const expiresAt = parseStoredDate(value.expires_at);
  const updatedAt = parseStoredDate(value.updated_at);
  if (claimedAt === null || expiresAt === null || updatedAt === null) {
    return null;
  }
  let branch: string | undefined;
  let host: string | undefined;
  try {
    branch = optionalText(value.branch, 'branch');
    host = optionalText(value.host, 'host');
  } catch {
    return null;
  }
  const claim: LaneClaim = {
    lane,
    paths,
    claimed_at: claimedAt,
    expires_at: expiresAt,
    updated_at: updatedAt,
  };
  if (branch !== undefined) {
    claim.branch = branch;
  }
  if (host !== undefined) {
    claim.host = host;
  }
  return claim;
}

function readClaimFile(claimPath: string, expectedLane: string): LaneClaim | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(claimPath, 'utf8')) as unknown;
  } catch {
    return null;
  }
  const claim = parseLaneClaim(parsed);
  if (claim === null || claim.lane !== expectedLane) {
    return null;
  }
  return claim;
}

function claimPathFor(dirs: SyncDirs, lane: string): string {
  return path.join(dirs.claimsDir, `${lane}.json`);
}

function cursorPathFor(dirs: SyncDirs, lane: string): string {
  return path.join(dirs.cursorsDir, `${lane}.json`);
}

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function listClaims(dirs: SyncDirs): LaneClaim[] {
  let entries: string[];
  try {
    entries = readdirSync(dirs.claimsDir);
  } catch {
    return [];
  }
  const claims: LaneClaim[] = [];
  for (const entry of entries.slice().sort(compareStrings)) {
    if (!entry.endsWith('.json') || entry.includes('.tmp-')) {
      continue;
    }
    const lane = entry.slice(0, -'.json'.length);
    try {
      validateLane(lane);
    } catch {
      continue;
    }
    const claim = readClaimFile(path.join(dirs.claimsDir, entry), lane);
    if (claim !== null) {
      claims.push(claim);
    }
  }
  claims.sort((a, b) => compareStrings(a.lane, b.lane));
  return claims;
}

function parseBroadcast(value: unknown): SyncBroadcast | null {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value.id !== 'string' || value.id.trim() === '') {
    return null;
  }
  if (typeof value.seq !== 'number' || !Number.isInteger(value.seq) || value.seq <= 0) {
    return null;
  }
  let lane: string;
  let kind: SyncBroadcastKind;
  let summary: string;
  let paths: string[];
  let symbols: string[];
  try {
    lane = validateLane(value.lane);
    kind = validateKind(value.kind);
    summary = validateSummary(value.summary);
    paths = normalizePaths(value.paths ?? [], 'paths', true);
    symbols = normalizeSymbols(value.symbols ?? []);
  } catch {
    return null;
  }
  const createdAt = parseStoredDate(value.created_at);
  if (createdAt === null) {
    return null;
  }
  return {
    id: value.id.trim(),
    seq: value.seq,
    lane,
    kind,
    summary,
    paths,
    symbols,
    created_at: createdAt,
  };
}

function readEventsLedger(dirs: SyncDirs): string {
  try {
    return readFileSync(dirs.eventsPath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return '';
    }
    throw new Error(`Failed to read events ledger at ${dirs.eventsPath}: ${errorMessage(error)}`);
  }
}

function readEvents(dirs: SyncDirs): SyncBroadcast[] {
  const content = readEventsLedger(dirs);
  const events: SyncBroadcast[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      continue;
    }
    const broadcast = parseBroadcast(parsed);
    if (broadcast !== null) {
      events.push(broadcast);
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  return events;
}

function eventsFileNeedsNewlineSeparator(dirs: SyncDirs): boolean {
  const content = readEventsLedger(dirs);
  return content.length > 0 && !content.endsWith('\n');
}

function parseCursorValue(value: unknown): number | null {
  if (!isRecord(value)) {
    return null;
  }
  const lastSeq = value.last_seq;
  if (typeof lastSeq === 'number' && Number.isInteger(lastSeq) && lastSeq >= 0) {
    return lastSeq;
  }
  return null;
}

function readCursorRecord(cursorPath: string): CursorRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(cursorPath, 'utf8')) as unknown;
  } catch {
    return null;
  }
  const lastSeq = parseCursorValue(parsed);
  if (lastSeq === null) {
    return null;
  }
  return { last_seq: lastSeq };
}

function readCursor(dirs: SyncDirs, lane: string): number {
  const record = readCursorRecord(cursorPathFor(dirs, lane));
  return record === null ? 0 : record.last_seq;
}

function writeCursor(dirs: SyncDirs, lane: string, cursor: number): void {
  atomicWriteJson(cursorPathFor(dirs, lane), {
    last_seq: cursor,
  });
}

function isSameStringList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function overlapsBetween(myPaths: string[], other: LaneClaim): PathOverlap[] {
  const overlaps: PathOverlap[] = [];
  for (const myPath of myPaths) {
    for (const otherPath of other.paths) {
      if (pathsOverlap(myPath, otherPath)) {
        overlaps.push({ other_lane: other.lane, my_path: myPath, other_path: otherPath });
      }
    }
  }
  return overlaps;
}

function isExpired(claim: LaneClaim, now: Date): boolean {
  return Date.parse(claim.expires_at) <= now.getTime();
}

function sleepSync(ms: number): void {
  if (ms <= 0) {
    return;
  }
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return;
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Busy-wait fallback when Atomics.wait is unavailable.
    }
  }
}

function readLockOwner(lockDir: string): LockOwner | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path.join(lockDir, 'owner.json'), 'utf8')) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  if (
    typeof parsed.token !== 'string' ||
    parsed.token === '' ||
    typeof parsed.pid !== 'number' ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.created_at !== 'string' ||
    Number.isNaN(Date.parse(parsed.created_at))
  ) {
    return null;
  }
  return {
    token: parsed.token,
    pid: parsed.pid,
    created_at: new Date(Date.parse(parsed.created_at)).toISOString(),
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EPERM') {
      // The process exists but is owned by another user.
      return true;
    }
    if (code === 'ESRCH') {
      return false;
    }
    return false;
  }
}

function isStaleLock(lockDir: string): boolean {
  const now = Date.now();
  const owner = readLockOwner(lockDir);
  if (owner !== null) {
    if (now - Date.parse(owner.created_at) <= PUBLISH_LOCK_STALE_MS) {
      return false;
    }
    // A live owner is never reclaimable merely because its lock is old; only
    // a dead owner can have its lock recovered.
    return !isProcessAlive(owner.pid);
  }
  let baseMs: number;
  try {
    baseMs = statSync(lockDir).mtimeMs;
  } catch {
    return false;
  }
  try {
    baseMs = Math.max(baseMs, statSync(path.join(lockDir, 'owner.json')).mtimeMs);
  } catch {
    // No owner file to refine the base time.
  }
  return now - baseMs > PUBLISH_LOCK_STALE_MS;
}

function isRecognizedLockEntryName(name: string): boolean {
  return name === 'owner.json' || name.startsWith('owner.json.tmp-');
}

function tryRecoverStaleLock(lockDir: string): boolean {
  const staleOwner = readLockOwner(lockDir);
  if (!isStaleLock(lockDir)) {
    return false;
  }
  const freshOwner = readLockOwner(lockDir);
  if (staleOwner !== null) {
    if (
      freshOwner === null ||
      freshOwner.token !== staleOwner.token ||
      freshOwner.pid !== staleOwner.pid ||
      !isStaleLock(lockDir)
    ) {
      return false;
    }
  }
  const trashPath = `${lockDir}.recover-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    renameSync(lockDir, trashPath);
  } catch {
    return false;
  }
  let entries: string[];
  try {
    if (!statSync(trashPath).isDirectory()) {
      throw new Error('lock path is not a directory');
    }
    entries = readdirSync(trashPath);
  } catch {
    try {
      if (!existsSync(lockDir)) {
        renameSync(trashPath, lockDir);
      }
    } catch {
      // Leave the recovered path for manual inspection.
    }
    return false;
  }
  if (entries.some((entry) => !isRecognizedLockEntryName(entry))) {
    try {
      if (!existsSync(lockDir)) {
        renameSync(trashPath, lockDir);
      }
    } catch {
      // Leave the recovered path for manual inspection.
    }
    return false;
  }
  const trashOwner = readLockOwner(trashPath);
  const ownerMismatch =
    staleOwner !== null
      ? trashOwner === null ||
        trashOwner.token !== staleOwner.token ||
        trashOwner.pid !== staleOwner.pid
      : trashOwner !== null;
  if (ownerMismatch) {
    try {
      if (!existsSync(lockDir)) {
        renameSync(trashPath, lockDir);
      }
    } catch {
      // Leave the recovered path for manual inspection.
    }
    return false;
  }
  try {
    rmSync(trashPath, { recursive: true, force: true });
  } catch {
    return false;
  }
  return true;
}

function acquirePublishLock(dirs: SyncDirs): string {
  ensureDir(dirs.root);
  const deadline = Date.now() + PUBLISH_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(dirs.lockDir);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw new Error(
          `Failed to acquire publish lock at ${dirs.lockDir}: ${errorMessage(error)}`,
        );
      }
      if (tryRecoverStaleLock(dirs.lockDir)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out acquiring publish lock at ${dirs.lockDir} after ${PUBLISH_LOCK_TIMEOUT_MS}ms`,
        );
      }
      sleepSync(Math.min(PUBLISH_LOCK_POLL_MS, remaining));
      continue;
    }
    const token = randomUUID();
    try {
      const tmpOwnerPath = path.join(
        dirs.lockDir,
        `owner.json.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
      );
      writeFileSync(
        tmpOwnerPath,
        `${JSON.stringify(
          {
            token,
            pid: process.pid,
            created_at: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      renameSync(tmpOwnerPath, path.join(dirs.lockDir, 'owner.json'));
    } catch (error) {
      try {
        const owner = readLockOwner(dirs.lockDir);
        if (owner !== null && owner.token === token) {
          rmSync(dirs.lockDir, { recursive: true, force: true });
        }
      } catch {
        // Best effort cleanup after a failed lock acquisition.
      }
      throw new Error(
        `Failed to write publish lock owner at ${dirs.lockDir}: ${errorMessage(error)}`,
      );
    }
    return token;
  }
}

function releasePublishLock(lockDir: string, token: string): void {
  try {
    const owner = readLockOwner(lockDir);
    if (owner !== null && owner.token === token) {
      rmSync(lockDir, { recursive: true, force: true });
    }
  } catch {
    // Releasing the lock is best effort; stale recovery handles leftovers.
  }
}

function withPublishLock<T>(dirs: SyncDirs, work: () => T): T {
  const token = acquirePublishLock(dirs);
  try {
    return work();
  } finally {
    releasePublishLock(dirs.lockDir, token);
  }
}

export function claimLane(syncDir: string, opts: ClaimLaneOptions): ClaimLaneResult {
  if (!isRecord(opts)) {
    throw new Error('Invalid claim options: expected an options object');
  }
  const lane = validateLane(opts.lane);
  const paths = normalizePaths(opts.paths, 'paths', false);
  const ttlMs = validateTtlMs(opts.ttlMs);
  const now = parseNow(opts.now);
  const branch = optionalText(opts.branch, 'branch');
  const host = optionalText(opts.host, 'host');
  const dirs = syncDirs(syncDir);

  return withPublishLock(dirs, () => {
    ensureLedgerDirs(dirs);
    // Reject lanes that differ only by letter case from another stored
    // claim. Comparing lane ids (not file names) inside the publish lock
    // makes this behave the same on case-sensitive and case-insensitive
    // volumes, where the second claim would otherwise overwrite the first
    // claim's file and leave a file-name/lane mismatch that listClaims drops.
    const caseConflicts = listClaims(dirs).filter(
      (other) => other.lane !== lane && other.lane.toLowerCase() === lane.toLowerCase(),
    );
    for (const conflict of caseConflicts) {
      if (!isExpired(conflict, now)) {
        throw new Error(
          `Lane "${lane}" conflicts with existing lane "${conflict.lane}": lanes that differ only by letter case are not allowed`,
        );
      }
    }
    // Expired case variants must not block forever: remove their files so
    // exactly one valid claim remains. Removing before writing also avoids
    // a case-insensitive volume keeping the old file name's case.
    for (const conflict of caseConflicts) {
      rmSync(claimPathFor(dirs, conflict.lane), { force: true });
    }
    const existing = readClaimFile(claimPathFor(dirs, lane), lane);
    const claimedAt = existing === null ? now.toISOString() : existing.claimed_at;
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const claim: LaneClaim = {
      lane,
      paths,
      claimed_at: claimedAt,
      expires_at: expiresAt,
      updated_at: now.toISOString(),
    };
    const resolvedBranch = branch ?? existing?.branch;
    const resolvedHost = host ?? existing?.host;
    if (resolvedBranch !== undefined) {
      claim.branch = resolvedBranch;
    }
    if (resolvedHost !== undefined) {
      claim.host = resolvedHost;
    }

    const overlaps: PathOverlap[] = [];
    for (const other of listClaims(dirs)) {
      if (other.lane === lane) {
        continue;
      }
      if (isExpired(other, now)) {
        // Ignore expired claims without deleting them: pruning here could race a
        // concurrent renewal of that lane and remove its fresh claim.
        continue;
      }
      overlaps.push(...overlapsBetween(paths, other));
    }

    atomicWriteJson(claimPathFor(dirs, lane), claim);
    return { claim, overlaps };
  });
}

export function publishBroadcast(syncDir: string, opts: PublishBroadcastOptions): SyncBroadcast {
  if (!isRecord(opts)) {
    throw new Error('Invalid publish options: expected an options object');
  }
  const lane = validateLane(opts.lane);
  const kind = validateKind(opts.kind);
  const summary = validateSummary(opts.summary);
  const paths = normalizePaths(opts.paths ?? [], 'paths', true);
  const symbols = normalizeSymbols(opts.symbols);
  const now = parseNow(opts.now);
  const dirs = syncDirs(syncDir);

  return withPublishLock(dirs, () => {
    ensureDir(dirs.root);
    const events = readEvents(dirs);
    // Consecutive duplicate retry for this lane: if this lane's latest
    // broadcast already has exactly the same kind, summary, and normalized
    // paths/symbols (both sides are normalized above and when read back),
    // return that broadcast instead of appending a new sequence. Checking
    // inside the publish lock keeps concurrent retries from both appending.
    let latestFromLane: SyncBroadcast | undefined;
    for (const event of events) {
      if (event.lane === lane) {
        latestFromLane = event;
      }
    }
    if (
      latestFromLane !== undefined &&
      latestFromLane.kind === kind &&
      latestFromLane.summary === summary &&
      isSameStringList(latestFromLane.paths, paths) &&
      isSameStringList(latestFromLane.symbols, symbols)
    ) {
      return { ...latestFromLane, deduplicated: true };
    }
    let maxSeq = 0;
    const ids = new Set<string>();
    for (const event of events) {
      ids.add(event.id);
      if (event.seq > maxSeq) {
        maxSeq = event.seq;
      }
    }
    let id = randomUUID();
    while (ids.has(id)) {
      id = randomUUID();
    }
    const broadcast: SyncBroadcast = {
      id,
      seq: maxSeq + 1,
      lane,
      kind,
      summary,
      paths,
      symbols,
      created_at: now.toISOString(),
    };
    appendFileSync(
      dirs.eventsPath,
      `${eventsFileNeedsNewlineSeparator(dirs) ? '\n' : ''}${JSON.stringify(broadcast)}\n`,
      'utf8',
    );
    return broadcast;
  });
}

export function pollSync(syncDir: string, opts: PollSyncOptions): PollSyncResult {
  if (!isRecord(opts)) {
    throw new Error('Invalid poll options: expected an options object');
  }
  const lane = validateLane(opts.lane);
  const sinceSeq = validateSinceSeq(opts.sinceSeq);
  const advanceCursor = validateBooleanOption(opts.advanceCursor, 'advanceCursor', true);
  const includeSelf = validateBooleanOption(opts.includeSelf, 'includeSelf', false);
  const now = parseNow(opts.now);
  const dirs = syncDirs(syncDir);

  const storedCursor = readCursor(dirs, lane);
  const effectiveSince = sinceSeq ?? storedCursor;
  const allEvents = readEvents(dirs);
  let latestSeq = 0;
  for (const event of allEvents) {
    if (event.seq > latestSeq) {
      latestSeq = event.seq;
    }
  }
  const afterSince = allEvents.filter((event) => event.seq > effectiveSince);
  const events = includeSelf ? afterSince : afterSince.filter((event) => event.lane !== lane);

  let cursor = effectiveSince;
  if (advanceCursor) {
    const target = Math.min(Math.max(storedCursor, effectiveSince, latestSeq), latestSeq);
    cursor = withPublishLock(dirs, () => {
      ensureLedgerDirs(dirs);
      const current = readCursor(dirs, lane);
      const finalCursor = Math.min(Math.max(current, target), latestSeq);
      writeCursor(dirs, lane, finalCursor);
      return finalCursor;
    });
  }

  const activeClaims = listClaims(dirs).filter((claim) => !isExpired(claim, now));
  const myClaim = activeClaims.find((claim) => claim.lane === lane);
  const overlaps: PathOverlap[] = [];
  if (myClaim !== undefined) {
    for (const other of activeClaims) {
      if (other.lane === lane) {
        continue;
      }
      overlaps.push(...overlapsBetween(myClaim.paths, other));
    }
  }

  return {
    lane,
    cursor,
    events,
    overlaps,
    active_lanes: activeClaims,
  };
}

export function getSyncStatus(syncDir: string, opts?: GetSyncStatusOptions): SyncStatus {
  const now = parseNow(opts?.now);
  const dirs = syncDirs(syncDir);
  const activeClaims: LaneClaim[] = [];
  let staleCount = 0;
  for (const claim of listClaims(dirs)) {
    if (isExpired(claim, now)) {
      staleCount += 1;
    } else {
      activeClaims.push(claim);
    }
  }

  const overlaps: SyncStatusOverlap[] = [];
  for (let i = 0; i < activeClaims.length; i += 1) {
    const first = activeClaims[i];
    if (first === undefined) {
      continue;
    }
    for (let j = i + 1; j < activeClaims.length; j += 1) {
      const second = activeClaims[j];
      if (second === undefined) {
        continue;
      }
      for (const myPath of first.paths) {
        for (const otherPath of second.paths) {
          if (pathsOverlap(myPath, otherPath)) {
            overlaps.push({
              lane: first.lane,
              other_lane: second.lane,
              my_path: myPath,
              other_path: otherPath,
            });
          }
        }
      }
    }
  }

  return {
    active_claims: activeClaims,
    stale_count: staleCount,
    overlaps,
    broadcasts: readEvents(dirs).slice(-20),
  };
}

export function releaseLane(syncDir: string, optsOrLane: string | ReleaseLaneOptions): boolean {
  const laneInput = typeof optsOrLane === 'string' ? optsOrLane : optsOrLane?.lane;
  const lane = validateLane(laneInput);
  const dirs = syncDirs(syncDir);
  if (!existsSync(dirs.claimsDir) && !existsSync(dirs.cursorsDir)) {
    return false;
  }

  return withPublishLock(dirs, () => {
    let released = false;

    const claimPath = claimPathFor(dirs, lane);
    if (existsSync(claimPath) && readClaimFile(claimPath, lane) !== null) {
      rmSync(claimPath, { force: true });
      released = true;
    }

    const cursorPath = cursorPathFor(dirs, lane);
    if (existsSync(cursorPath) && readCursorRecord(cursorPath) !== null) {
      rmSync(cursorPath, { force: true });
      released = true;
    }

    return released;
  });
}
