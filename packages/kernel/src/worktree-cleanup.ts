import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import path from 'node:path';
import {
  type MachineCoordinatorOptions,
  type MachineCoordinatorStatus,
  readMachineCoordinatorStatus,
} from './machine-coordinator.js';
import { trimChars, trimEndChars, trimStartChars } from './trim-chars.js';

// Resolve `du` by absolute path so a caller-supplied PATH cannot shadow it
// when measuring directory sizes.
const DU_BIN =
  ['/opt/homebrew/bin/du', '/usr/local/bin/du', '/usr/bin/du'].find((candidate) =>
    existsSync(candidate),
  ) ?? '/usr/bin/du';

const REGENERABLE_DIRECTORY_NAMES: readonly string[] = [
  'node_modules',
  '.next',
  'dist',
  'build',
  '.turbo',
  'coverage',
  'target',
  '__pycache__',
  '.venv',
  '.cache',
  '.parcel-cache',
];

// Untracked files git does not ignore are exempt from backup only here. Names
// such as `build` or `dist` can hold source nobody has committed yet.
const DEPENDENCY_CACHE_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.venv',
  '__pycache__',
  '.next',
  '.turbo',
  '.cache',
  '.parcel-cache',
]);

const NON_REGENERABLE_EXTENSIONS: readonly string[] = [
  '.glb',
  '.gltf',
  '.blend',
  '.fbx',
  '.usd',
  '.usdz',
  '.onnx',
  '.pt',
  '.pth',
  '.safetensors',
  '.ckpt',
  '.gguf',
  '.mp4',
  '.mov',
  '.exr',
  '.hdr',
  '.sqlite',
  '.db',
];

type WorktreeCleanupClassification =
  | 'removable-clean'
  | 'removable-after-backup'
  | 'skip-active'
  | 'skip-recent'
  | 'skip-uncertain'
  | 'skip-main'
  | 'skip-protected'
  | 'skip-locked'
  | 'skip-outside'
  | 'skip-backup-failed';

interface WorktreeCleanupEntry {
  path: string;
  worktreePath: string;
  managedRoot: string;
  classification: WorktreeCleanupClassification;
  reasons: string[];
  isMainWorkingCopy: boolean;
  isGitWorktree: boolean;
  gitDir?: string;
  commonDir?: string;
  head?: string;
  branch?: string | null;
  dirty: boolean;
  uncommittedChanges: string[];
  stagedFiles: string[];
  ignoredPaths: string[];
  /** Untracked, non-ignored files and symlinks outside regenerable directories. */
  untrackedFiles: string[];
  /** Ignored files and symlinks outside regenerable directories. */
  ignoredFiles: string[];
  /** Tracked files whose edits git hides (assume-unchanged / skip-worktree). */
  hiddenTrackedFiles: string[];
  locked: boolean;
  lockReason?: string;
  unpushedCommits: number;
  mergedIntoRemote: boolean;
  headOnRemote: boolean;
  totalBytes: number;
  regenerableBytes: number;
  nonRegenerableBytes: number;
  allNonRegenerableBytes: number;
  preservedBytes: number;
  nonRegenerableAssets: string[];
  allNonRegenerableAssets: string[];
  valuableAssets: string[];
  lastModifiedAt: string;
  lastModifiedMs: number;
  ageHours: number;
  active: boolean;
  backupPath?: string;
  backupDir?: string;
  backupVerified?: boolean;
  removed: boolean;
  error?: string;
}

interface WorktreeBackupManifestFile {
  path: string;
  sha256: string;
  bytes: number;
  kind?: string;
  source?: string;
  /** Permission bits of the source file (octal); the backup copy itself is 0600. */
  mode?: string;
}

interface WorktreeBackupManifestSymlink {
  path: string;
  target: string;
}

interface WorktreeBackupManifest {
  version: 1;
  worktree: string;
  createdAt: string;
  head?: string;
  branch?: string | null;
  files: WorktreeBackupManifestFile[];
  entries: WorktreeBackupManifestFile[];
  /** Untracked or ignored symlinks, recorded by target and never followed. */
  symlinks: WorktreeBackupManifestSymlink[];
}

interface WorktreeBackupInfo {
  backupPath: string;
  backupDir: string;
  manifestPath: string;
  manifest: WorktreeBackupManifest;
  entry: WorktreeCleanupEntry;
  worktreePath: string;
}

interface LiveProcessInfo {
  pid: number;
  cwd?: string;
  exe?: string;
  commandLine?: string;
  args?: string;
  command?: string;
}

interface LiveProcessProbeResultObject {
  ok: boolean;
  error?: string;
  processes?: LiveProcessInfo[];
  excludePids?: number[];
}

type LiveProcessProbeResult = LiveProcessProbeResultObject | LiveProcessInfo[];

interface LiveProcessMatch {
  pid: number;
  candidate: string;
  candidatePath?: string;
  kind: 'cwd' | 'command' | 'exe';
  cwd?: string;
  exe?: string;
  commandLine?: string;
  reason: string;
}

interface DetectLiveProcessWorktreeUsageOptions {
  candidatePath?: string;
  candidatePaths?: string[];
  candidate?: string;
  candidates?: string[];
  paths?: string[];
  worktrees?: string[];
  checkLiveProcesses?: boolean;
  liveProcessProbe?: LiveProcessProbe;
  excludePids?: number[];
  platform?: string;
  procRoot?: string;
  lsofPath?: string;
  psPath?: string;
}

type LiveProcessProbe = (options?: DetectLiveProcessWorktreeUsageOptions) => LiveProcessProbeResult;

interface LiveProcessUsageResult {
  ok: boolean;
  error?: string;
  processes: LiveProcessInfo[];
  matches: LiveProcessMatch[];
  excludePids: number[];
}

interface PersistentProtectedPathsOptions {
  protectedPathsFile?: string;
  protectedFile?: string;
  protectedWorktreesFile?: string;
  file?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  homeDir?: string;
}

interface PersistentProtectedPathsResult {
  file: string;
  exists: boolean;
  paths: string[];
}

interface ScanManagedWorktreesOptions {
  managedRoots: string[];
  protectedPaths?: string[];
  protectedPathsFile?: string;
  protectedFile?: string;
  checkLiveProcesses?: boolean;
  liveProcessProbe?: LiveProcessProbe;
  liveProcessExcludePids?: number[];
  platform?: string;
  procRoot?: string;
  lsofPath?: string;
  psPath?: string;
  activeCwds?: string[];
  activePaths?: string[];
  minAgeHours?: number;
  preserveExtensions?: string[];
  extraPreserveExtensions?: string[];
  regenerableDirectoryNames?: string[];
  backupRoot?: string;
  backupDir?: string;
  lockRoot?: string;
  root?: string;
  interopOpenClinXR?: boolean;
  poolSizes?: Record<string, number>;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  homeDir?: string;
  machineCoordinatorOptions?: MachineCoordinatorOptions;
  coordinatorOptions?: MachineCoordinatorOptions;
  coordinatorStatus?: MachineCoordinatorStatus;
  machineStatus?: MachineCoordinatorStatus;
  now?: number | Date | string;
  nowMs?: number;
  gitPath?: string;
}

interface CleanupManagedWorktreesOptions extends ScanManagedWorktreesOptions {
  dryRun?: boolean;
  onBackupCreated?: (info: WorktreeBackupInfo) => void | Promise<void>;
  verifyBackup?: (info: WorktreeBackupInfo) => boolean | Promise<boolean>;
}

interface WorktreeCleanupReport {
  dryRun: boolean;
  scannedAt: string;
  managedRoots: string[];
  warnings: string[];
  results: WorktreeCleanupEntry[];
  entries: WorktreeCleanupEntry[];
  worktrees: WorktreeCleanupEntry[];
  items: WorktreeCleanupEntry[];
  summary: Record<string, number>;
  removedCount: number;
  backupCount: number;
}

interface ResolvedCleanupContext {
  options: ScanManagedWorktreesOptions & CleanupManagedWorktreesOptions;
  managedRoots: string[];
  protectedRealPaths: string[];
  liveProcesses: LiveProcessInfo[];
  liveProcessOk: boolean;
  liveProcessError?: string;
  liveProcessExcludePids: Set<number>;
  activeCwds: string[];
  minAgeHours: number;
  preserveExtensions: Set<string>;
  regenerableDirs: Set<string>;
  nowMs: number;
  gitPath: string;
}

interface CandidatePath {
  entryPath: string;
  realPath: string;
  managedRoot: string;
  managedRootReal: string;
  symlinkEscapes: boolean;
}

interface GitResult {
  exit: number;
  stdout: string;
  stderr: string;
}

interface GitBufferResult {
  exit: number;
  stdout: Buffer;
  stderr: string;
}

interface GitInspection {
  ok: boolean;
  isMain: boolean;
  isLinkedWorktree: boolean;
  toplevel?: string;
  gitDir?: string;
  commonDir?: string;
  head?: string;
  branch?: string | null;
  dirty: boolean;
  uncommittedChanges: string[];
  stagedFiles: string[];
  ignoredPaths: string[];
  untrackedFiles: string[];
  ignoredFiles: string[];
  hiddenTrackedFiles: string[];
  untrackedRegenerableDirs: string[];
  locked: boolean;
  lockReason?: string;
  trackedFiles: Set<string>;
  modifiedTrackedFiles: Set<string>;
  unpushedCommits: number;
  headOnRemote: boolean;
  mergedIntoRemote: boolean;
  error?: string;
}

interface ScanStats {
  totalBytes: number;
  regenerableBytes: number;
  allNonRegenerableBytes: number;
  preservedAssets: string[];
  allNonRegenerableAssets: string[];
  lastModifiedMs: number;
}

const DEFAULT_MIN_AGE_HOURS = 24;

function canonicalPath(input: string): string {
  const resolved = path.resolve(input);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) {
      return resolved;
    }
    return path.join(canonicalPath(parent), path.basename(resolved));
  }
}

function isPathInsideDirectory(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

function pathsOverlap(a: string, b: string): boolean {
  return isPathInsideDirectory(a, b) || isPathInsideDirectory(b, a);
}

function homeDirForOptions(
  options?: PersistentProtectedPathsOptions | ScanManagedWorktreesOptions | string,
): string {
  if (typeof options === 'object' && options !== null) {
    if (options.homedir) {
      return path.resolve(options.homedir);
    }
    if (options.homeDir) {
      return path.resolve(options.homeDir);
    }
    const envHome = options.env?.HOME?.trim();
    if (envHome) {
      return path.resolve(envHome);
    }
  }
  return osHomedir();
}

function expandHomePath(input: string, home: string): string {
  if (input === '~') {
    return home;
  }
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(home, input.slice(2));
  }
  return input;
}

function resolveProtectedWorktreesFile(options?: PersistentProtectedPathsOptions | string): string {
  const home = homeDirForOptions(options);
  if (typeof options === 'string') {
    const trimmed = options.trim();
    if (trimmed) {
      return path.resolve(expandHomePath(trimmed, home));
    }
  }
  const explicit =
    typeof options === 'object' && options !== null
      ? (options.protectedPathsFile ??
        options.protectedFile ??
        options.protectedWorktreesFile ??
        options.file)
      : undefined;
  if (explicit?.trim()) {
    return path.resolve(expandHomePath(explicit.trim(), home));
  }
  const env =
    (typeof options === 'object' && options !== null ? options.env : undefined) ?? process.env;
  const envFile = env.INTENTMEANS_PROTECTED_WORKTREES_FILE?.trim();
  if (envFile) {
    return path.resolve(expandHomePath(envFile, home));
  }
  return path.join(home, '.intentmeans', 'protected-worktrees.json');
}

function normalizeProtectedPath(
  input: string,
  options?: PersistentProtectedPathsOptions | string,
): string {
  const home = homeDirForOptions(options);
  return canonicalPath(path.resolve(expandHomePath(input.trim(), home)));
}

function corruptProtectedError(file: string, detail: string): Error {
  return new Error(`Invalid or corrupt persistent protected worktrees file at ${file}: ${detail}`);
}

export function readPersistentProtectedPaths(
  options?: PersistentProtectedPathsOptions | string,
): PersistentProtectedPathsResult {
  const file = resolveProtectedWorktreesFile(options);
  if (!existsSync(file)) {
    return { file, exists: false, paths: [] };
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    throw corruptProtectedError(
      file,
      `unable to read file (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw corruptProtectedError(
      file,
      `invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw corruptProtectedError(file, 'expected an object with version 1 and a paths array');
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    throw corruptProtectedError(file, 'expected version 1');
  }
  if (!Array.isArray(record.paths)) {
    throw corruptProtectedError(file, 'expected paths to be an array of strings');
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const entry of record.paths) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw corruptProtectedError(file, 'expected paths to be an array of strings');
    }
    const normalized = normalizeProtectedPath(entry, options);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      paths.push(normalized);
    }
  }
  return { file, exists: true, paths };
}

function writePersistentProtectedPaths(file: string, paths: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, paths }, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of the temporary file.
    }
    throw error;
  }
}

export function addPersistentProtectedPaths(
  paths: string[] | string,
  options?: PersistentProtectedPathsOptions | string,
): PersistentProtectedPathsResult {
  const entries = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : null;
  if (entries === null) {
    throw new Error('Protected paths must be an array of strings');
  }
  const current = readPersistentProtectedPaths(options);
  const merged = [...current.paths];
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`Invalid protected path: ${String(entry)}`);
    }
    const normalized = normalizeProtectedPath(entry, options);
    if (!merged.includes(normalized)) {
      merged.push(normalized);
    }
  }
  writePersistentProtectedPaths(current.file, merged);
  return { file: current.file, exists: true, paths: merged };
}

export function removePersistentProtectedPaths(
  paths: string[] | string,
  options?: PersistentProtectedPathsOptions | string,
): PersistentProtectedPathsResult {
  const entries = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : null;
  if (entries === null) {
    throw new Error('Protected paths must be an array of strings');
  }
  const current = readPersistentProtectedPaths(options);
  if (!current.exists) {
    return current;
  }
  const toRemove = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`Invalid protected path: ${String(entry)}`);
    }
    toRemove.add(normalizeProtectedPath(entry, options));
  }
  const remaining = current.paths.filter((entry) => !toRemove.has(entry));
  writePersistentProtectedPaths(current.file, remaining);
  return { file: current.file, exists: true, paths: remaining };
}

interface NormalizedLiveProbe {
  ok: boolean;
  error?: string;
  processes: LiveProcessInfo[];
  excludePids: number[];
}

function normalizeLiveProcessInfo(raw: unknown): LiveProcessInfo | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const pid =
    typeof record.pid === 'number'
      ? record.pid
      : typeof record.pid === 'string'
        ? Number.parseInt(record.pid, 10)
        : Number.NaN;
  if (!Number.isFinite(pid)) {
    return null;
  }
  const pickString = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value !== '') {
        return value;
      }
    }
    return undefined;
  };
  const info: LiveProcessInfo = { pid };
  const cwd = pickString('cwd');
  if (cwd) {
    info.cwd = cwd;
  }
  const exe = pickString('exe', 'executable', 'executablePath');
  if (exe) {
    info.exe = exe;
  }
  const commandLine = pickString('commandLine', 'args', 'command', 'cmdline');
  if (commandLine) {
    info.commandLine = commandLine;
    info.args = commandLine;
  }
  return info;
}

function normalizeLiveProbeResult(raw: unknown): NormalizedLiveProbe {
  if (Array.isArray(raw)) {
    const processes = raw
      .map((entry) => normalizeLiveProcessInfo(entry))
      .filter((entry): entry is LiveProcessInfo => entry !== null);
    return { ok: true, processes, excludePids: [] };
  }
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>;
    const rawProcesses = Array.isArray(record.processes) ? record.processes : [];
    const processes = rawProcesses
      .map((entry) => normalizeLiveProcessInfo(entry))
      .filter((entry): entry is LiveProcessInfo => entry !== null);
    const excludePids = Array.isArray(record.excludePids)
      ? record.excludePids.filter((value): value is number => typeof value === 'number')
      : [];
    if (record.ok === false) {
      return {
        ok: false,
        error:
          typeof record.error === 'string' && record.error.trim()
            ? record.error
            : 'live process probe failed',
        processes,
        excludePids,
      };
    }
    if (record.ok === true || Array.isArray(record.processes)) {
      return {
        ok: true,
        ...(typeof record.error === 'string' && record.error ? { error: record.error } : {}),
        processes,
        excludePids,
      };
    }
    if (typeof record.error === 'string' && record.error) {
      return { ok: false, error: record.error, processes, excludePids };
    }
  }
  return {
    ok: false,
    error: 'live process probe returned an unexpected result',
    processes: [],
    excludePids: [],
  };
}

function defaultLiveProcessProbe(
  options?: DetectLiveProcessWorktreeUsageOptions,
): LiveProcessProbeResultObject {
  const exclude = new Set<number>([process.pid]);
  const byPid = new Map<number, LiveProcessInfo>();
  const errors: string[] = [];
  const ensure = (pid: number): LiveProcessInfo => {
    const existing = byPid.get(pid);
    if (existing) {
      return existing;
    }
    const created: LiveProcessInfo = { pid };
    byPid.set(pid, created);
    return created;
  };
  const platform = options?.platform ?? process.platform;
  if (platform === 'linux') {
    const procRoot = options?.procRoot ?? '/proc';
    try {
      const entries = readdirSync(procRoot);
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) {
          continue;
        }
        const pid = Number.parseInt(entry, 10);
        if (exclude.has(pid)) {
          continue;
        }
        let cwd: string | undefined;
        try {
          cwd = readlinkSync(path.join(procRoot, entry, 'cwd'));
        } catch {
          cwd = undefined;
        }
        let exe: string | undefined;
        try {
          exe = readlinkSync(path.join(procRoot, entry, 'exe'));
        } catch {
          exe = undefined;
        }
        if (cwd || exe) {
          const info = ensure(pid);
          if (cwd) {
            info.cwd = cwd;
          }
          if (exe) {
            info.exe = exe;
          }
        }
      }
    } catch (error) {
      errors.push(
        `cwd probe (/proc) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    const lsofPath = options?.lsofPath ?? 'lsof';
    const result = spawnSync(lsofPath, ['-nP', '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15_000,
    });
    if (typeof result.pid === 'number') {
      exclude.add(result.pid);
    }
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    if (result.error) {
      errors.push(`cwd probe (lsof) failed: ${result.error.message}`);
    } else if ((result.status ?? -1) !== 0 && stdout.trim() === '') {
      errors.push(`cwd probe (lsof) failed with exit code ${result.status ?? 'unknown'}`);
    } else {
      let currentPid: number | null = null;
      let currentIsCwd = false;
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith('p') && /^\d+$/.test(line.slice(1))) {
          currentPid = Number.parseInt(line.slice(1), 10);
          currentIsCwd = false;
        } else if (line.startsWith('f')) {
          currentIsCwd = line.slice(1) === 'cwd';
        } else if (line.startsWith('n') && currentPid !== null && currentIsCwd) {
          const cwd = line.slice(1);
          if (cwd && !exclude.has(currentPid)) {
            ensure(currentPid).cwd = cwd;
          }
          currentIsCwd = false;
        }
      }
    }
  }

  const psPath = options?.psPath ?? 'ps';
  const psResult = spawnSync(psPath, ['-eww', '-o', 'pid=,args='], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 15_000,
  });
  if (typeof psResult.pid === 'number') {
    exclude.add(psResult.pid);
  }
  const psStdout = typeof psResult.stdout === 'string' ? psResult.stdout : '';
  if (psResult.error) {
    errors.push(`command probe (ps) failed: ${psResult.error.message}`);
  } else if ((psResult.status ?? -1) !== 0 && psStdout.trim() === '') {
    errors.push(`command probe (ps) failed with exit code ${psResult.status ?? 'unknown'}`);
  } else {
    for (const line of psStdout.split(/\r?\n/)) {
      const match = line.trimStart().match(/^(\d+)\s(.*)$/);
      if (!match) {
        continue;
      }
      const pid = Number.parseInt(match[1] ?? '', 10);
      if (!Number.isFinite(pid) || exclude.has(pid)) {
        continue;
      }
      const commandLine = (match[2] ?? '').trim();
      if (commandLine) {
        const info = ensure(pid);
        info.commandLine = commandLine;
        info.args = commandLine;
      }
    }
  }

  const processes = [...byPid.values()].filter((entry) => !exclude.has(entry.pid));
  return {
    ok: errors.length === 0,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    processes,
    excludePids: [...exclude],
  };
}

function candidateVariants(candidateReal: string, candidatePath?: string): string[] {
  const variants = new Set<string>();
  const add = (value?: string): void => {
    if (value) {
      variants.add(path.resolve(value));
    }
  };
  add(candidateReal);
  add(candidatePath);
  if (candidatePath) {
    add(canonicalPath(candidatePath));
  }
  if (process.platform === 'darwin') {
    for (const variant of [...variants]) {
      if (variant.startsWith('/private/')) {
        variants.add(variant.slice('/private'.length));
      } else if (variant.startsWith('/')) {
        variants.add(`/private${variant}`);
      }
    }
  }
  return [...variants];
}

function textReferencesCandidate(text: string, candidateReal: string, variants: string[]): boolean {
  const beforeOk = (char: string | undefined): boolean =>
    char === undefined || /[\s"'`=:;,([{]/.test(char);
  const afterOk = (char: string | undefined): boolean =>
    char === undefined || char === '/' || /[\s"'`=:;,)\]}]/.test(char);
  for (const variant of variants) {
    let index = text.indexOf(variant);
    while (index !== -1) {
      const before = index === 0 ? undefined : text[index - 1];
      const after = text[index + variant.length];
      if (beforeOk(before) && afterOk(after)) {
        return true;
      }
      index = text.indexOf(variant, index + 1);
    }
  }
  for (const tokenRaw of text.split(/[\s"'`]+/)) {
    for (const piece of tokenRaw.split('=')) {
      const cleaned = trimEndChars(trimStartChars(piece, '([{'), ')]}.,;:');
      if (!cleaned || !path.isAbsolute(cleaned)) {
        continue;
      }
      const canonical = canonicalPath(cleaned);
      if (
        canonical === candidateReal ||
        isPathInsideDirectory(canonical, candidateReal) ||
        variants.some(
          (variant) => canonical === variant || isPathInsideDirectory(canonical, variant),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function findLiveMatchesForCandidate(
  processes: LiveProcessInfo[],
  exclude: Set<number>,
  candidateReal: string,
  candidatePath?: string,
): LiveProcessMatch[] {
  const variants = candidateVariants(candidateReal, candidatePath);
  const canonicalReal = canonicalPath(candidateReal);
  const matches: LiveProcessMatch[] = [];
  for (const proc of processes) {
    if (exclude.has(proc.pid) || proc.pid === process.pid) {
      continue;
    }
    if (proc.cwd) {
      const rawCwd = proc.cwd;
      const canonicalCwd = canonicalPath(rawCwd);
      const cwdInside =
        isPathInsideDirectory(canonicalCwd, canonicalReal) ||
        variants.some(
          (variant) =>
            isPathInsideDirectory(canonicalCwd, variant) ||
            isPathInsideDirectory(rawCwd, variant) ||
            isPathInsideDirectory(canonicalCwd, canonicalPath(variant)),
        );
      if (cwdInside) {
        matches.push({
          pid: proc.pid,
          candidate: candidateReal,
          ...(candidatePath ? { candidatePath } : {}),
          kind: 'cwd',
          cwd: proc.cwd,
          ...((proc.commandLine ?? proc.args ?? proc.command)
            ? { commandLine: proc.commandLine ?? proc.args ?? proc.command }
            : {}),
          reason: `Live process active in worktree (pid ${proc.pid}: cwd)`,
        });
        continue;
      }
    }
    const exeText = proc.exe;
    if (exeText && textReferencesCandidate(exeText, canonicalReal, variants)) {
      matches.push({
        pid: proc.pid,
        candidate: candidateReal,
        ...(candidatePath ? { candidatePath } : {}),
        kind: 'exe',
        exe: exeText,
        reason: `Live process executing from worktree (pid ${proc.pid})`,
      });
      continue;
    }
    const commandText = proc.commandLine ?? proc.args ?? proc.command;
    if (commandText && textReferencesCandidate(commandText, canonicalReal, variants)) {
      matches.push({
        pid: proc.pid,
        candidate: candidateReal,
        ...(candidatePath ? { candidatePath } : {}),
        kind: 'command',
        ...(proc.cwd ? { cwd: proc.cwd } : {}),
        commandLine: commandText,
        reason: `Live process executing from worktree (pid ${proc.pid})`,
      });
    }
  }
  return matches;
}

function detectLiveProcessWorktreeUsage(
  options: DetectLiveProcessWorktreeUsageOptions = {},
): LiveProcessUsageResult {
  const exclude = new Set<number>([process.pid, ...(options.excludePids ?? [])]);
  if (options.checkLiveProcesses === false) {
    return { ok: true, processes: [], matches: [], excludePids: [...exclude] };
  }
  let normalized: NormalizedLiveProbe;
  try {
    const probe = options.liveProcessProbe ?? defaultLiveProcessProbe;
    normalized = normalizeLiveProbeResult(probe(options));
  } catch (error) {
    normalized = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      processes: [],
      excludePids: [],
    };
  }
  for (const pid of normalized.excludePids) {
    exclude.add(pid);
  }
  const candidateList = [
    ...(options.candidatePath ? [options.candidatePath] : []),
    ...(options.candidate ? [options.candidate] : []),
    ...(options.candidatePaths ?? []),
    ...(options.candidates ?? []),
    ...(options.paths ?? []),
    ...(options.worktrees ?? []),
  ];
  const matches: LiveProcessMatch[] = [];
  const seenCandidates = new Set<string>();
  for (const candidate of candidateList) {
    const resolved = path.resolve(candidate);
    if (seenCandidates.has(resolved)) {
      continue;
    }
    seenCandidates.add(resolved);
    const canonicalCandidate = canonicalPath(resolved);
    matches.push(
      ...findLiveMatchesForCandidate(normalized.processes, exclude, canonicalCandidate, resolved),
    );
  }
  return {
    ok: normalized.ok,
    ...(normalized.error ? { error: normalized.error } : {}),
    processes: normalized.processes,
    matches,
    excludePids: [...exclude],
  };
}

function toSlashes(input: string): string {
  return input.split(path.sep).join('/');
}

function normalizeExtension(input: string): string {
  const trimmed = input.trim().toLowerCase();
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

function resolveNowMs(options: ScanManagedWorktreesOptions): number {
  if (options.nowMs !== undefined && Number.isFinite(options.nowMs)) {
    return options.nowMs;
  }
  if (options.now instanceof Date) {
    return options.now.getTime();
  }
  if (typeof options.now === 'number' && Number.isFinite(options.now)) {
    return options.now;
  }
  if (typeof options.now === 'string') {
    const parsed = Date.parse(options.now);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Date.now();
}

function coordinatorOptionsFrom(options: ScanManagedWorktreesOptions): MachineCoordinatorOptions {
  if (options.machineCoordinatorOptions) {
    return options.machineCoordinatorOptions;
  }
  if (options.coordinatorOptions) {
    return options.coordinatorOptions;
  }
  return {
    lockRoot: options.lockRoot ?? options.root,
    interopOpenClinXR: options.interopOpenClinXR,
    poolSizes: options.poolSizes,
    env: options.env,
    homedir: options.homedir ?? options.homeDir,
  };
}

function collectActiveCwds(options: ScanManagedWorktreesOptions): string[] {
  const cwds = new Set<string>();
  for (const cwd of [...(options.activeCwds ?? []), ...(options.activePaths ?? [])]) {
    cwds.add(canonicalPath(cwd));
  }
  const injected = options.coordinatorStatus ?? options.machineStatus;
  let status: MachineCoordinatorStatus | null = injected ?? null;
  if (!status) {
    try {
      status = readMachineCoordinatorStatus(coordinatorOptionsFrom(options));
    } catch {
      status = null;
    }
  }
  if (status) {
    for (const pool of status.pools) {
      for (const holder of pool.holders) {
        if (holder.cwd) {
          cwds.add(canonicalPath(holder.cwd));
        }
      }
    }
    if (status.quiesce?.cwd) {
      cwds.add(canonicalPath(status.quiesce.cwd));
    }
  }
  return [...cwds];
}

function resolveContext(
  options: ScanManagedWorktreesOptions & CleanupManagedWorktreesOptions,
): ResolvedCleanupContext {
  const managedRoots = (options.managedRoots ?? []).map((root) => path.resolve(root));
  // Throws on a corrupt persistent protected-paths file: fail safe by
  // never proceeding to classify (let alone remove) anything.
  const persistent = readPersistentProtectedPaths(options);
  const protectedRealPaths = [
    ...new Set(
      [...(options.protectedPaths ?? []), ...persistent.paths].map((entry) => canonicalPath(entry)),
    ),
  ];
  const preserveExtensions = new Set<string>(NON_REGENERABLE_EXTENSIONS);
  for (const ext of [
    ...(options.preserveExtensions ?? []),
    ...(options.extraPreserveExtensions ?? []),
  ]) {
    preserveExtensions.add(normalizeExtension(ext));
  }
  const regenerableDirs = new Set<string>(REGENERABLE_DIRECTORY_NAMES);
  for (const name of options.regenerableDirectoryNames ?? []) {
    regenerableDirs.add(name.toLowerCase());
  }
  return {
    options,
    managedRoots,
    protectedRealPaths,
    liveProcesses: [],
    liveProcessOk: true,
    liveProcessExcludePids: new Set<number>([process.pid]),
    activeCwds: collectActiveCwds(options),
    minAgeHours: options.minAgeHours ?? DEFAULT_MIN_AGE_HOURS,
    preserveExtensions,
    regenerableDirs,
    nowMs: resolveNowMs(options),
    gitPath: options.gitPath ?? 'git',
  };
}

function hasGitEntry(dir: string): boolean {
  try {
    lstatSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

function listChildDirectories(dir: string): string[] {
  try {
    const dirents = readdirSync(dir, { withFileTypes: true });
    const result: string[] = [];
    for (const entry of dirents) {
      const childPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        result.push(childPath);
      } else if (entry.isSymbolicLink()) {
        try {
          if (statSync(childPath).isDirectory()) {
            result.push(childPath);
          }
        } catch {
          // Broken symlink: not a worktree candidate directory.
        }
      }
    }
    return result.sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function containsGitWithinDepth(dir: string, maxDepth: number): boolean {
  if (maxDepth <= 0) {
    return false;
  }
  for (const child of listChildDirectories(dir)) {
    const name = path.basename(child).toLowerCase();
    if (REGENERABLE_DIRECTORY_NAMES.includes(name)) {
      continue;
    }
    if (hasGitEntry(child)) {
      return true;
    }
    if (containsGitWithinDepth(child, maxDepth - 1)) {
      return true;
    }
  }
  return false;
}

function collectFromContainer(
  dirReal: string,
  managedRootLogical: string,
  managedRootReal: string,
  depth: number,
  candidates: CandidatePath[],
): void {
  const childDirs = listChildDirectories(dirReal);
  for (const childLogicalOrReal of childDirs) {
    const childReal = canonicalPath(childLogicalOrReal);
    const symlinkEscapes = !isPathInsideDirectory(childReal, managedRootReal);
    if (hasGitEntry(childReal) && !symlinkEscapes) {
      candidates.push({
        entryPath: childReal,
        realPath: childReal,
        managedRoot: managedRootLogical,
        managedRootReal,
        symlinkEscapes: false,
      });
      continue;
    }
    if (!symlinkEscapes && depth < 3 && containsGitWithinDepth(childReal, 3)) {
      collectFromContainer(childReal, managedRootLogical, managedRootReal, depth + 1, candidates);
      continue;
    }
    candidates.push({
      entryPath: symlinkEscapes ? path.resolve(childLogicalOrReal) : childReal,
      realPath: childReal,
      managedRoot: managedRootLogical,
      managedRootReal,
      symlinkEscapes,
    });
  }
}

function collectCandidatesForRoot(managedRootLogical: string): CandidatePath[] {
  const managedRootReal = canonicalPath(managedRootLogical);
  let isDirectory = false;
  try {
    isDirectory = statSync(managedRootReal).isDirectory();
  } catch {
    return [
      {
        entryPath: managedRootReal,
        realPath: managedRootReal,
        managedRoot: managedRootLogical,
        managedRootReal,
        symlinkEscapes: false,
      },
    ];
  }
  if (!isDirectory) {
    return [
      {
        entryPath: managedRootReal,
        realPath: managedRootReal,
        managedRoot: managedRootLogical,
        managedRootReal,
        symlinkEscapes: false,
      },
    ];
  }
  if (hasGitEntry(managedRootReal)) {
    return [
      {
        entryPath: managedRootReal,
        realPath: managedRootReal,
        managedRoot: managedRootLogical,
        managedRootReal,
        symlinkEscapes: false,
      },
    ];
  }
  const candidates: CandidatePath[] = [];
  collectFromContainer(managedRootReal, managedRootLogical, managedRootReal, 0, candidates);
  if (candidates.length === 0) {
    candidates.push({
      entryPath: managedRootReal,
      realPath: managedRootReal,
      managedRoot: managedRootLogical,
      managedRootReal,
      symlinkEscapes: false,
    });
  }
  return candidates;
}

// Git exports these to its hooks, and they take precedence over `git -C`. An
// inherited value would make cleanup inspect, and remove worktrees on the
// evidence of, a repository other than the one it was asked about.
const REPOSITORY_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of REPOSITORY_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

function runGit(gitPath: string, cwd: string, args: string[]): GitResult {
  const result = spawnSync(gitPath, ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    return { exit: -1, stdout: '', stderr: result.error.message };
  }
  return {
    exit: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function runGitBuffer(gitPath: string, cwd: string, args: string[]): GitBufferResult {
  const result = spawnSync(gitPath, ['-C', cwd, ...args], {
    env: gitEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    return { exit: -1, stdout: Buffer.alloc(0), stderr: result.error.message };
  }
  return {
    exit: result.status ?? -1,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : '',
  };
}

function resolveGitPath(cwd: string, value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value);
}

interface StatusRecord {
  code: string;
  path: string;
  originalPath?: string;
}

function parseStatusZ(stdout: string): StatusRecord[] {
  const tokens = stdout.split('\0');
  const records: StatusRecord[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }
    const code = token.slice(0, 2);
    const recordPath = token.slice(3);
    if (!recordPath) {
      continue;
    }
    if (code.includes('R') || code.includes('C')) {
      const originalPath = tokens[index + 1];
      if (originalPath) {
        records.push({ code, path: recordPath, originalPath });
        index += 1;
        continue;
      }
    }
    records.push({ code, path: recordPath });
  }
  return records;
}

interface WorktreeLock {
  locked: boolean;
  reason?: string;
}

/** Reads git's per-worktree `locked` marker; an unreadable marker counts as locked. */
function readWorktreeLock(gitDir: string): WorktreeLock {
  try {
    const reason = readFileSync(path.join(gitDir, 'locked'), 'utf8').trim();
    return { locked: true, ...(reason ? { reason } : {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { locked: false };
    }
    return { locked: true, reason: 'lock state could not be read' };
  }
}

function describeLock(reason?: string): string {
  return `Worktree is locked${reason ? ` (${reason})` : ''}; run git worktree unlock to allow cleanup`;
}

function hasTrackedFilesInside(trackedFiles: ReadonlySet<string>, dirRelative: string): boolean {
  const prefix = dirRelative.endsWith('/') ? dirRelative : `${dirRelative}/`;
  for (const file of trackedFiles) {
    if (file.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns the outermost regenerable directory containing a git-reported path,
 * or null. Only directory components count: a file named `build` is not
 * regenerable. Git marks directories with a trailing slash.
 *
 * A regenerable-named directory that contains git-tracked files is treated as
 * source (not regenerable) so untracked files beside tracked ones are backed up.
 * Dependency caches (node_modules, .venv, etc.) remain regenerable even when
 * tracked files exist inside them.
 */
function regenerableDirOf(
  gitRelativePath: string,
  regenerableDirs: ReadonlySet<string>,
  trackedFiles?: ReadonlySet<string>,
): string | null {
  const directories = gitRelativePath.split('/').slice(0, -1);
  for (let index = 0; index < directories.length; index += 1) {
    const segment = directories[index];
    if (!segment) {
      continue;
    }
    const lower = segment.toLowerCase();
    if (!regenerableDirs.has(lower)) {
      continue;
    }
    // Dependency caches are always regenerable.
    if (DEPENDENCY_CACHE_DIRECTORY_NAMES.has(lower)) {
      return directories.slice(0, index + 1).join('/');
    }
    const dirPath = directories.slice(0, index + 1).join('/');
    if (trackedFiles && hasTrackedFilesInside(trackedFiles, dirPath)) {
      continue;
    }
    return dirPath;
  }
  return null;
}

/**
 * Expands a git-reported path into individual files and symlinks. Git reports
 * wholly ignored directories and embedded repositories as one `dir/` entry.
 * Read errors propagate so the caller can treat the worktree as uncertain.
 */
function expandGitPath(
  root: string,
  gitRelativePath: string,
  regenerable: ReadonlySet<string>,
  trackedFiles?: ReadonlySet<string>,
): string[] {
  if (!gitRelativePath.endsWith('/')) {
    return [gitRelativePath];
  }
  const files: string[] = [];
  const stack = [{ dir: gitRelativePath.slice(0, -1), insideGitDir: false }];
  for (let current = stack.pop(); current; current = stack.pop()) {
    for (const child of readdirSync(path.join(root, current.dir), { withFileTypes: true })) {
      const relative = `${current.dir}/${child.name}`;
      if (child.isDirectory()) {
        // Repository metadata may legitimately contain names such as
        // refs/heads/build, so nothing inside .git counts as regenerable.
        const insideGitDir = current.insideGitDir || child.name === '.git';
        const isRegenerableName = !insideGitDir && regenerable.has(child.name.toLowerCase());
        const isDepCache =
          isRegenerableName && DEPENDENCY_CACHE_DIRECTORY_NAMES.has(child.name.toLowerCase());
        const hasTracked =
          isRegenerableName && !isDepCache && trackedFiles
            ? hasTrackedFilesInside(trackedFiles, relative)
            : false;
        if (insideGitDir || !isRegenerableName || hasTracked) {
          stack.push({ dir: relative, insideGitDir });
        }
      } else if (child.isFile() && child.name === '.git') {
        // A linked worktree keeps its index and HEAD elsewhere, and may be
        // locked or in use itself; it must be cleaned up on its own first.
        throw new GitInspectionError('nested-git-worktree');
      } else if (child.isFile() || child.isSymbolicLink()) {
        files.push(relative);
      }
    }
  }
  return files.sort((a, b) => Number(a > b) - Number(a < b));
}

class GitInspectionError extends Error {}

function emptyGitInspection(): GitInspection {
  return {
    ok: false,
    isMain: false,
    isLinkedWorktree: false,
    branch: null,
    dirty: false,
    uncommittedChanges: [],
    stagedFiles: [],
    ignoredPaths: [],
    untrackedFiles: [],
    ignoredFiles: [],
    hiddenTrackedFiles: [],
    untrackedRegenerableDirs: [],
    locked: false,
    trackedFiles: new Set<string>(),
    modifiedTrackedFiles: new Set<string>(),
    unpushedCommits: 0,
    headOnRemote: false,
    mergedIntoRemote: false,
  };
}

/** Any failed command or directory read yields `ok: false`, never a clean result. */
function inspectGit(candidateReal: string, ctx: ResolvedCleanupContext): GitInspection {
  const inspection = emptyGitInspection();
  try {
    const gitStat = lstatSync(path.join(candidateReal, '.git'));
    inspection.isMain = gitStat.isDirectory();
    inspection.isLinkedWorktree = gitStat.isFile();
  } catch {
    inspection.error = 'no-git-entry';
    return inspection;
  }
  try {
    inspectGitRepository(inspection, candidateReal, ctx);
    inspection.ok = true;
  } catch (error) {
    inspection.error =
      error instanceof GitInspectionError ? error.message : 'worktree-files-unreadable';
  }
  return inspection;
}

function inspectGitRepository(
  base: GitInspection,
  candidateReal: string,
  ctx: ResolvedCleanupContext,
): void {
  const git = (failure: string, args: string[], allowedExits: number[] = [0]): GitResult => {
    const result = runGit(ctx.gitPath, candidateReal, args);
    if (!allowedExits.includes(result.exit)) {
      throw new GitInspectionError(failure);
    }
    return result;
  };
  const revParse = (failure: string, arg: string): string => {
    const value = git(failure, ['rev-parse', arg]).stdout.trim();
    if (!value) {
      throw new GitInspectionError(failure);
    }
    return value;
  };

  const head = revParse('git-head-unavailable', 'HEAD');
  base.head = head;
  base.toplevel = resolveGitPath(
    candidateReal,
    revParse('git-toplevel-unavailable', '--show-toplevel'),
  );
  base.gitDir = resolveGitPath(candidateReal, revParse('git-dir-unavailable', '--git-dir'));
  base.commonDir = resolveGitPath(
    candidateReal,
    revParse('git-common-dir-unavailable', '--git-common-dir'),
  );
  base.branch = git('git-branch-failed', ['branch', '--show-current']).stdout.trim() || null;
  const lock = readWorktreeLock(base.gitDir);
  base.locked = lock.locked;
  base.lockReason = lock.reason;

  collectTrackedFiles(
    base,
    git('git-ls-files-failed', ['ls-files', '-v', '--stage', '-z']).stdout,
    candidateReal,
  );
  // `--untracked-files=all` overrides the user's status.showUntrackedFiles.
  const statusResult = git('git-status-failed', [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--ignored=matching',
    '-z',
  ]);
  collectStatusRecords(base, parseStatusZ(statusResult.stdout), candidateReal, ctx);

  const refNames = git('git-for-each-ref-failed', ['for-each-ref', '--format=%(refname)'])
    .stdout.split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const remoteRefs = refNames.filter((ref) => ref.startsWith('refs/remotes/'));

  // Exit 1 is git's "no" answer for both commands below; anything else failed.
  const isAncestor = (ref: string): boolean =>
    git('git-merge-base-failed', ['merge-base', '--is-ancestor', head, ref], [0, 1]).exit === 0;

  // Check the primary base refs first (at most four refs), instead of
  // spawning a subprocess per remote ref.
  const primaryRefs = ['origin/main', 'main', 'origin/master', 'master'];
  const existingPrimaryRefs: string[] = [];
  let mergedIntoPrimary = false;
  let headOnRemote = false;
  for (const name of primaryRefs) {
    const verify = git(
      'git-rev-parse-failed',
      ['rev-parse', '--verify', '--quiet', `${name}^{commit}`],
      [0, 1],
    );
    if (verify.exit !== 0) {
      continue;
    }
    existingPrimaryRefs.push(name);
    if (!mergedIntoPrimary && isAncestor(name)) {
      mergedIntoPrimary = true;
      if (name.startsWith('origin/')) {
        headOnRemote = true;
      }
    }
  }

  // One git call to tell whether HEAD is contained in any remote ref,
  // rather than one `merge-base --is-ancestor` per remote ref.
  if (!headOnRemote) {
    const containsResult = git('git-for-each-ref-failed', [
      'for-each-ref',
      '--contains',
      head,
      '--format=%(refname)',
      'refs/remotes',
    ]);
    headOnRemote = containsResult.stdout.trim() !== '';
  }
  base.headOnRemote = headOnRemote;
  base.mergedIntoRemote = headOnRemote;

  if (!headOnRemote && !mergedIntoPrimary) {
    let countArgs: string[];
    if (remoteRefs.length > 0) {
      // `--remotes` expands inside git, so hundreds of remote refs are
      // never passed as individual arguments. Existing primary refs are
      // still excluded for parity with a commit merged into a local
      // main/master that is ahead of the remotes.
      countArgs = ['rev-list', '--count', head, '--not', '--remotes', ...existingPrimaryRefs];
    } else if (existingPrimaryRefs.length > 0) {
      countArgs = ['rev-list', '--count', head, '--not', ...existingPrimaryRefs];
    } else {
      const currentRef = base.branch ? `refs/heads/${base.branch}` : null;
      const exclusions = refNames.filter(
        (ref) => ref.startsWith('refs/heads/') && ref !== currentRef,
      );
      countArgs =
        exclusions.length > 0
          ? ['rev-list', '--count', head, '--not', ...exclusions]
          : ['rev-list', '--count', head];
    }
    const count = Number.parseInt(git('git-rev-list-failed', countArgs).stdout.trim(), 10);
    if (!Number.isFinite(count)) {
      throw new GitInspectionError('git-rev-list-failed');
    }
    base.unpushedCommits = count;
  }
}

function collectStatusRecords(
  base: GitInspection,
  records: StatusRecord[],
  candidateReal: string,
  ctx: ResolvedCleanupContext,
): void {
  const regenerableUntracked = new Set<string>();
  for (const record of records) {
    // Untracked (non-ignored) files: only dependency caches are excluded by
    // name, because names such as build/dist can hold source (3d68ef9).
    // Ignored files: all regenerable names are excluded, except when the
    // directory contains git-tracked files (then it is a source dir).
    const skippedDirs =
      record.code === '??' ? DEPENDENCY_CACHE_DIRECTORY_NAMES : ctx.regenerableDirs;
    const regenerableDir = regenerableDirOf(record.path, skippedDirs, base.trackedFiles);
    if (record.code === '!!') {
      base.ignoredPaths.push(record.path);
      if (regenerableDir === null) {
        base.ignoredFiles.push(
          ...expandGitPath(candidateReal, record.path, skippedDirs, base.trackedFiles),
        );
      }
    } else if (record.code === '??') {
      base.dirty = true;
      if (regenerableDir === null) {
        base.uncommittedChanges.push(record.path);
        base.untrackedFiles.push(
          ...expandGitPath(candidateReal, record.path, skippedDirs, base.trackedFiles),
        );
      } else if (!regenerableUntracked.has(regenerableDir)) {
        // Report the directory once rather than, say, all of node_modules.
        regenerableUntracked.add(regenerableDir);
        base.uncommittedChanges.push(`${regenerableDir}/`);
      }
    } else if (record.code.trim() !== '') {
      base.dirty = true;
      base.uncommittedChanges.push(record.path);
      base.modifiedTrackedFiles.add(record.path);
      if (record.originalPath) {
        base.modifiedTrackedFiles.add(record.originalPath);
      }
      if (record.code[0] !== ' ') {
        base.stagedFiles.push(record.path);
      }
    }
  }
  base.untrackedRegenerableDirs = [...regenerableUntracked];
}

function collectTrackedFiles(base: GitInspection, stdout: string, candidateReal: string): void {
  for (const token of stdout.split('\0')) {
    if (!token) {
      continue;
    }
    // "<tag> <mode> <object> <stage>\t<path>"
    const tab = token.indexOf('\t');
    const [tag, mode] = token.slice(0, tab).split(' ');
    const file = token.slice(tab + 1);
    if (tab < 0 || !tag || !mode || !file) {
      throw new GitInspectionError('git-ls-files-failed');
    }
    base.trackedFiles.add(file);
    if (mode === '160000' && hasGitEntry(path.join(candidateReal, file))) {
      // A submodule's own commits, edits and untracked files are invisible to
      // the superproject's diff, so they cannot be backed up from here.
      throw new GitInspectionError('populated-submodule');
    }
    // Lowercase tag: assume-unchanged. "S": skip-worktree. Status and diff
    // report neither, so local edits to these files would be missed.
    if ((tag === 'S' || tag !== tag.toUpperCase()) && pathEntryExists(candidateReal, file)) {
      base.hiddenTrackedFiles.push(file);
    }
  }
}

function pathEntryExists(root: string, relative: string): boolean {
  return lstatSync(path.join(root, relative), { throwIfNoEntry: false }) !== undefined;
}

function measureDirectorySizeJs(dirPath: string): number {
  let total = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      break;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      let entryStat: ReturnType<typeof lstatSync>;
      try {
        entryStat = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        continue;
      }
      if (entryStat.isDirectory()) {
        stack.push(fullPath);
      } else if (entryStat.isFile()) {
        total += entryStat.size;
      }
    }
  }
  return total;
}

function measureDirectorySizeWithDu(dirPath: string): number | null {
  try {
    const output = execFileSync(DU_BIN, ['-sk', dirPath], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    const kib = Number.parseInt(output.trim().split(/\s+/)[0] ?? '', 10);
    return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : null;
  } catch {
    return null;
  }
}

function measureRegenerableDirectorySize(dirPath: string): number {
  return measureDirectorySizeWithDu(dirPath) ?? measureDirectorySizeJs(dirPath);
}

function scanCandidateFiles(
  candidateReal: string,
  ctx: ResolvedCleanupContext,
  git: GitInspection,
): ScanStats {
  const stats: ScanStats = {
    totalBytes: 0,
    regenerableBytes: 0,
    allNonRegenerableBytes: 0,
    preservedAssets: [],
    allNonRegenerableAssets: [],
    lastModifiedMs: 0,
  };
  let candidateMtime = 0;
  try {
    candidateMtime = statSync(candidateReal).mtimeMs;
  } catch {
    candidateMtime = 0;
  }
  stats.lastModifiedMs = candidateMtime;

  const stack: Array<{ dir: string; regenerableAncestor: boolean }> = [
    { dir: candidateReal, regenerableAncestor: false },
  ];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      break;
    }
    let sorted: Dirent[];
    try {
      sorted = readdirSync(current.dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      continue;
    }
    for (const entry of sorted) {
      const fullPath = path.join(current.dir, entry.name);
      let entryStat: ReturnType<typeof lstatSync>;
      try {
        entryStat = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (entryStat.mtimeMs > stats.lastModifiedMs) {
        stats.lastModifiedMs = entryStat.mtimeMs;
      }
      if (entryStat.isSymbolicLink()) {
        continue;
      }
      const relativeRaw = path.relative(candidateReal, fullPath);
      const relative = toSlashes(relativeRaw);
      if (relative === '.git' || relative.startsWith('.git/')) {
        continue;
      }
      if (entryStat.isDirectory()) {
        if (entry.name.toLowerCase() === '.git') {
          continue;
        }
        const nameLower = entry.name.toLowerCase();
        const isRegenerableName =
          !current.regenerableAncestor && ctx.regenerableDirs.has(nameLower);
        const isDepCache = isRegenerableName && DEPENDENCY_CACHE_DIRECTORY_NAMES.has(nameLower);
        const trackedInside =
          isRegenerableName && !isDepCache && hasTrackedFilesInside(git.trackedFiles, relative);
        const regenerable = current.regenerableAncestor || (isRegenerableName && !trackedInside);
        if (regenerable && !current.regenerableAncestor) {
          // Regenerable caches/output never contain work to preserve, so measure
          // size quickly instead of recursing file-by-file. Directories named
          // like build output but containing tracked files are treated as source.
          const size = measureRegenerableDirectorySize(fullPath);
          stats.totalBytes += size;
          stats.regenerableBytes += size;
          if (entryStat.mtimeMs > stats.lastModifiedMs) {
            stats.lastModifiedMs = entryStat.mtimeMs;
          }
          continue;
        }
        stack.push({ dir: fullPath, regenerableAncestor: regenerable });
        continue;
      }
      if (!entryStat.isFile()) {
        continue;
      }
      stats.totalBytes += entryStat.size;
      const isRegenerable =
        current.regenerableAncestor ||
        (() => {
          const segments = relative.split('/');
          const dirs = segments.slice(0, -1);
          for (let i = 0; i < dirs.length; i += 1) {
            const segment = dirs[i];
            if (!segment) continue;
            const lower = segment.toLowerCase();
            if (!ctx.regenerableDirs.has(lower)) continue;
            if (DEPENDENCY_CACHE_DIRECTORY_NAMES.has(lower)) return true;
            const dirPath = dirs.slice(0, i + 1).join('/');
            if (!hasTrackedFilesInside(git.trackedFiles, dirPath)) return true;
          }
          return false;
        })();
      if (isRegenerable) {
        stats.regenerableBytes += entryStat.size;
        continue;
      }
      const extension = path.extname(entry.name).toLowerCase();
      if (!extension || !ctx.preserveExtensions.has(extension)) {
        continue;
      }
      stats.allNonRegenerableBytes += entryStat.size;
      stats.allNonRegenerableAssets.push(relative);
      const tracked = git.trackedFiles.has(relative);
      const modified = git.modifiedTrackedFiles.has(relative);
      if (!git.ok || !tracked || modified) {
        stats.preservedAssets.push(relative);
      }
    }
  }
  stats.preservedAssets.sort((a, b) => a.localeCompare(b));
  stats.allNonRegenerableAssets.sort((a, b) => a.localeCompare(b));
  if (stats.preservedAssets.length === 0 && git.ok) {
    // preserved bytes are reported through nonRegenerableBytes by the caller;
    // allNonRegenerableBytes retains the raw scan measurement.
  }
  return stats;
}

/** Every file or symlink that must be copied or recorded before removal. */
function filesToPreserve(
  git: Pick<GitInspection, 'untrackedFiles' | 'ignoredFiles' | 'hiddenTrackedFiles'>,
  assets: string[],
): string[] {
  return [
    ...new Set([...assets, ...git.untrackedFiles, ...git.ignoredFiles, ...git.hiddenTrackedFiles]),
  ];
}

function preservedBytesFor(files: string[], candidateReal: string): number {
  let total = 0;
  for (const relative of files) {
    try {
      total += lstatSync(path.join(candidateReal, relative)).size;
    } catch {
      // File disappeared during scan; ignore its bytes.
    }
  }
  return total;
}

function isActiveCandidate(candidateReal: string, ctx: ResolvedCleanupContext): boolean {
  return ctx.activeCwds.some(
    (cwd) => cwd === candidateReal || isPathInsideDirectory(cwd, candidateReal),
  );
}

function inspectCandidate(
  candidate: CandidatePath,
  ctx: ResolvedCleanupContext,
): WorktreeCleanupEntry {
  const reasons: string[] = [];
  let existsAsDirectory = false;
  try {
    existsAsDirectory = statSync(candidate.realPath).isDirectory();
  } catch {
    existsAsDirectory = false;
  }
  let gitEntryIsDirectory = false;
  try {
    gitEntryIsDirectory = lstatSync(path.join(candidate.realPath, '.git')).isDirectory();
  } catch {
    gitEntryIsDirectory = false;
  }
  const isProtected = ctx.protectedRealPaths.some((protectedPath) =>
    pathsOverlap(candidate.realPath, protectedPath),
  );

  let git: GitInspection = {
    ...emptyGitInspection(),
    isMain: gitEntryIsDirectory,
    error: 'not-inspected',
  };
  let stats: ScanStats = {
    totalBytes: 0,
    regenerableBytes: 0,
    allNonRegenerableBytes: 0,
    preservedAssets: [],
    allNonRegenerableAssets: [],
    lastModifiedMs: 0,
  };
  if (!candidate.symlinkEscapes && existsAsDirectory) {
    git = inspectGit(candidate.realPath, ctx);
    stats = scanCandidateFiles(candidate.realPath, ctx, git);
  } else if (existsAsDirectory) {
    try {
      stats.lastModifiedMs = statSync(candidate.realPath).mtimeMs;
    } catch {
      stats.lastModifiedMs = 0;
    }
  } else {
    try {
      stats.lastModifiedMs = statSync(candidate.realPath).mtimeMs;
    } catch {
      stats.lastModifiedMs = ctx.nowMs;
    }
  }

  const lastModifiedMs = stats.lastModifiedMs || ctx.nowMs;
  const ageHours = Math.max(0, (ctx.nowMs - lastModifiedMs) / 3_600_000);
  const slotActive = !candidate.symlinkEscapes && isActiveCandidate(candidate.realPath, ctx);
  const liveMatches = findLiveMatchesForCandidate(
    ctx.liveProcesses,
    ctx.liveProcessExcludePids,
    candidate.realPath,
    candidate.entryPath,
  );
  const liveActive = !candidate.symlinkEscapes && liveMatches.length > 0;
  const active = slotActive || liveActive;
  const preservedAssets = git.ok ? stats.preservedAssets : [];
  const nonRegenerableBytes = stats.allNonRegenerableBytes;
  const preservedBytes = git.ok
    ? preservedBytesFor(filesToPreserve(git, preservedAssets), candidate.realPath)
    : 0;

  let classification: WorktreeCleanupClassification;
  if (candidate.symlinkEscapes) {
    classification = 'skip-uncertain';
    reasons.push('symlink-escapes-managed-root');
  } else if (isProtected) {
    classification = 'skip-protected';
    reasons.push('protected-path');
  } else if (gitEntryIsDirectory || git.isMain) {
    classification = 'skip-main';
    reasons.push('main-working-copy');
  } else if (!existsAsDirectory || !git.ok || !git.isLinkedWorktree) {
    classification = 'skip-uncertain';
    reasons.push('uncertain-worktree');
    if (git.error) {
      reasons.push(git.error);
    }
    if (existsAsDirectory && git.ok && !git.isLinkedWorktree) {
      reasons.push('not-a-linked-worktree');
    }
  } else if (git.locked) {
    classification = 'skip-locked';
    reasons.push('locked-worktree', describeLock(git.lockReason));
  } else if (liveActive) {
    classification = 'skip-active';
    reasons.push('live-process');
    for (const match of liveMatches) {
      reasons.push(match.reason);
    }
    if (slotActive) {
      reasons.push('active-cwd');
    }
  } else if (!ctx.liveProcessOk) {
    classification = 'skip-uncertain';
    reasons.push('live-process-inspection-failed');
    reasons.push(
      `Live process inspection failed (${ctx.liveProcessError ?? 'unknown error'}); cleanup failed safe`,
    );
  } else if (active) {
    classification = 'skip-active';
    reasons.push('active-cwd');
  } else if (ctx.minAgeHours > 0 && ageHours < ctx.minAgeHours) {
    classification = 'skip-recent';
    reasons.push('recent-worktree');
  } else if (
    git.unpushedCommits > 0 ||
    git.dirty ||
    filesToPreserve(git, preservedAssets).length > 0
  ) {
    classification = 'removable-after-backup';
    if (git.unpushedCommits > 0) {
      reasons.push('unpushed-commits');
    }
    if (git.dirty) {
      reasons.push('uncommitted-changes');
    }
    if (git.untrackedFiles.length > 0) {
      reasons.push('untracked-files');
    }
    if (git.ignoredFiles.length > 0) {
      reasons.push('ignored-files');
    }
    if (git.hiddenTrackedFiles.length > 0) {
      reasons.push('tracked-files-hidden-from-status');
    }
    if (git.untrackedRegenerableDirs.length > 0) {
      reasons.push(
        `untracked files not backed up (regenerable): ${git.untrackedRegenerableDirs.join(', ')}`,
      );
    }
    if (preservedAssets.length > 0) {
      reasons.push('non-regenerable-assets');
    }
  } else {
    classification = 'removable-clean';
    reasons.push('clean-and-pushed');
  }
  if (active && classification !== 'skip-active' && classification !== 'skip-uncertain') {
    reasons.push('active-cwd-present');
  }

  const entry: WorktreeCleanupEntry = {
    path: candidate.entryPath,
    worktreePath: candidate.entryPath,
    managedRoot: candidate.managedRoot,
    classification,
    reasons,
    isMainWorkingCopy: gitEntryIsDirectory || git.isMain,
    isGitWorktree: git.isLinkedWorktree,
    gitDir: git.gitDir,
    commonDir: git.commonDir,
    head: git.head,
    branch: git.branch ?? null,
    dirty: git.dirty,
    uncommittedChanges: [...git.uncommittedChanges],
    stagedFiles: [...git.stagedFiles],
    ignoredPaths: [...git.ignoredPaths],
    untrackedFiles: [...git.untrackedFiles],
    ignoredFiles: [...git.ignoredFiles],
    hiddenTrackedFiles: [...git.hiddenTrackedFiles],
    locked: git.locked,
    ...(git.lockReason ? { lockReason: git.lockReason } : {}),
    unpushedCommits: git.unpushedCommits,
    mergedIntoRemote: git.mergedIntoRemote,
    headOnRemote: git.headOnRemote,
    totalBytes: stats.totalBytes,
    regenerableBytes: stats.regenerableBytes,
    nonRegenerableBytes,
    allNonRegenerableBytes: stats.allNonRegenerableBytes,
    preservedBytes,
    nonRegenerableAssets: [...preservedAssets],
    allNonRegenerableAssets: [...stats.allNonRegenerableAssets],
    valuableAssets: [...preservedAssets],
    lastModifiedAt: new Date(lastModifiedMs).toISOString(),
    lastModifiedMs,
    ageHours,
    active,
    removed: false,
  };
  return entry;
}

function inspectAllCandidates(
  options: ScanManagedWorktreesOptions & CleanupManagedWorktreesOptions,
): { ctx: ResolvedCleanupContext; entries: WorktreeCleanupEntry[] } {
  const ctx = resolveContext(options);
  const candidates: CandidatePath[] = [];
  const seen = new Set<string>();
  for (const root of ctx.managedRoots) {
    for (const candidate of collectCandidatesForRoot(root)) {
      const key = `${candidate.entryPath}|${candidate.realPath}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      candidates.push(candidate);
    }
  }
  candidates.sort((a, b) => a.entryPath.localeCompare(b.entryPath));
  if (candidates.length > 0 && options.checkLiveProcesses !== false) {
    const usage = detectLiveProcessWorktreeUsage({
      liveProcessProbe: options.liveProcessProbe,
      excludePids: options.liveProcessExcludePids,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.procRoot ? { procRoot: options.procRoot } : {}),
      ...(options.lsofPath ? { lsofPath: options.lsofPath } : {}),
      ...(options.psPath ? { psPath: options.psPath } : {}),
      candidates: candidates.map((candidate) => candidate.realPath),
    });
    ctx.liveProcesses = usage.processes;
    ctx.liveProcessOk = usage.ok;
    ctx.liveProcessError = usage.error;
    ctx.liveProcessExcludePids = new Set(usage.excludePids);
  }
  const entries = candidates.map((candidate) => inspectCandidate(candidate, ctx));
  return { ctx, entries };
}

function buildReport(
  dryRun: boolean,
  ctx: ResolvedCleanupContext,
  entries: WorktreeCleanupEntry[],
): WorktreeCleanupReport {
  const summary: Record<string, number> = { total: entries.length };
  let removedCount = 0;
  let backupCount = 0;
  for (const entry of entries) {
    summary[entry.classification] = (summary[entry.classification] ?? 0) + 1;
    if (entry.removed) {
      removedCount += 1;
    }
    if (entry.backupPath) {
      backupCount += 1;
    }
  }
  return {
    dryRun,
    scannedAt: new Date(ctx.nowMs).toISOString(),
    managedRoots: [...ctx.managedRoots],
    warnings: ctx.liveProcessOk
      ? []
      : [
          `Live process inspection failed (${ctx.liveProcessError ?? 'unknown error'}); cleanup failed safe`,
        ],
    results: entries,
    entries,
    worktrees: entries,
    items: entries,
    summary,
    removedCount,
    backupCount,
  };
}

function sha256File(filePath: string): string {
  // Hash in chunks: readFileSync cannot load files over 2 GiB.
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(filePath, 'r');
  try {
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function slugify(input: string): string {
  const slug = trimChars(input.toLowerCase().replace(/[^a-z0-9]+/g, '-'), '-').slice(0, 48);
  return slug || 'worktree';
}

function defaultBackupRoot(): string {
  const home = osHomedir();
  return path.join(home, '.intentmeans', 'worktree-backups');
}

interface BackupAttemptResult {
  backupPath?: string;
  manifest?: WorktreeBackupManifest;
  error?: string;
}

// Backups can hold secrets such as .env files, so only the owner may read them.
const BACKUP_DIR_MODE = 0o700;
const BACKUP_FILE_MODE = 0o600;

/** Diffs tracked changes, ignoring user config that would make the patch unusable. */
function diffTracked(worktreePath: string, gitPath: string, revision: 'HEAD' | '--cached'): Buffer {
  const result = runGitBuffer(gitPath, worktreePath, [
    'diff',
    revision,
    '--binary',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
  ]);
  if (result.exit !== 0) {
    throw new Error(`git diff ${revision} failed: ${result.stderr.trim() || 'unknown error'}`);
  }
  return result.stdout;
}

function preservedKind(entry: WorktreeCleanupEntry, relative: string): string {
  if (entry.nonRegenerableAssets.includes(relative)) {
    return 'preserved-asset';
  }
  if (entry.hiddenTrackedFiles.includes(relative)) {
    return 'tracked-hidden';
  }
  return entry.ignoredFiles.includes(relative) ? 'ignored' : 'untracked';
}

async function createVerifiedBackup(
  entry: WorktreeCleanupEntry,
  ctx: ResolvedCleanupContext,
): Promise<BackupAttemptResult> {
  const gitPath = ctx.gitPath;
  const configuredBackupRoot = ctx.options.backupRoot ?? ctx.options.backupDir;
  const backupRoot = configuredBackupRoot
    ? path.resolve(configuredBackupRoot)
    : defaultBackupRoot();
  const timestamp = new Date(ctx.nowMs).toISOString().replace(/[:.]/g, '-');
  const shortHash = entry.head ? entry.head.slice(0, 7) : randomUUID().slice(0, 7);
  const baseName = `${timestamp}-${slugify(path.basename(entry.path))}-${shortHash}`;
  let backupDir = path.join(backupRoot, baseName);
  let suffix = 2;
  while (existsSync(backupDir)) {
    backupDir = path.join(backupRoot, `${baseName}-${suffix}`);
    suffix += 1;
  }
  if (isPathInsideDirectory(canonicalPath(backupDir), canonicalPath(entry.path))) {
    return { error: 'backup directory is inside the worktree being removed' };
  }
  try {
    mkdirSync(path.join(backupDir, 'preserved'), { recursive: true, mode: BACKUP_DIR_MODE });
    const files: WorktreeBackupManifestFile[] = [];
    const symlinks: WorktreeBackupManifestSymlink[] = [];
    const recordFile = (
      relativeToBackup: string,
      kind: string,
      source?: { path: string; mode: number },
    ): void => {
      const fullPath = path.join(backupDir, relativeToBackup);
      chmodSync(fullPath, BACKUP_FILE_MODE);
      const bytes = statSync(fullPath).size;
      files.push({
        path: toSlashes(relativeToBackup),
        sha256: sha256File(fullPath),
        bytes,
        kind,
        ...(source
          ? { source: source.path, mode: (source.mode & 0o777).toString(8).padStart(4, '0') }
          : {}),
      });
    };

    if (entry.unpushedCommits > 0) {
      const bundlePath = path.join(backupDir, 'repo.bundle');
      const bundleResult = spawnSync(
        gitPath,
        ['-C', entry.path, 'bundle', 'create', bundlePath, '--all'],
        {
          encoding: 'utf8',
          env: gitEnv(),
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      if (bundleResult.status !== 0) {
        throw new Error(
          `git bundle create failed: ${(bundleResult.stderr ?? '').trim() || 'unknown error'}`,
        );
      }
      recordFile('repo.bundle', 'bundle');
    }

    if (entry.dirty) {
      const uncommitted = diffTracked(entry.path, gitPath, 'HEAD');
      writeFileSync(path.join(backupDir, 'uncommitted.patch'), uncommitted);
      recordFile('uncommitted.patch', 'patch');
      if (entry.stagedFiles.length > 0) {
        const staged = diffTracked(entry.path, gitPath, '--cached');
        writeFileSync(path.join(backupDir, 'staged.patch'), staged);
        recordFile('staged.patch', 'staged-patch');
      }
    }

    const worktreeReal = canonicalPath(entry.path);
    for (const relative of filesToPreserve(entry, entry.nonRegenerableAssets)) {
      const sourcePath = path.join(entry.path, relative);
      const sourceStat = lstatSync(sourcePath);
      if (sourceStat.isSymbolicLink()) {
        symlinks.push({ path: relative, target: readlinkSync(sourcePath) });
        continue;
      }
      if (!sourceStat.isFile()) {
        throw new Error(`not a regular file: ${relative}`);
      }
      if (!isPathInsideDirectory(canonicalPath(sourcePath), worktreeReal)) {
        throw new Error(`preserved file escapes worktree: ${relative}`);
      }
      const destPath = path.join(backupDir, 'preserved', relative);
      mkdirSync(path.dirname(destPath), { recursive: true, mode: BACKUP_DIR_MODE });
      copyFileSync(sourcePath, destPath);
      recordFile(path.join('preserved', relative), preservedKind(entry, relative), {
        path: relative,
        mode: sourceStat.mode,
      });
    }

    const manifest: WorktreeBackupManifest = {
      version: 1,
      worktree: entry.path,
      createdAt: new Date(ctx.nowMs).toISOString(),
      head: entry.head,
      branch: entry.branch ?? null,
      files,
      entries: files,
      symlinks,
    };
    const manifestPath = path.join(backupDir, 'manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: BACKUP_FILE_MODE,
    });

    const info: WorktreeBackupInfo = {
      backupPath: backupDir,
      backupDir,
      manifestPath,
      manifest,
      entry,
      worktreePath: entry.path,
    };
    if (ctx.options.onBackupCreated) {
      await ctx.options.onBackupCreated(info);
    }

    const verifiedOnDisk = await verifyBackupOnDisk(info, ctx);
    if (!verifiedOnDisk.ok) {
      return {
        backupPath: backupDir,
        manifest,
        error: verifiedOnDisk.error ?? 'backup verification failed',
      };
    }
    if (ctx.options.verifyBackup) {
      const customOk = await ctx.options.verifyBackup(info);
      if (!customOk) {
        return { backupPath: backupDir, manifest, error: 'backup verification failed' };
      }
    }
    return { backupPath: backupDir, manifest };
  } catch (error) {
    return {
      backupPath: backupDir,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function verifyBackupOnDisk(
  info: WorktreeBackupInfo,
  ctx: ResolvedCleanupContext,
): Promise<{ ok: boolean; error?: string }> {
  let manifest: WorktreeBackupManifest;
  try {
    const parsed = JSON.parse(readFileSync(info.manifestPath, 'utf8')) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !Array.isArray((parsed as { files?: unknown }).files)
    ) {
      return { ok: false, error: 'backup manifest is unreadable' };
    }
    manifest = parsed as WorktreeBackupManifest;
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'backup manifest is unreadable',
    };
  }
  const backupReal = canonicalPath(info.backupDir);
  for (const file of manifest.files) {
    const destPath = path.join(info.backupDir, file.path);
    const destReal = canonicalPath(destPath);
    if (!isPathInsideDirectory(destReal, backupReal)) {
      return { ok: false, error: `backup file escapes backup dir: ${file.path}` };
    }
    let actualSha: string;
    let actualBytes: number;
    try {
      actualBytes = statSync(destPath).size;
      actualSha = sha256File(destPath);
    } catch {
      return { ok: false, error: `backup file missing: ${file.path}` };
    }
    if (actualSha !== file.sha256 || actualBytes !== file.bytes) {
      return { ok: false, error: `backup checksum mismatch: ${file.path}` };
    }
    if (file.path === 'repo.bundle' || file.kind === 'bundle') {
      const verify = runGit(ctx.gitPath, info.worktreePath, ['bundle', 'verify', destPath]);
      if (verify.exit !== 0) {
        return {
          ok: false,
          error: `git bundle verify failed: ${verify.stderr.trim() || verify.stdout.trim()}`,
        };
      }
    }
  }
  try {
    const mismatch = findUnbackedWork(info, manifest, ctx);
    return mismatch ? { ok: false, error: mismatch } : { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Re-inspects the live worktree and returns why the manifest does not cover it,
 * or null when it does. Comparing against the worktree rather than the backup
 * step's own file list also catches omissions and edits made during the backup.
 */
function findUnbackedWork(
  info: Pick<WorktreeBackupInfo, 'entry' | 'worktreePath'>,
  manifest: WorktreeBackupManifest,
  ctx: ResolvedCleanupContext,
): string | null {
  const { entry, worktreePath } = info;
  const git = inspectGit(worktreePath, ctx);
  if (!git.ok) {
    return `worktree could not be re-inspected: ${git.error ?? 'unknown error'}`;
  }
  if (git.head !== entry.head) {
    return 'worktree HEAD moved during backup';
  }
  const shaByPath = new Map(manifest.files.map((file) => [file.path, file.sha256]));
  const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
  if (git.unpushedCommits > 0 && !shaByPath.has('repo.bundle')) {
    return 'backup manifest is missing repo.bundle';
  }
  if (
    git.dirty &&
    shaByPath.get('uncommitted.patch') !== sha256(diffTracked(worktreePath, ctx.gitPath, 'HEAD'))
  ) {
    return 'backup does not match worktree: uncommitted.patch';
  }
  if (
    git.stagedFiles.length > 0 &&
    shaByPath.get('staged.patch') !== sha256(diffTracked(worktreePath, ctx.gitPath, '--cached'))
  ) {
    return 'backup does not match worktree: staged.patch';
  }
  const targetByPath = new Map(
    (manifest.symlinks ?? []).map((symlink) => [symlink.path, symlink.target]),
  );
  for (const relative of filesToPreserve(git, entry.nonRegenerableAssets)) {
    const sourcePath = path.join(worktreePath, relative);
    if (lstatSync(sourcePath).isSymbolicLink()) {
      if (targetByPath.get(relative) !== readlinkSync(sourcePath)) {
        return `backup manifest is missing symlink: ${relative}`;
      }
      continue;
    }
    const backedUpSha = shaByPath.get(`preserved/${relative}`);
    if (backedUpSha === undefined) {
      return `backup manifest is missing file: ${relative}`;
    }
    if (backedUpSha !== sha256File(sourcePath)) {
      return `worktree file changed during backup: ${relative}`;
    }
  }
  return null;
}

function deriveMainRepoPath(entry: WorktreeCleanupEntry): string | null {
  if (entry.commonDir && path.basename(entry.commonDir) === '.git') {
    return path.dirname(entry.commonDir);
  }
  if (entry.gitDir) {
    const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
    const markerIndex = entry.gitDir.indexOf(marker);
    if (markerIndex >= 0) {
      return entry.gitDir.slice(0, markerIndex);
    }
  }
  if (entry.commonDir) {
    return path.dirname(entry.commonDir);
  }
  return null;
}

/** Returns why a worktree classified removable-clean no longer is, or null. */
function findChangeSinceInspection(
  entry: WorktreeCleanupEntry,
  ctx: ResolvedCleanupContext,
): string | null {
  const git = inspectGit(entry.path, ctx);
  if (!git.ok) {
    return git.error ?? 'unknown error';
  }
  const unchanged =
    git.head === entry.head &&
    git.unpushedCommits === 0 &&
    !git.dirty &&
    filesToPreserve(git, []).length === 0;
  return unchanged ? null : 'worktree changed since it was inspected';
}

interface RemovalResult {
  removed: boolean;
  error?: string;
  /** Set when removal was refused for safety rather than having failed. */
  skip?: 'skip-locked' | 'skip-uncertain';
}

function removeWorktreeEntry(
  entry: WorktreeCleanupEntry,
  ctx: ResolvedCleanupContext,
  backupManifest?: WorktreeBackupManifest,
): RemovalResult {
  const targetPath = entry.path;
  if (!existsSync(targetPath)) {
    return { removed: true };
  }
  // Checked before every destructive step: git's own refusal must never be
  // overridden for a worktree that was locked, or edited, after inspection.
  const refuse = (): RemovalResult | null => {
    const lock: WorktreeLock = entry.gitDir ? readWorktreeLock(entry.gitDir) : { locked: false };
    if (lock.locked) {
      return { removed: false, skip: 'skip-locked', error: describeLock(lock.reason) };
    }
    let change: string | null;
    try {
      change = backupManifest
        ? findUnbackedWork({ entry, worktreePath: targetPath }, backupManifest, ctx)
        : findChangeSinceInspection(entry, ctx);
    } catch (error) {
      change = error instanceof Error ? error.message : String(error);
    }
    return change ? { removed: false, skip: 'skip-uncertain', error: change } : null;
  };
  const refusedBeforeRemoval = refuse();
  if (refusedBeforeRemoval) {
    return refusedBeforeRemoval;
  }
  const mainRepo = deriveMainRepoPath(entry);
  const errors: string[] = [];
  if (mainRepo && existsSync(mainRepo)) {
    const plain = runGit(ctx.gitPath, mainRepo, ['worktree', 'remove', targetPath]);
    if (plain.exit === 0 && !existsSync(targetPath)) {
      return { removed: true };
    }
    if (plain.stderr.trim()) {
      errors.push(plain.stderr.trim());
    }
    const refusedBeforeForce = refuse();
    if (refusedBeforeForce) {
      return refusedBeforeForce;
    }
    const forced = runGit(ctx.gitPath, mainRepo, ['worktree', 'remove', '--force', targetPath]);
    if (forced.exit === 0 && !existsSync(targetPath)) {
      return { removed: true };
    }
    if (forced.stderr.trim()) {
      errors.push(forced.stderr.trim());
    }
    const refusedBeforeDelete = refuse();
    if (refusedBeforeDelete) {
      return refusedBeforeDelete;
    }
  }
  try {
    rmSync(targetPath, { recursive: true, force: true });
    if (mainRepo && existsSync(mainRepo)) {
      runGit(ctx.gitPath, mainRepo, ['worktree', 'prune']);
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  if (!existsSync(targetPath)) {
    return { removed: true };
  }
  return {
    removed: false,
    error: errors.length > 0 ? errors.join('; ') : 'worktree removal failed',
  };
}

function applyRemoval(
  entry: WorktreeCleanupEntry,
  ctx: ResolvedCleanupContext,
  backupManifest?: WorktreeBackupManifest,
): void {
  const removal = removeWorktreeEntry(entry, ctx, backupManifest);
  entry.removed = removal.removed;
  if (removal.removed) {
    return;
  }
  if (removal.skip) {
    entry.classification = removal.skip;
  }
  entry.error = removal.error;
  entry.reasons.push(removal.skip === 'skip-locked' ? 'locked-worktree' : 'remove-failed');
  if (removal.error) {
    entry.reasons.push(removal.error);
  }
}

export async function cleanupManagedWorktrees(
  options: CleanupManagedWorktreesOptions,
): Promise<WorktreeCleanupReport> {
  const dryRun = options.dryRun ?? true;
  const { ctx, entries } = inspectAllCandidates(options);
  if (!dryRun) {
    for (const entry of entries) {
      if (entry.classification === 'removable-clean') {
        applyRemoval(entry, ctx);
      } else if (entry.classification === 'removable-after-backup') {
        const backup = await createVerifiedBackup(entry, ctx);
        if (backup.backupPath) {
          entry.backupPath = backup.backupPath;
          entry.backupDir = backup.backupPath;
        }
        if (backup.error || !backup.backupPath) {
          entry.classification = 'skip-backup-failed';
          entry.backupVerified = false;
          entry.error = backup.error ?? 'backup failed';
          entry.reasons.push('backup-failed');
          if (backup.error) {
            entry.reasons.push(backup.error);
          }
          continue;
        }
        entry.backupVerified = true;
        applyRemoval(entry, ctx, backup.manifest);
      }
    }
  }
  return buildReport(dryRun, ctx, entries);
}
