import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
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

export const REGENERABLE_DIRECTORY_NAMES: readonly string[] = [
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

export const REGENERABLE_DIR_NAMES: readonly string[] = [...REGENERABLE_DIRECTORY_NAMES];

export const NON_REGENERABLE_EXTENSIONS: readonly string[] = [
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

export const DEFAULT_PRESERVE_EXTENSIONS: readonly string[] = [...NON_REGENERABLE_EXTENSIONS];

export type WorktreeCleanupClassification =
  | 'removable-clean'
  | 'removable-after-backup'
  | 'skip-active'
  | 'skip-recent'
  | 'skip-uncertain'
  | 'skip-main'
  | 'skip-protected'
  | 'skip-outside'
  | 'skip-backup-failed';

export interface WorktreeCleanupEntry {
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

export type ManagedWorktreeEntry = WorktreeCleanupEntry;
export type WorktreeScanEntry = WorktreeCleanupEntry;
export type WorktreeCleanupCandidate = WorktreeCleanupEntry;

export interface WorktreeBackupManifestFile {
  path: string;
  sha256: string;
  bytes: number;
  kind?: string;
  source?: string;
}

export interface WorktreeBackupManifest {
  version: 1;
  worktree: string;
  createdAt: string;
  head?: string;
  branch?: string | null;
  files: WorktreeBackupManifestFile[];
  entries: WorktreeBackupManifestFile[];
}

export interface WorktreeBackupInfo {
  backupPath: string;
  backupDir: string;
  manifestPath: string;
  manifest: WorktreeBackupManifest;
  entry: WorktreeCleanupEntry;
  worktreePath: string;
}

export interface ScanManagedWorktreesOptions {
  managedRoots: string[];
  protectedPaths?: string[];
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

export interface CleanupManagedWorktreesOptions extends ScanManagedWorktreesOptions {
  dryRun?: boolean;
  onBackupCreated?: (info: WorktreeBackupInfo) => void | Promise<void>;
  verifyBackup?: (info: WorktreeBackupInfo) => boolean | Promise<boolean>;
}

export interface WorktreeCleanupReport {
  dryRun: boolean;
  scannedAt: string;
  managedRoots: string[];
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

export function isPathInsideDirectory(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

export function isPathWithinDirectory(child: string, parent: string): boolean {
  return isPathInsideDirectory(child, parent);
}

function pathsOverlap(a: string, b: string): boolean {
  return isPathInsideDirectory(a, b) || isPathInsideDirectory(b, a);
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
  const protectedRealPaths = (options.protectedPaths ?? []).map((entry) => canonicalPath(entry));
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

function runGit(gitPath: string, cwd: string, args: string[]): GitResult {
  const result = spawnSync(gitPath, ['-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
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

function inspectGit(candidateReal: string, ctx: ResolvedCleanupContext): GitInspection {
  const base: GitInspection = {
    ok: false,
    isMain: false,
    isLinkedWorktree: false,
    branch: null,
    dirty: false,
    uncommittedChanges: [],
    stagedFiles: [],
    ignoredPaths: [],
    trackedFiles: new Set<string>(),
    modifiedTrackedFiles: new Set<string>(),
    unpushedCommits: 0,
    headOnRemote: false,
    mergedIntoRemote: false,
  };
  const gitPath = ctx.gitPath;
  let gitEntryIsDirectory = false;
  let gitEntryIsFile = false;
  try {
    const gitStat = lstatSync(path.join(candidateReal, '.git'));
    gitEntryIsDirectory = gitStat.isDirectory();
    gitEntryIsFile = gitStat.isFile();
  } catch {
    return { ...base, error: 'no-git-entry' };
  }
  base.isMain = gitEntryIsDirectory;
  base.isLinkedWorktree = gitEntryIsFile;

  const headResult = runGit(gitPath, candidateReal, ['rev-parse', 'HEAD']);
  if (headResult.exit !== 0 || !headResult.stdout.trim()) {
    return { ...base, error: 'git-head-unavailable' };
  }
  const head = headResult.stdout.trim();
  base.head = head;

  const toplevelResult = runGit(gitPath, candidateReal, ['rev-parse', '--show-toplevel']);
  if (toplevelResult.exit === 0 && toplevelResult.stdout.trim()) {
    base.toplevel = resolveGitPath(candidateReal, toplevelResult.stdout.trim());
  }
  const gitDirResult = runGit(gitPath, candidateReal, ['rev-parse', '--git-dir']);
  if (gitDirResult.exit === 0 && gitDirResult.stdout.trim()) {
    base.gitDir = resolveGitPath(candidateReal, gitDirResult.stdout.trim());
  }
  const commonDirResult = runGit(gitPath, candidateReal, ['rev-parse', '--git-common-dir']);
  if (commonDirResult.exit === 0 && commonDirResult.stdout.trim()) {
    base.commonDir = resolveGitPath(candidateReal, commonDirResult.stdout.trim());
  }
  const branchResult = runGit(gitPath, candidateReal, ['branch', '--show-current']);
  base.branch =
    branchResult.exit === 0 && branchResult.stdout.trim() ? branchResult.stdout.trim() : null;

  const statusResult = runGit(gitPath, candidateReal, [
    'status',
    '--porcelain=v1',
    '--ignored=matching',
    '-z',
  ]);
  if (statusResult.exit !== 0) {
    return { ...base, error: 'git-status-failed' };
  }
  const records = parseStatusZ(statusResult.stdout);
  for (const record of records) {
    if (record.code === '!!') {
      base.ignoredPaths.push(record.path);
    } else if (record.code === '??') {
      base.dirty = true;
      base.uncommittedChanges.push(record.path);
      if (record.originalPath) {
        base.uncommittedChanges.push(record.originalPath);
      }
    } else if (record.code.trim() !== '') {
      base.dirty = true;
      base.uncommittedChanges.push(record.path);
      base.modifiedTrackedFiles.add(record.path);
      if (record.originalPath) {
        base.modifiedTrackedFiles.add(record.originalPath);
      }
      if (record.code[0] && record.code[0] !== ' ' && record.code[0] !== '?') {
        base.stagedFiles.push(record.path);
      }
    }
  }

  const lsFilesResult = runGit(gitPath, candidateReal, ['ls-files', '-z']);
  if (lsFilesResult.exit === 0) {
    for (const token of lsFilesResult.stdout.split('\0')) {
      if (token) {
        base.trackedFiles.add(token);
      }
    }
  }

  const refsResult = runGit(gitPath, candidateReal, [
    'for-each-ref',
    '--format=%(refname)\t%(objectname)',
  ]);
  const refNames: string[] = [];
  if (refsResult.exit === 0) {
    for (const line of refsResult.stdout.split('\n')) {
      const refName = line.split('\t')[0]?.trim();
      if (refName) {
        refNames.push(refName);
      }
    }
  }
  const remoteRefs = refNames.filter((ref) => ref.startsWith('refs/remotes/'));

  const isAncestor = (ref: string): boolean =>
    runGit(gitPath, candidateReal, ['merge-base', '--is-ancestor', head, ref]).exit === 0;

  // Check the primary base refs first (at most four refs), instead of
  // spawning a subprocess per remote ref.
  const primaryRefs = ['origin/main', 'main', 'origin/master', 'master'];
  const existingPrimaryRefs: string[] = [];
  let mergedIntoPrimary = false;
  let headOnRemote = false;
  for (const name of primaryRefs) {
    const verify = runGit(gitPath, candidateReal, ['rev-parse', '--verify', `${name}^{commit}`]);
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
    const containsResult = runGit(gitPath, candidateReal, [
      'for-each-ref',
      '--contains',
      head,
      '--format=%(refname)',
      'refs/remotes',
    ]);
    headOnRemote =
      containsResult.exit === 0 &&
      containsResult.stdout.split('\n').some((line) => line.trim().length > 0);
  }
  base.headOnRemote = headOnRemote;
  base.mergedIntoRemote = base.headOnRemote;

  let unpushed = 0;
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
    const countResult = runGit(gitPath, candidateReal, countArgs);
    if (countResult.exit === 0) {
      const parsed = Number.parseInt(countResult.stdout.trim(), 10);
      unpushed = Number.isFinite(parsed) ? parsed : 0;
    }
  }
  base.unpushedCommits = unpushed;
  base.ok = true;
  return base;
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
    const output = execFileSync('du', ['-sk', dirPath], {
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
        const regenerable =
          current.regenerableAncestor || ctx.regenerableDirs.has(entry.name.toLowerCase());
        if (regenerable && !current.regenerableAncestor) {
          // Regenerable caches never contain non-regenerable assets to
          // preserve, so measure size quickly instead of recursing
          // file-by-file (millions of lstatSync calls in node_modules).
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
        relative.split('/').some((segment) => ctx.regenerableDirs.has(segment.toLowerCase()));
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

function preservedBytesFor(stats: ScanStats, candidateReal: string): number {
  // Recompute from the preserved list only when a git inspection was available;
  // scanCandidateFiles already filters tracked-clean assets out of that list.
  void candidateReal;
  if (stats.preservedAssets.length === 0) {
    return 0;
  }
  let total = 0;
  for (const relative of stats.preservedAssets) {
    try {
      total += lstatSync(path.join(candidateReal, relative)).size;
    } catch {
      // Asset disappeared during scan; ignore its bytes.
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
    ok: false,
    isMain: gitEntryIsDirectory,
    isLinkedWorktree: false,
    branch: null,
    dirty: false,
    uncommittedChanges: [],
    stagedFiles: [],
    ignoredPaths: [],
    trackedFiles: new Set<string>(),
    modifiedTrackedFiles: new Set<string>(),
    unpushedCommits: 0,
    headOnRemote: false,
    mergedIntoRemote: false,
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
  const active = !candidate.symlinkEscapes && isActiveCandidate(candidate.realPath, ctx);
  const preservedAssets = git.ok ? stats.preservedAssets : [];
  const nonRegenerableBytes = stats.allNonRegenerableBytes;
  const preservedBytes = git.ok ? preservedBytesFor(stats, candidate.realPath) : 0;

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
  } else if (active) {
    classification = 'skip-active';
    reasons.push('active-cwd');
  } else if (ctx.minAgeHours > 0 && ageHours < ctx.minAgeHours) {
    classification = 'skip-recent';
    reasons.push('recent-worktree');
  } else if (git.unpushedCommits > 0 || git.dirty || preservedAssets.length > 0) {
    classification = 'removable-after-backup';
    if (git.unpushedCommits > 0) {
      reasons.push('unpushed-commits');
    }
    if (git.dirty) {
      reasons.push('uncommitted-changes');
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
    results: entries,
    entries,
    worktrees: entries,
    items: entries,
    summary,
    removedCount,
    backupCount,
  };
}

export function scanManagedWorktrees(options: ScanManagedWorktreesOptions): WorktreeCleanupReport {
  const { ctx, entries } = inspectAllCandidates(options);
  return buildReport(true, ctx, entries);
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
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
  try {
    mkdirSync(path.join(backupDir, 'preserved'), { recursive: true });
    const files: WorktreeBackupManifestFile[] = [];
    const recordFile = (relativeToBackup: string, kind: string, source?: string): void => {
      const fullPath = path.join(backupDir, relativeToBackup);
      const bytes = statSync(fullPath).size;
      files.push({
        path: toSlashes(relativeToBackup),
        sha256: sha256File(fullPath),
        bytes,
        kind,
        ...(source ? { source } : {}),
      });
    };

    if (entry.unpushedCommits > 0) {
      const bundlePath = path.join(backupDir, 'repo.bundle');
      const bundleResult = spawnSync(
        gitPath,
        ['-C', entry.path, 'bundle', 'create', bundlePath, '--all'],
        {
          encoding: 'utf8',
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
      const diffArgs = entry.head ? ['diff', 'HEAD', '--binary'] : ['diff', '--binary'];
      const diffResult = runGitBuffer(gitPath, entry.path, diffArgs);
      if (diffResult.exit !== 0) {
        throw new Error(`git diff HEAD failed: ${diffResult.stderr.trim() || 'unknown error'}`);
      }
      writeFileSync(path.join(backupDir, 'uncommitted.patch'), diffResult.stdout);
      recordFile('uncommitted.patch', 'patch');
      if (entry.stagedFiles.length > 0) {
        const stagedResult = runGitBuffer(gitPath, entry.path, ['diff', '--cached', '--binary']);
        if (stagedResult.exit !== 0) {
          throw new Error(
            `git diff --cached failed: ${stagedResult.stderr.trim() || 'unknown error'}`,
          );
        }
        writeFileSync(path.join(backupDir, 'staged.patch'), stagedResult.stdout);
        recordFile('staged.patch', 'staged-patch');
      }
    }

    for (const relative of entry.nonRegenerableAssets) {
      const sourcePath = path.join(entry.path, relative);
      const sourceReal = canonicalPath(sourcePath);
      if (!isPathInsideDirectory(sourceReal, canonicalPath(entry.path))) {
        throw new Error(`preserved asset escapes worktree: ${relative}`);
      }
      const destPath = path.join(backupDir, 'preserved', relative);
      mkdirSync(path.dirname(destPath), { recursive: true });
      copyFileSync(sourceReal, destPath);
      recordFile(path.join('preserved', relative), 'preserved-asset', relative);
    }

    const manifest: WorktreeBackupManifest = {
      version: 1,
      worktree: entry.path,
      createdAt: new Date(ctx.nowMs).toISOString(),
      head: entry.head,
      branch: entry.branch ?? null,
      files,
      entries: files,
    };
    const manifestPath = path.join(backupDir, 'manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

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
  return { ok: true };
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

function removeWorktreeEntry(
  entry: WorktreeCleanupEntry,
  ctx: ResolvedCleanupContext,
): { removed: boolean; error?: string } {
  const targetPath = entry.path;
  if (!existsSync(targetPath)) {
    return { removed: true };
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
    const forced = runGit(ctx.gitPath, mainRepo, ['worktree', 'remove', '--force', targetPath]);
    if (forced.exit === 0 && !existsSync(targetPath)) {
      return { removed: true };
    }
    if (forced.stderr.trim()) {
      errors.push(forced.stderr.trim());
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

export async function cleanupManagedWorktrees(
  options: CleanupManagedWorktreesOptions,
): Promise<WorktreeCleanupReport> {
  const dryRun = options.dryRun ?? true;
  const { ctx, entries } = inspectAllCandidates(options);
  if (!dryRun) {
    for (const entry of entries) {
      if (entry.classification === 'removable-clean') {
        const removal = removeWorktreeEntry(entry, ctx);
        entry.removed = removal.removed;
        if (!removal.removed) {
          entry.error = removal.error;
          entry.reasons.push('remove-failed');
          if (removal.error) {
            entry.reasons.push(removal.error);
          }
        }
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
        const removal = removeWorktreeEntry(entry, ctx);
        entry.removed = removal.removed;
        if (!removal.removed) {
          entry.error = removal.error;
          entry.reasons.push('remove-failed');
          if (removal.error) {
            entry.reasons.push(removal.error);
          }
        }
      }
    }
  }
  return buildReport(dryRun, ctx, entries);
}
