import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os';
import path from 'node:path';

export type CodingAgentId = 'claude' | 'codex' | 'grok' | 'opencode' | 'cursor' | 'antigravity';

export type AgentAuthSource = 'local-subscription' | 'local-cli' | 'none';

export interface DiscoveredAgent {
  id: CodingAgentId;
  displayName: string;
  installed: boolean;
  signedIn: boolean;
  authSource: AgentAuthSource;
  binaryPath: string | null;
  version: string | null;
  canDelegate: boolean;
}

export interface AgentDiscoveryReport {
  detectedAt: string;
  hostname: string;
  platform: string;
  arch: string;
  agents: DiscoveredAgent[];
}

export interface AgentProbeDeps {
  which: (command: string) => string | null | undefined;
  exists: (targetPath: string) => boolean;
  isNonEmptyFile: (targetPath: string) => boolean;
  readJsonKeysOnly: (targetPath: string) => string[] | Record<string, unknown> | null | undefined;
  runVersion: (binaryPath: string) => string | null | undefined;
  /**
   * Cursor signed-in probe: run the detected `cursor-agent` binary and
   * return its `status --format json` output (raw stdout string or parsed
   * JSON). Only the `isAuthenticated` boolean is consulted; no other field
   * is ever copied into a report.
   */
  runCursorStatus?: (binaryPath: string) => unknown;
  /**
   * Antigravity signed-in probe: true when the macOS keychain holds an item
   * for the given service/account. Only existence is consulted — the real
   * probe never requests or captures the credential value (no `-w`/`-g`).
   */
  keychainItemExists?: (service: string, account: string) => boolean;
  isExecutable?: (targetPath: string) => boolean;
  realpath?: (targetPath: string) => string | null | undefined;
  homeDir: string | (() => string);
  hostname: string | (() => string);
  platform: string | (() => string);
  arch: string | (() => string);
  now: string | Date | number | (() => string | Date | number);
}

const SECRET_PATTERNS: readonly string[] = [
  'ghp_',
  'gho_',
  'xoxb-',
  'bearer ',
  '-----begin',
  'refresh_token',
  'access_token',
  'api_key',
  'apikey',
  'password',
  'secret',
];

// Real sk- tokens are long and are not preceded by a word character, so
// ordinary hostnames such as desk-mac or task-runner (which merely contain
// the substring "sk-") do not false-positive.
const SK_SECRET_PATTERN = /(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertNoSecretsInReport(report: unknown): void {
  let serialized: string;
  try {
    const text = JSON.stringify(report);
    if (text === undefined) {
      throw new Error('Report is not JSON-serializable');
    }
    serialized = text;
  } catch {
    // Fail closed: never fall back to String(report), which would turn a
    // circular/object value into "[object Object]" and skip the scan.
    throw new Error('Report contains a forbidden secret pattern: unserializable report');
  }
  // Also scan nodeName, the top-level hostname, platform, and arch
  // explicitly: pairing and heartbeat payloads may carry them outside the
  // agents array that a caller passes here, and they must not smuggle a
  // token past the scan.
  const extraFields: string[] = [];
  const collectIdentityFields = (value: unknown): void => {
    if (!isPlainRecord(value)) {
      return;
    }
    for (const key of ['nodeName', 'hostname', 'platform', 'arch']) {
      const field = value[key];
      if (typeof field === 'string' && field !== '') {
        extraFields.push(field);
      }
    }
    if (isPlainRecord(value.report)) {
      collectIdentityFields(value.report);
    }
  };
  collectIdentityFields(report);
  const haystacks = [serialized, ...extraFields];
  for (const haystack of haystacks) {
    if (SK_SECRET_PATTERN.test(haystack)) {
      // Never echo the matched content: the error message names only the
      // pattern category so a leaked value cannot be exfiltrated via logs.
      throw new Error('Report contains a forbidden secret pattern: sk-');
    }
  }
  const haystack = haystacks.join('\n').toLowerCase();
  for (const pattern of SECRET_PATTERNS) {
    if (haystack.includes(pattern)) {
      throw new Error(`Report contains a forbidden secret pattern: ${pattern}`);
    }
  }
}

function defaultWhich(command: string): string | null {
  const pathEnv = process.env.PATH ?? '';
  const candidates = process.platform === 'win32' ? [command, `${command}.exe`] : [command];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.trim() === '') {
      continue;
    }
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        accessSync(full, constants.X_OK);
        return full;
      } catch {
        if (process.platform === 'win32' && existsSync(full)) {
          return full;
        }
      }
    }
  }
  return null;
}

function defaultExists(targetPath: string): boolean {
  try {
    return existsSync(targetPath);
  } catch {
    return false;
  }
}

function defaultIsNonEmptyFile(targetPath: string): boolean {
  try {
    const stat = statSync(targetPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Returns only the top-level key names of a JSON object file. Values are
 * parsed transiently and immediately discarded; callers must never receive
 * or log any value (in particular credential/token strings).
 */
function defaultReadJsonKeysOnly(targetPath: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(targetPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return Object.keys(parsed as Record<string, unknown>);
  } catch {
    return null;
  }
}

function firstNonEmptyLine(text: string | undefined): string | null {
  if (text === undefined || text.trim() === '') {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '') {
      return trimmed;
    }
  }
  return null;
}

function defaultRunVersion(binaryPath: string): string | null {
  try {
    const out = execFileSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return firstNonEmptyLine(out);
  } catch (error) {
    // Some CLIs print their version to stderr and exit non-zero for
    // --version; surface whichever stream carried a first line.
    if (typeof error === 'object' && error !== null) {
      const record = error as Record<string, unknown>;
      const stdout = typeof record.stdout === 'string' ? record.stdout : undefined;
      const stderr = typeof record.stderr === 'string' ? record.stderr : undefined;
      return firstNonEmptyLine(stdout) ?? firstNonEmptyLine(stderr);
    }
    return null;
  }
}

function defaultIsExecutable(targetPath: string): boolean {
  try {
    accessSync(targetPath, constants.X_OK);
    return true;
  } catch {
    return process.platform === 'win32' && existsSync(targetPath);
  }
}

function defaultRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function defaultRunCursorStatus(binaryPath: string): string | null {
  try {
    return execFileSync(binaryPath, ['status', '--format', 'json'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

/**
 * Existence-only keychain check for Antigravity's login item (service
 * `gemini`, account `antigravity`). The `security` invocation deliberately
 * omits `-w`/`-g` and ignores all stdio, so no secret is ever printed or
 * captured; exit 0 (item present) is the only signal read.
 */
function defaultKeychainItemExists(): boolean {
  try {
    execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'],
      { stdio: 'ignore', timeout: 3000 },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Signed-in verdict from `cursor-agent status --format json`: true only
 * when `isAuthenticated` is exactly `true`. Any other shape (non-JSON,
 * missing field, string "true", boolean false) is false. No other output
 * field is read into the report.
 */
function parseCursorStatus(raw: unknown): boolean {
  if (raw === true) {
    return true;
  }
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.trim() === '') {
      return false;
    }
    try {
      value = JSON.parse(raw);
    } catch {
      return false;
    }
  }
  if (!isPlainRecord(value)) {
    return false;
  }
  return value.isAuthenticated === true;
}

function resolveString(value: string | (() => string) | undefined, fallback: string): string {
  try {
    const resolved = typeof value === 'function' ? value() : value;
    if (typeof resolved === 'string' && resolved.trim() !== '') {
      return resolved;
    }
  } catch {
    // Fall through to the default.
  }
  return fallback;
}

function resolveNow(value: AgentProbeDeps['now'] | undefined): string {
  try {
    const resolved = typeof value === 'function' ? value() : value;
    if (resolved instanceof Date && !Number.isNaN(resolved.getTime())) {
      return resolved.toISOString();
    }
    if (typeof resolved === 'number' && Number.isFinite(resolved)) {
      return new Date(resolved).toISOString();
    }
    if (typeof resolved === 'string' && resolved.trim() !== '') {
      const parsed = Date.parse(resolved);
      return Number.isNaN(parsed) ? resolved : new Date(parsed).toISOString();
    }
  } catch {
    // Fall through to the current time.
  }
  return new Date().toISOString();
}

function normalizeKeys(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string');
  }
  if (value instanceof Set) {
    return [...value].filter((entry): entry is string => typeof entry === 'string');
  }
  if (typeof value === 'object' && value !== null) {
    return Object.keys(value);
  }
  return [];
}

interface ResolvedDeps {
  which: AgentProbeDeps['which'];
  exists: AgentProbeDeps['exists'];
  isNonEmptyFile: AgentProbeDeps['isNonEmptyFile'];
  readJsonKeysOnly: AgentProbeDeps['readJsonKeysOnly'];
  runVersion: AgentProbeDeps['runVersion'];
  runCursorStatus: AgentProbeDeps['runCursorStatus'];
  keychainItemExists: AgentProbeDeps['keychainItemExists'];
  isExecutable: (targetPath: string) => boolean;
  realpath: (targetPath: string) => string | null | undefined;
  homeDir: string;
  hostname: string;
  platform: string;
  arch: string;
  now: string;
  // Whether the caller supplied each probe. When only `exists` is supplied
  // (a common fake-filesystem shape), existence alone is the caller's
  // signed-in signal; when the size probe is supplied, it stays authoritative
  // so empty files are never mistaken for sign-ins.
  customExists: boolean;
  customIsNonEmptyFile: boolean;
  customReadJsonKeysOnly: boolean;
  customIsExecutable: boolean;
  customRealpath: boolean;
  customRunCursorStatus: boolean;
  customKeychainItemExists: boolean;
  // Whether any system probe (as opposed to identity metadata such as
  // homeDir/hostname) was injected. Used to decide whether the real
  // `cursor-agent status` / `/usr/bin/security` commands may run: injected
  // probes mean a hermetic caller that must never shell out unexpectedly.
  hasCustomProbes: boolean;
}

function resolveDeps(deps?: Partial<AgentProbeDeps>): ResolvedDeps {
  const supplied: Partial<AgentProbeDeps> = deps ?? {};
  const pick = <K extends keyof AgentProbeDeps>(
    key: K,
    fallback: AgentProbeDeps[K],
  ): AgentProbeDeps[K] =>
    supplied[key] !== undefined ? (supplied[key] as AgentProbeDeps[K]) : fallback;
  return {
    which: pick('which', defaultWhich),
    exists: pick('exists', defaultExists),
    isNonEmptyFile: pick('isNonEmptyFile', defaultIsNonEmptyFile),
    readJsonKeysOnly: pick('readJsonKeysOnly', defaultReadJsonKeysOnly),
    runVersion: pick('runVersion', defaultRunVersion),
    runCursorStatus: supplied.runCursorStatus,
    keychainItemExists: supplied.keychainItemExists,
    isExecutable: supplied.isExecutable !== undefined ? supplied.isExecutable : defaultIsExecutable,
    realpath: supplied.realpath !== undefined ? supplied.realpath : defaultRealpath,
    homeDir: resolveString(supplied.homeDir, homedir()),
    hostname: resolveString(supplied.hostname, osHostname()),
    platform: resolveString(supplied.platform, osPlatform()),
    arch: resolveString(supplied.arch, osArch()),
    now: resolveNow(supplied.now),
    customExists: supplied.exists !== undefined,
    customIsNonEmptyFile: supplied.isNonEmptyFile !== undefined,
    customReadJsonKeysOnly: supplied.readJsonKeysOnly !== undefined,
    customIsExecutable: supplied.isExecutable !== undefined,
    customRealpath: supplied.realpath !== undefined,
    customRunCursorStatus: supplied.runCursorStatus !== undefined,
    customKeychainItemExists: supplied.keychainItemExists !== undefined,
    hasCustomProbes: [
      supplied.which,
      supplied.exists,
      supplied.isNonEmptyFile,
      supplied.readJsonKeysOnly,
      supplied.runVersion,
      supplied.keychainItemExists,
      supplied.isExecutable,
      supplied.realpath,
    ].some((probe) => probe !== undefined),
  };
}

function safeWhich(deps: ResolvedDeps, command: string): string | null {
  try {
    const found = deps.which(command);
    return typeof found === 'string' && found.trim() !== '' ? found : null;
  } catch {
    return null;
  }
}

function safeExists(deps: ResolvedDeps, targetPath: string): boolean {
  try {
    return deps.exists(targetPath) === true;
  } catch {
    return false;
  }
}

function safeIsNonEmptyFile(deps: ResolvedDeps, targetPath: string): boolean {
  try {
    return deps.isNonEmptyFile(targetPath) === true;
  } catch {
    return false;
  }
}

function safeJsonKeys(deps: ResolvedDeps, targetPath: string): string[] {
  try {
    return normalizeKeys(deps.readJsonKeysOnly(targetPath));
  } catch {
    return [];
  }
}

/**
 * Signed-in check for a credential/config file using only presence, size,
 * and top-level key names. Secret values are never read into the report.
 */
function isSignedJsonFile(deps: ResolvedDeps, targetPath: string): boolean {
  if (safeIsNonEmptyFile(deps, targetPath)) {
    return true;
  }
  if (safeJsonKeys(deps, targetPath).length > 0) {
    return true;
  }
  if (!safeExists(deps, targetPath)) {
    return false;
  }
  return deps.customExists && !deps.customIsNonEmptyFile && !deps.customReadJsonKeysOnly;
}

/**
 * Signed-in check for OpenCode/Codex auth files: only a JSON object with at
 * least one top-level key counts. Empty files, `{}`, JSON arrays and invalid
 * JSON all yield no keys and are not signed in — file size alone never
 * counts. The sole exception preserves the established fake-FS shape: a
 * caller that supplies only the `exists` probe (neither size nor keys) keeps
 * existence as its signed-in signal. Only key names are inspected; values
 * are parsed transiently by the keys probe and never enter the report.
 */
function isSignedAuthJsonFile(deps: ResolvedDeps, targetPath: string): boolean {
  if (safeJsonKeys(deps, targetPath).length > 0) {
    return true;
  }
  if (!safeExists(deps, targetPath)) {
    return false;
  }
  return deps.customExists && !deps.customIsNonEmptyFile && !deps.customReadJsonKeysOnly;
}

function safeRunVersion(deps: ResolvedDeps, binaryPath: string): string | null {
  try {
    const raw = deps.runVersion(binaryPath);
    if (typeof raw !== 'string') {
      return null;
    }
    return firstNonEmptyLine(raw);
  } catch {
    return null;
  }
}

/**
 * Fallback binaries must be executable, not merely present. When a caller
 * injects only the `exists` fake-FS probe (the established fake shape), a
 * present path is that caller's executable signal; an explicitly injected
 * `isExecutable` probe stays authoritative, and the real default checks
 * X_OK.
 */
function safeIsExecutableFallback(deps: ResolvedDeps, targetPath: string): boolean {
  try {
    if (deps.customIsExecutable) {
      return deps.isExecutable(targetPath) === true;
    }
    if (deps.customExists) {
      return safeExists(deps, targetPath);
    }
    return deps.isExecutable(targetPath) === true;
  } catch {
    return false;
  }
}

function safeRealpath(deps: ResolvedDeps, targetPath: string): string | null {
  try {
    const resolvedPath = deps.realpath(targetPath);
    return typeof resolvedPath === 'string' && resolvedPath.trim() !== '' ? resolvedPath : null;
  } catch {
    return null;
  }
}

/**
 * True when a resolved real path is the Cursor agent CLI: its basename is
 * `cursor-agent`, or it lies under a `cursor-agent` directory (e.g.
 * `~/.local/share/cursor-agent/versions/<ver>/cursor-agent`). A Grok
 * `agent` resolving to a Grok binary never satisfies this.
 */
function isCursorRealPath(realPath: string): boolean {
  const segments = realPath.split(/[\\/]+/).filter((segment) => segment !== '');
  if (segments.length === 0) {
    return false;
  }
  const basename = segments[segments.length - 1];
  if (basename === 'cursor-agent' || basename === 'cursor-agent.exe') {
    return true;
  }
  return segments.slice(0, -1).includes('cursor-agent');
}

/**
 * Cursor signed-in check via `cursor-agent status --format json`. The real
 * command runs only with the default (real) probes or when `runCursorStatus`
 * is explicitly injected; injected probes without it never shell out.
 */
function safeCursorSignedIn(deps: ResolvedDeps, binaryPath: string | null): boolean {
  if (binaryPath === null) {
    return false;
  }
  if (deps.customRunCursorStatus) {
    try {
      return parseCursorStatus(deps.runCursorStatus?.(binaryPath));
    } catch {
      return false;
    }
  }
  if (deps.hasCustomProbes) {
    return false;
  }
  try {
    return parseCursorStatus(defaultRunCursorStatus(binaryPath));
  } catch {
    return false;
  }
}

/**
 * Antigravity signed-in check, without reading any credential value:
 * either `~/.gemini/google_accounts.json` lists an `active` top-level key
 * (key names only, via `readJsonKeysOnly`), or — on darwin — the keychain
 * holds the Antigravity login item (existence only). The real `security`
 * command runs only with the default (real) probes on darwin, or when
 * `keychainItemExists` is explicitly injected; injected probes without it
 * never shell out. Any error means not signed in. No Antigravity prompt or
 * service-contacting command (`usage`, `models`, …) is ever run here.
 */
function safeAntigravitySignedIn(deps: ResolvedDeps, googleAccountsPath: string): boolean {
  if (safeJsonKeys(deps, googleAccountsPath).includes('active')) {
    return true;
  }
  if (deps.customKeychainItemExists) {
    try {
      return deps.keychainItemExists?.('gemini', 'antigravity') === true;
    } catch {
      return false;
    }
  }
  if (deps.hasCustomProbes || deps.platform !== 'darwin') {
    return false;
  }
  try {
    return defaultKeychainItemExists() === true;
  } catch {
    return false;
  }
}

function buildAgent(args: {
  id: CodingAgentId;
  displayName: string;
  binaryPath: string | null;
  signedIn: boolean;
  deps: ResolvedDeps;
}): DiscoveredAgent {
  const installed = args.binaryPath !== null;
  const signedIn = args.signedIn;
  const authSource: AgentAuthSource = signedIn
    ? 'local-subscription'
    : installed
      ? 'local-cli'
      : 'none';
  return {
    id: args.id,
    displayName: args.displayName,
    installed,
    signedIn,
    authSource,
    binaryPath: args.binaryPath,
    version:
      installed && args.binaryPath !== null ? safeRunVersion(args.deps, args.binaryPath) : null,
    canDelegate: installed && signedIn,
  };
}

export function detectLocalAgents(deps?: Partial<AgentProbeDeps>): AgentDiscoveryReport {
  const resolved = resolveDeps(deps);
  const home = resolved.homeDir;
  const agents: DiscoveredAgent[] = [];

  // claude: PATH or ~/.local/bin/claude; signed in when a credentials or
  // config file exists and is non-empty (presence/size/keys only).
  const claudeHome = path.join(home, '.claude');
  const claudeBinary =
    safeWhich(resolved, 'claude') ??
    (safeExists(resolved, path.join(home, '.local', 'bin', 'claude'))
      ? path.join(home, '.local', 'bin', 'claude')
      : null);
  const claudeSigned =
    isSignedJsonFile(resolved, path.join(claudeHome, '.credentials.json')) ||
    isSignedJsonFile(resolved, path.join(home, '.claude.json'));
  agents.push(
    buildAgent({
      id: 'claude',
      displayName: 'Claude',
      binaryPath: claudeBinary,
      signedIn: claudeSigned,
      deps: resolved,
    }),
  );

  // codex: PATH; signed in when ~/.codex/auth.json is a JSON object with at
  // least one top-level key.
  const codexBinary = safeWhich(resolved, 'codex');
  const codexSigned = isSignedAuthJsonFile(resolved, path.join(home, '.codex', 'auth.json'));
  agents.push(
    buildAgent({
      id: 'codex',
      displayName: 'Codex',
      binaryPath: codexBinary,
      signedIn: codexSigned,
      deps: resolved,
    }),
  );

  // grok: PATH; signed in when ~/.grok has config/session state.
  const grokDir = path.join(home, '.grok');
  const grokConfig = path.join(grokDir, 'config.json');
  const grokSessions = path.join(grokDir, 'sessions');
  const grokBinary = safeWhich(resolved, 'grok');
  const grokSigned =
    isSignedJsonFile(resolved, grokConfig) ||
    safeExists(resolved, grokSessions) ||
    (safeExists(resolved, grokDir) && safeExists(resolved, grokConfig));
  agents.push(
    buildAgent({
      id: 'grok',
      displayName: 'Grok',
      binaryPath: grokBinary,
      signedIn: grokSigned,
      deps: resolved,
    }),
  );

  // opencode: PATH or ~/.opencode/bin/opencode; signed in only when the auth
  // file is a JSON object with at least one top-level key. The config
  // directory alone means installed but not signed in.
  const opencodeAuth = path.join(home, '.local', 'share', 'opencode', 'auth.json');
  const opencodeFallback = path.join(home, '.opencode', 'bin', 'opencode');
  const opencodeBinary =
    safeWhich(resolved, 'opencode') ??
    (safeExists(resolved, opencodeFallback) ? opencodeFallback : null);
  const opencodeSigned = isSignedAuthJsonFile(resolved, opencodeAuth);
  agents.push(
    buildAgent({
      id: 'opencode',
      displayName: 'OpenCode',
      binaryPath: opencodeBinary,
      signedIn: opencodeSigned,
      deps: resolved,
    }),
  );

  // cursor: `cursor-agent` on PATH, else ~/.local/bin/cursor-agent when
  // executable, else an `agent` command only when its real path provably
  // resolves to cursor-agent. A bare `agent` may be Grok (e.g.
  // ~/.grok/bin/agent ahead of ~/.local/bin on PATH) and must never count
  // as Cursor; the Cursor editor app (Cursor.app / its bundled commands)
  // is never the agent CLI and is never consulted here. Signed in only
  // when `cursor-agent status` reports isAuthenticated === true (login
  // lives in the macOS keychain; no credential file is checked).
  const cursorLocalBin = path.join(home, '.local', 'bin', 'cursor-agent');
  const cursorAgentLocalBin = path.join(home, '.local', 'bin', 'agent');
  let cursorBinary = safeWhich(resolved, 'cursor-agent');
  if (cursorBinary === null && safeIsExecutableFallback(resolved, cursorLocalBin)) {
    cursorBinary = cursorLocalBin;
  }
  if (cursorBinary === null) {
    const agentCandidates: string[] = [];
    const agentOnPath = safeWhich(resolved, 'agent');
    if (agentOnPath !== null) {
      agentCandidates.push(agentOnPath);
    }
    if (safeIsExecutableFallback(resolved, cursorAgentLocalBin)) {
      agentCandidates.push(cursorAgentLocalBin);
    }
    for (const candidate of agentCandidates) {
      const realPath = safeRealpath(resolved, candidate);
      if (realPath !== null && isCursorRealPath(realPath)) {
        cursorBinary = candidate;
        break;
      }
    }
  }
  const cursorSigned = safeCursorSignedIn(resolved, cursorBinary);
  agents.push(
    buildAgent({
      id: 'cursor',
      displayName: 'Cursor',
      binaryPath: cursorBinary,
      signedIn: cursorSigned,
      deps: resolved,
    }),
  );

  // antigravity: `agy` on PATH, else ~/.local/bin/agy when executable, else
  // ~/.gemini/bin/agy when executable (~/.gemini/bin is not necessarily on
  // PATH). The Antigravity IDE app (/Applications/Antigravity.app and any
  // bundled binaries) is never consulted: the IDE alone does not make the
  // CLI installed. Signed in when the macOS keychain holds the Antigravity
  // login item (existence only) or ~/.gemini/google_accounts.json has an
  // `active` top-level key (key names only). Discovery runs no Antigravity
  // prompt and no service-contacting command; the only binary invocation is
  // the shared `agy --version` probe in buildAgent.
  const antigravityLocalBin = path.join(home, '.local', 'bin', 'agy');
  const antigravityGeminiBin = path.join(home, '.gemini', 'bin', 'agy');
  let antigravityBinary = safeWhich(resolved, 'agy');
  if (antigravityBinary === null && safeIsExecutableFallback(resolved, antigravityLocalBin)) {
    antigravityBinary = antigravityLocalBin;
  }
  if (antigravityBinary === null && safeIsExecutableFallback(resolved, antigravityGeminiBin)) {
    antigravityBinary = antigravityGeminiBin;
  }
  const antigravitySigned = safeAntigravitySignedIn(
    resolved,
    path.join(home, '.gemini', 'google_accounts.json'),
  );
  agents.push(
    buildAgent({
      id: 'antigravity',
      displayName: 'Antigravity',
      binaryPath: antigravityBinary,
      signedIn: antigravitySigned,
      deps: resolved,
    }),
  );

  return {
    detectedAt: resolved.now,
    hostname: resolved.hostname,
    platform: resolved.platform,
    arch: resolved.arch,
    agents,
  };
}
