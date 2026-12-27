import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os';
import path from 'node:path';

export type CodingAgentId = 'claude' | 'codex' | 'grok' | 'opencode';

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
    homeDir: resolveString(supplied.homeDir, homedir()),
    hostname: resolveString(supplied.hostname, osHostname()),
    platform: resolveString(supplied.platform, osPlatform()),
    arch: resolveString(supplied.arch, osArch()),
    now: resolveNow(supplied.now),
    customExists: supplied.exists !== undefined,
    customIsNonEmptyFile: supplied.isNonEmptyFile !== undefined,
    customReadJsonKeysOnly: supplied.readJsonKeysOnly !== undefined,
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

  // codex: PATH; signed in when ~/.codex/auth.json exists and is non-empty.
  const codexBinary = safeWhich(resolved, 'codex');
  const codexSigned = isSignedJsonFile(resolved, path.join(home, '.codex', 'auth.json'));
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

  // opencode: PATH or ~/.opencode/bin/opencode; signed in when an auth file
  // is non-empty or the config directory exists.
  const opencodeAuth = path.join(home, '.local', 'share', 'opencode', 'auth.json');
  const opencodeConfigDir = path.join(home, '.config', 'opencode');
  const opencodeFallback = path.join(home, '.opencode', 'bin', 'opencode');
  const opencodeBinary =
    safeWhich(resolved, 'opencode') ??
    (safeExists(resolved, opencodeFallback) ? opencodeFallback : null);
  const opencodeSigned =
    isSignedJsonFile(resolved, opencodeAuth) || safeExists(resolved, opencodeConfigDir);
  agents.push(
    buildAgent({
      id: 'opencode',
      displayName: 'OpenCode',
      binaryPath: opencodeBinary,
      signedIn: opencodeSigned,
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
