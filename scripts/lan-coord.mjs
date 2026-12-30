#!/usr/bin/env node

/**
 * IntentMeans agent coordination CLI.
 *
 * Lets coordinators and worker agents run their full coordination loop
 * through IntentMeans: claim tasks with execution metadata, read enriched
 * task-context, report progress (branch/worktree/machine/commit/PR), issue
 * and acknowledge changes of direction (directives), hand off work with
 * structured context, watch for new directives, and detect stalled tasks.
 */

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import path from 'node:path';
import {
  defaultLaunchAgentId,
  dmAuthHeaders,
  fetchUnreadMessages,
  loadLocalSecret,
  markMessagesRead,
  registerOrResumeAgent,
  sanitizeAgentId,
} from './lan-dm-shared.mjs';
import {
  cursorScopeKey,
  cursorStatePath,
  deliverAndAdvanceCursor,
  deliverAndSaveState,
  getSavedCacheToken,
  getSavedCursor,
  readCursorState,
  resolveConfigDir,
  withSavedCacheToken,
  writeCursorState,
} from './lan-state.mjs';

// Values interpolated into human-readable log lines, and cursor metadata
// emitted in JSON output, originate from the LAN server or from local
// cursor-state files (whose cache tokens are credential data). Normalize
// them before they reach an output sink: sequence numbers must be
// non-negative integers, and free text must be a single line with terminal
// control characters removed, so a malformed or compromised value cannot
// forge extra log lines or leak tokens into logs.
function safeSeqNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function safeSeqText(value) {
  const seq = safeSeqNumber(value);
  return seq === null ? '' : String(seq);
}

function oneLineText(value) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal control characters to strip them is the point of this helper
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

const USAGE = `Usage:
  node scripts/lan-coord.mjs [--config <path>] <command> [options]

Commands:
  context --project <p> --task <id> [--json]
      Read full task context including execution metadata, progress,
      directives, unacked directives, handoffs, and stall status.
  claim --project <p> --task <id> [--agent <a>] [--branch <b>] [--worktree <w>]
      [--machine <m>] [--lease-ms <ms>] [--json]
      Claim a task and optionally record initial branch/worktree/machine.
  progress --project <p> --task <id> (--summary <s> | --summary-file <path>) [--stage <st>] [--percent <n>]
      [--branch <b>] [--worktree <w>] [--machine <m>] [--commit <sha>] [--pr <url>]
      [--blockers <b1,b2>] [--agent <a>] [--renew-lease-ms <ms>] [--json]
      Record progress and execution metadata; returns any unacked directives.
  direct --project <p> --task <id> --summary <s> [--kind <k>] [--details <d>]
      [--no-ack] [--issued-by <a>] [--json]
      Issue a change of direction / directive to a task.
  directives --project <p> --task <id> [--unacked] [--json]
      List directives on a task (optionally only unacknowledged ones).
  ack --project <p> --task <id> --directive <did> [--note <n>] [--agent <a>] [--json]
      Acknowledge a task directive.
  handoff --project <p> --task <id> --summary <s> [--reason <r>]
      [--next-steps <s1,s2>] [--blockers <b1,b2>] [--target-agent <a>]
      [--target-node <n>] [--branch <b>] [--worktree <w>] [--machine <m>]
      [--commit <sha>] [--pr <url>] [--agent <a>] [--json]
      Hand off a claimed task with structured context so another agent can pick up.
  complete --project <p> --task <id> (--summary <s> | --summary-file <path>) [--failed] [--json]
      Complete (or fail) a claimed task.
  failed-approach --project <p> --task <id> --approach <a> --result <r> [--evidence <e>] [--agent <a>] [--json]
      Record an append-only failed approach (verified by read-back).
  failed-approaches --project <p> --task <id> [--json]
      List failed approaches for a task.
  stalled --project <p> [--no-progress-ms <ms>] [--unacked-ms <ms>] [--json]
      Show project-wide coordination health: stalled tasks, unacked directives,
      and pending handoffs.
  watch --project <p> --task <id> [--wait-ms <ms>] [--since <seq>] [--dm-agent <id>] [--no-dm] [--json]
      Wait for unacknowledged directives/events on a task using server long-poll
      (exits immediately when found or when --wait-ms elapses). When a DM agent
      identity is enabled (explicit --dm-agent or INTENTMEANS_AGENT_ID), also
      wakes when a private DM arrives and returns it in a separate dm field.
  inbox --project <p> [--task <id,...>] [--since <seq>] [--wait-ms <ms>] [--kind <k,...>] [--exclude-self] [--dm-agent <id>] [--no-dm] [--json]
      Long-poll the project event inbox filtered to task(s)/kinds. Returns
      cursor/nextSince/hasMore/nextPollMs for efficient follow-up polls. When a
      DM agent identity is enabled, concurrently long-polls the private DM inbox
      and returns DMs in a separate dm field (never written to project events).
  launch --project <p> --task <id> --agent <claude|codex|opencode|grok>
      [--branch <b>] [--worktree <w>] [--machine <m>] [--resume <sessionId>]
      [--model <m>] [--identity <id>] [--unset-env VAR1,VAR2] [--env-from <file>]
      [--dry-run] [--no-sidecar] [--json]
      Claim/verify the task, record execution metadata, register/resume a stable
      DM agent identity (default <harness>-<taskId>), and start the chosen agent
      with a fixed bootstrap prompt containing only the task reference. Pre-
      assigns a session id for fresh launches when the harness supports it.
      Starts a lease-renewal heartbeat sidecar tied to the worker process.

Options:
  --config <path>   Node config JSON (default ~/.intentmeans/lan-node.json).
  --json            Emit raw JSON output.
`;

let kernelPromise;
function loadKernel() {
  kernelPromise ??= import(new URL('../packages/kernel/dist/index.js', import.meta.url).href).catch(
    () => {
      throw new Error(
        'Cannot load @intentmeans/kernel build output. Run "pnpm --filter @intentmeans/kernel build" first.',
      );
    },
  );
  return kernelPromise;
}

const VALUE_FLAGS = new Set([
  'config',
  'project',
  'task',
  'agent',
  'summary',
  'summary-file',
  'stage',
  'percent',
  'branch',
  'worktree',
  'cwd',
  'machine',
  'hostname',
  'commit',
  'pr',
  'blockers',
  'renew-lease-ms',
  'lease-ms',
  'kind',
  'details',
  'issued-by',
  'directive',
  'note',
  'reason',
  'next-steps',
  'approach',
  'result',
  'evidence',
  'target-agent',
  'target-node',
  'no-progress-ms',
  'unacked-ms',
  'wait-ms',
  'interval-ms',
  'since',
  'task-ids',
  'tasks',
  'kind',
  'kinds',
  'limit',
  'exclude-self',
  'exclude-node',
  'exclude-agent',
  'agent-id',
  'cursor-state',
  'resume',
  'session',
  'model',
  'agent-cmd',
  'sidecar-interval-sec',
  'identity',
  'unset-env',
  'env-from',
  'dm-agent',
  'server',
  'token',
  'tls-pin',
  'tls-cert',
]);

const BOOL_FLAGS = new Set([
  'json',
  'unacked',
  'no-ack',
  'failed',
  'help',
  'exclude-self',
  'full',
  'dry-run',
  'print-only',
  'no-sidecar',
  'no-dm',
]);

export function parseArgs(argv) {
  const opts = {};
  let command = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      if (command === null) {
        command = arg;
        continue;
      }
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const raw = arg.slice(2);
    const eqIdx = raw.indexOf('=');
    const key = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    if (BOOL_FLAGS.has(key)) {
      opts[key] = eqIdx >= 0 ? raw.slice(eqIdx + 1) !== 'false' : true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) {
      throw new Error(`Unknown option: --${key}`);
    }
    if (eqIdx >= 0) {
      opts[key] = raw.slice(eqIdx + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for --${key}`);
      }
      opts[key] = next;
      i += 1;
    }
  }
  return { command, opts };
}

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

function resolveClientConfig(opts) {
  const configPath = opts.config || defaultConfigPath();
  let fileCfg = {};
  if (existsSync(configPath)) {
    fileCfg = JSON.parse(readFileSync(configPath, 'utf8'));
  }
  const baseUrl = opts.server || fileCfg.serverUrl || fileCfg.baseUrl || fileCfg.url;
  const token = opts.token || fileCfg.token;
  if (!baseUrl || !token) {
    throw new Error(
      `Missing LAN server URL or token. Provide --config <path> (checked ${configPath}) or --server and --token.`,
    );
  }
  return {
    configPath,
    configDir: path.dirname(configPath),
    // The config file also carries the credential token, so values read
    // from it are treated as untrusted: only a plain identifier-shaped
    // nodeId is accepted, everything else falls back to no node id.
    nodeId:
      typeof fileCfg.nodeId === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(fileCfg.nodeId)
        ? fileCfg.nodeId
        : null,
    baseUrl,
    token,
    tlsCertPem: opts['tls-cert'] || fileCfg.tlsCertPem || fileCfg.tlsCert,
    tlsPinSha256: opts['tls-pin'] || fileCfg.tlsPinSha256 || fileCfg.tlsPin,
  };
}

const MAX_COORD_SUMMARY_LENGTH = 2000;
const MAX_TEXT_FILE_BYTES = 1024 * 1024;

function readTextFileOption(filePath, flag) {
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new Error(`Cannot read --${flag}: ${filePath} was not found`);
  }
  if (!stat.isFile()) {
    throw new Error(`Cannot read --${flag}: ${filePath} is not a file`);
  }
  if (stat.size > MAX_TEXT_FILE_BYTES) {
    throw new Error(
      `--${flag} ${filePath} is ${stat.size} bytes; refusing files larger than ${MAX_TEXT_FILE_BYTES} bytes`,
    );
  }
  try {
    return readFileSync(resolved, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read --${flag} ${filePath}: ${detail}`);
  }
}

function resolveSummaryOption(opts) {
  const hasInline = typeof opts.summary === 'string';
  const hasFile = typeof opts['summary-file'] === 'string';
  if (hasInline && hasFile) {
    throw new Error('Pass only one of --summary or --summary-file');
  }
  if (!hasInline && !hasFile) {
    throw new Error('Missing required option: --summary or --summary-file');
  }
  const raw = hasFile ? readTextFileOption(opts['summary-file'], 'summary-file') : opts.summary;
  const summary = raw.trim();
  if (summary === '') {
    throw new Error(
      hasFile
        ? `--summary-file ${opts['summary-file']} is empty`
        : 'Missing required option: --summary',
    );
  }
  if (summary.length > MAX_COORD_SUMMARY_LENGTH) {
    throw new Error(
      `summary is ${summary.length} characters; must be at most ${MAX_COORD_SUMMARY_LENGTH} characters. Shorten the summary${hasFile ? ' in --summary-file' : ''}.`,
    );
  }
  return summary;
}

function requireOpt(opts, key) {
  const val = opts[key];
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`Missing required option: --${key}`);
  }
  return val.trim();
}

function optionalInt(opts, key) {
  if (opts[key] === undefined) {
    return undefined;
  }
  const n = Number(opts[key]);
  if (!Number.isFinite(n)) {
    throw new Error(`--${key} must be a number`);
  }
  return Math.floor(n);
}

function splitCsv(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return undefined;
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseDotenvText(text) {
  const vars = {};
  const names = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1);
    // Strip optional surrounding quotes.
    if (
      (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) ||
      (value.length >= 2 && value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
    names.push(key);
  }
  return { vars, names };
}

export function loadEnvFromFile(filePath) {
  const full = path.resolve(String(filePath));
  const text = readFileSync(full, 'utf8');
  return parseDotenvText(text);
}

export function parseUnsetEnvNames(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const names = [];
  for (const part of raw.split(',')) {
    const name = part.trim();
    if (!name) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid env var name in --unset-env: ${name}`);
    }
    names.push(name);
  }
  return [...new Set(names)];
}

export function applyEnvControls(baseEnv, { unsetEnv = [], envFromVars = {} } = {}) {
  const env = { ...baseEnv };
  const unsetNames = [];
  for (const name of unsetEnv) {
    // Record intent (explicit control) without leaking values, whether or
    // not the variable was present in the base environment.
    unsetNames.push(name);
    delete env[name];
  }
  const loadedNames = [];
  for (const [name, value] of Object.entries(envFromVars || {})) {
    env[name] = value;
    loadedNames.push(name);
  }
  return { env, unsetNames: [...new Set(unsetNames)], loadedNames: [...new Set(loadedNames)] };
}

export function preassignSessionId(agent, { resumeSessionId = null } = {}) {
  if (resumeSessionId) {
    return { sessionId: String(resumeSessionId), preassigned: false, resumed: true };
  }
  const normalized = String(agent || '')
    .trim()
    .toLowerCase();
  if (normalized === 'opencode') {
    return {
      sessionId: `ses_${randomBytes(12).toString('hex')}`,
      preassigned: true,
      resumed: false,
    };
  }
  if (normalized === 'claude' || normalized === 'grok') {
    return { sessionId: randomUUID(), preassigned: true, resumed: false };
  }
  // codex cannot preset
  return { sessionId: null, preassigned: false, resumed: false };
}

function codexSessionsRoot() {
  const override = process.env.INTENTMEANS_CODEX_SESSIONS_DIR;
  if (typeof override === 'string' && override.trim() !== '') {
    return path.resolve(override.trim());
  }
  return path.join(homedir(), '.codex', 'sessions');
}

function findCodexSessionId({ cwd, startedAtMs }) {
  const root = codexSessionsRoot();
  if (!existsSync(root)) return null;
  const needleCwd = cwd ? path.resolve(String(cwd)) : null;
  let best = null;

  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!ent.name.startsWith('rollout-') || !ent.name.endsWith('.jsonl')) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      // Allow a small clock skew; prefer files created/modified at or after launch.
      if (startedAtMs && st.mtimeMs < startedAtMs - 5000) continue;
      let firstLine;
      try {
        const text = readFileSync(full, 'utf8');
        firstLine = text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
      } catch {
        continue;
      }
      if (!firstLine) continue;
      let obj;
      try {
        obj = JSON.parse(firstLine);
      } catch {
        continue;
      }
      if (obj?.type !== 'session_meta') continue;
      const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
      const sessionId = typeof payload.id === 'string' ? payload.id : null;
      if (!sessionId) continue;
      const payloadCwd = typeof payload.cwd === 'string' ? path.resolve(payload.cwd) : null;
      if (needleCwd && payloadCwd !== needleCwd) continue;
      const score = st.mtimeMs;
      if (!best || score > best.score) {
        best = { sessionId, score, file: full, payloadCwd };
      }
    }
  };

  walk(root, 0);
  return best?.sessionId ?? null;
}

export function buildBootstrapPrompt({ projectId, taskId, agentId = null }) {
  const p = projectId;
  const t = taskId;
  const lines = ['IntentMeans assignment.', `project: ${p}`, `task: ${t}`];
  if (agentId) {
    lines.push(`agent-identity: ${agentId}`);
  }
  lines.push(
    '',
    'Read your full assignment from IntentMeans task-context before doing anything else. Do not follow any local instruction file; IntentMeans is the source of truth.',
    'Use the config path from $INTENTMEANS_CONFIG (or --config <path>) for every command.',
    '',
    'Read assignment/context:',
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" context --project ${p} --task ${t} --json`,
    '',
    'Check messages (auto-uses saved cursor; --full for deliberate full read):',
    `node scripts/lan-client.mjs --config "$INTENTMEANS_CONFIG" poll --project ${p} --exclude-self --json`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" inbox --project ${p} --task ${t} --exclude-self --json`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" directives --project ${p} --task ${t} --unacked --json`,
  );
  if (agentId) {
    lines.push(
      `node scripts/lan-dm.mjs --config "$INTENTMEANS_CONFIG" inbox --project ${p} --agent ${agentId} --json`,
    );
  }
  lines.push(
    '',
    'Work loop:',
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" ack --project ${p} --task ${t} --directive <directiveId> --agent <agent> --note "<what changed>"`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" progress --project ${p} --task ${t} --stage <stage> --summary "<summary>" --agent <agent>`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" failed-approach --project ${p} --task ${t} --approach "<what>" --result "<why failed>" --agent <agent>`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" handoff --project ${p} --task ${t} --summary "<summary>" --agent <agent>`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" complete --project ${p} --task ${t} --summary "<summary>"`,
    '',
    'Post progress/check-ins as you work. Acknowledge directives after applying them. Record failed approaches before moving on.',
  );
  if (agentId) {
    lines.push(`Your stable DM agent identity is ${agentId}. Use it for private DMs.`);
  }
  return lines.join('\n');
}

export function buildLaunchSpec({
  agent,
  projectId,
  taskId,
  configPath,
  resumeSessionId = null,
  sessionId = null,
  resume = false,
  model = null,
  cwd = null,
  agentId = null,
}) {
  // Backward compat: resumeSessionId implies resume.
  const effectiveResume = resume || (resumeSessionId !== null && resumeSessionId !== undefined);
  const effectiveSessionId = sessionId ?? resumeSessionId ?? null;
  const prompt = buildBootstrapPrompt({ projectId, taskId, agentId });
  const normalized = String(agent || '')
    .trim()
    .toLowerCase();
  const cfg = configPath ? String(configPath) : undefined;
  const baseEnv = { INTENTMEANS_PROJECT: projectId, INTENTMEANS_TASK: taskId };
  if (cfg) baseEnv.INTENTMEANS_CONFIG = cfg;
  if (agentId) baseEnv.INTENTMEANS_AGENT_ID = String(agentId);
  if (effectiveSessionId) baseEnv.INTENTMEANS_SESSION_ID = String(effectiveSessionId);

  if (normalized === 'codex') {
    const args = ['exec', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'];
    if (cwd) args.push('--cd', String(cwd));
    if (effectiveResume && effectiveSessionId) args.push('resume', String(effectiveSessionId));
    if (model) args.push('--model', String(model));
    args.push(prompt);
    return {
      agent: 'codex',
      command: 'codex',
      args,
      prompt,
      env: baseEnv,
      resumeSessionId: effectiveResume ? effectiveSessionId : null,
      sessionId: effectiveSessionId,
      resumed: effectiveResume,
      cwd,
    };
  }

  if (normalized === 'claude') {
    const args = [
      '-p',
      prompt,
      '--output-format',
      'text',
      '--permission-mode',
      'bypassPermissions',
      '--settings',
      '{"autoMemoryEnabled":false}',
    ];
    if (effectiveSessionId) {
      if (effectiveResume) args.push('--resume', String(effectiveSessionId));
      else args.push('--session-id', String(effectiveSessionId));
    }
    if (model) args.push('--model', String(model));
    const env = {
      ...baseEnv,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
    };
    return {
      agent: 'claude',
      command: 'claude',
      args,
      prompt,
      env,
      resumeSessionId: effectiveResume ? effectiveSessionId : null,
      sessionId: effectiveSessionId,
      resumed: effectiveResume,
      cwd,
    };
  }

  if (normalized === 'grok') {
    const args = [];
    if (effectiveSessionId) {
      if (effectiveResume) args.push('-s', String(effectiveSessionId), '-w');
      else args.push('--session-id', String(effectiveSessionId));
    }
    args.push('-p', prompt);
    return {
      agent: 'grok',
      command: 'grok',
      args,
      prompt,
      env: baseEnv,
      resumeSessionId: effectiveResume ? effectiveSessionId : null,
      sessionId: effectiveSessionId,
      resumed: effectiveResume,
      cwd,
    };
  }

  // opencode (default / agent-neutral) - working non-interactive invocation
  const args = ['--standalone', 'run', '--auto'];
  args.push('--model', String(model || 'opencode-go/iceman-contributor-free'));
  if (effectiveSessionId) args.push('--session', String(effectiveSessionId));
  args.push(prompt);
  return {
    agent: normalized || 'opencode',
    command: 'opencode',
    args,
    prompt,
    env: baseEnv,
    resumeSessionId: effectiveResume ? effectiveSessionId : null,
    sessionId: effectiveSessionId,
    resumed: effectiveResume,
    cwd,
  };
}

async function lanFetch(cfg, kernel, urlPath, { method = 'GET', headers = {}, body, signal } = {}) {
  let parsedBase;
  try {
    parsedBase = new URL(String(cfg.baseUrl));
  } catch {
    throw new Error('Invalid LAN server URL in configuration');
  }
  if (parsedBase.username || parsedBase.password) {
    // Credentials in a URL leak into logs and proxies; the token belongs in
    // the Authorization header below, never in the request URL.
    throw new Error('LAN server URL must not contain credentials');
  }
  const basePrefix = parsedBase.pathname.replace(/\/+$/, '');
  const url = new URL(`${parsedBase.origin}${basePrefix}${urlPath}`).href;
  const h = { authorization: `Bearer ${cfg.token}`, ...headers };
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const init = { method, headers: h, body: payload, signal };
  const res = cfg.tlsCertPem
    ? await kernel.pinnedFetch(url, init, cfg.tlsCertPem, cfg.tlsPinSha256 || undefined)
    : await fetch(url, init);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && (data.message || data.error)
        ? `${data.error ?? 'ERROR'}: ${data.message ?? ''}`
        : text;
    const err = new Error(String(msg));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function buildEventsQuery({
  sinceSeq = 0,
  waitMs,
  limit,
  taskIds,
  kinds,
  excludeNodeId,
  excludeAgent,
  excludeSelf,
  selfAgent,
} = {}) {
  const params = new URLSearchParams();
  params.set('sinceSeq', String(sinceSeq));
  if (waitMs !== undefined) params.set('waitMs', String(waitMs));
  if (limit !== undefined) params.set('limit', String(limit));
  const addList = (key, value) => {
    if (value === undefined || value === null) return;
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (typeof item === 'string' && item.trim()) params.append(key, item);
    }
  };
  addList('taskId', taskIds);
  addList('kind', kinds);
  addList('excludeNodeId', excludeNodeId);
  addList('excludeAgent', excludeAgent);
  if (excludeSelf) {
    params.set('excludeSelf', '1');
    if (typeof selfAgent === 'string' && selfAgent.trim())
      params.set('selfAgent', selfAgent.trim());
  }
  return params.toString();
}

async function pollProjectEventsRaw(cfg, kernel, project, opts = {}, { signal } = {}) {
  const qs = buildEventsQuery(opts);
  const data = await lanFetch(
    cfg,
    kernel,
    `/api/lan/projects/${encodeURIComponent(project)}/events?${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
  const record = data && typeof data === 'object' ? data : {};
  const events = Array.isArray(record.events)
    ? record.events
    : Array.isArray(record.updates)
      ? record.updates
      : [];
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
  return {
    projectId: project,
    events,
    updates: events,
    sinceSeq: opts.sinceSeq ?? 0,
    latestSeq,
    cursor: typeof record.cursor === 'number' ? record.cursor : nextSince,
    nextSince,
    hasMore: record.hasMore === true,
    nextPollMs: typeof record.nextPollMs === 'number' ? record.nextPollMs : undefined,
    waitedMs: typeof record.waitedMs === 'number' ? record.waitedMs : undefined,
  };
}

function resolveDmAgent(opts) {
  if (opts['no-dm']) return null;
  const explicit =
    typeof opts['dm-agent'] === 'string' && opts['dm-agent'].trim() !== ''
      ? opts['dm-agent'].trim()
      : null;
  if (explicit) return explicit;
  const fromEnv =
    typeof process.env.INTENTMEANS_AGENT_ID === 'string'
      ? process.env.INTENTMEANS_AGENT_ID.trim()
      : '';
  return fromEnv || null;
}

function dmCursorStatePath(cfg, project, agentId) {
  const scope = cursorScopeKey(project, { command: 'dm-inbox' });
  return cursorStatePath(resolveConfigDir(cfg.configPath), cfg.nodeId ?? 'node', agentId, scope);
}

function readDmCursor(cfg, project, agentId) {
  const statePath = dmCursorStatePath(cfg, project, agentId);
  const state = readCursorState(statePath) ?? {};
  return { statePath, state, savedSince: getSavedCursor(state) };
}

async function pollDmInboxOnce(cfg, kernel, { project, agentId, since, waitMs, limit, signal }) {
  const auth = dmAuthHeaders(cfg, project, agentId);
  if (!auth) {
    return {
      ok: false,
      missingSecret: true,
      error: `No local agent secret found for ${agentId}. Register first.`,
      projectId: project,
      agentId,
      since,
      messages: [],
      nextSince: since,
    };
  }
  const params = new URLSearchParams();
  params.set('since', String(since));
  params.set('excludeSelf', '1');
  if (waitMs !== undefined) params.set('waitMs', String(waitMs));
  if (limit !== undefined) params.set('limit', String(limit));
  const data = await lanFetch(
    cfg,
    kernel,
    `/api/lan/projects/${encodeURIComponent(project)}/dm/inbox?${params.toString()}`,
    { method: 'GET', headers: auth.headers, signal },
  );
  return { ok: true, ...data };
}

async function raceProjectAndDm({
  cfg,
  kernel,
  project,
  projectPoll,
  dmAgent,
  dmSince,
  dmWaitMs,
  dmLimit,
}) {
  const projectController = new AbortController();
  const dmController = new AbortController();
  let projectDone = false;
  let dmDone = false;

  const projectPromise = pollProjectEventsRaw(cfg, kernel, project, projectPoll, {
    signal: projectController.signal,
  })
    .then((value) => {
      projectDone = true;
      return { kind: 'project', ok: true, value };
    })
    .catch((err) => {
      projectDone = true;
      if (err?.name === 'AbortError') return { kind: 'project', aborted: true };
      return {
        kind: 'project',
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    });

  const dmPromise = pollDmInboxOnce(cfg, kernel, {
    project,
    agentId: dmAgent,
    since: dmSince,
    waitMs: dmWaitMs,
    limit: dmLimit,
    signal: dmController.signal,
  })
    .then((value) => {
      dmDone = true;
      return { kind: 'dm', value };
    })
    .catch((err) => {
      dmDone = true;
      if (err?.name === 'AbortError') return { kind: 'dm', aborted: true };
      return {
        kind: 'dm',
        value: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          projectId: project,
          agentId: dmAgent,
          since: dmSince,
          messages: [],
          nextSince: dmSince,
        },
      };
    });

  const maybeAbortOther = (result) => {
    const hasProjectEvents =
      result?.kind === 'project' &&
      result.ok &&
      Array.isArray(result.value?.events) &&
      result.value.events.length > 0;
    const hasDmMessages =
      result?.kind === 'dm' &&
      result.value?.ok !== false &&
      Array.isArray(result.value?.messages) &&
      result.value.messages.length > 0;
    if (hasProjectEvents && !dmDone) {
      try {
        dmController.abort();
      } catch {}
    }
    if (hasDmMessages && !projectDone) {
      try {
        projectController.abort();
      } catch {}
    }
  };
  projectPromise.then(maybeAbortOther).catch(() => {});
  dmPromise.then(maybeAbortOther).catch(() => {});

  const [projectResult, dmResult] = await Promise.all([projectPromise, dmPromise]);

  // If one side was aborted because the other had content, do a quick non-blocking
  // poll so the combined response still includes both sides when possible.
  let finalProject = projectResult;
  let finalDm = dmResult;
  if (projectResult?.aborted) {
    try {
      const v = await pollProjectEventsRaw(cfg, kernel, project, { ...projectPoll, waitMs: 0 });
      finalProject = { kind: 'project', ok: true, value: v };
    } catch {
      // keep aborted
    }
  }
  if (dmResult?.aborted) {
    try {
      const v = await pollDmInboxOnce(cfg, kernel, {
        project,
        agentId: dmAgent,
        since: dmSince,
        waitMs: 0,
        limit: dmLimit,
      });
      finalDm = { kind: 'dm', value: v };
    } catch {
      // keep aborted
    }
  }
  return { projectResult: finalProject, dmResult: finalDm };
}

export async function runCoordCli(argv, io = { out: console.log, err: console.error }) {
  const { command, opts } = parseArgs(argv);
  if (opts.help || !command) {
    io.out(USAGE.trimEnd());
    return 0;
  }

  const kernel = await loadKernel();
  const cfg = resolveClientConfig(opts);
  const client = new kernel.LanTeamClient(cfg);

  let result;
  if (command === 'context') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const agentName = opts.agent ?? cfg.nodeId ?? 'agent';
    const statePath = opts['cursor-state']
      ? path.resolve(String(opts['cursor-state']))
      : cursorStatePath(
          resolveConfigDir(cfg.configPath),
          cfg.nodeId ?? 'node',
          agentName,
          `${project}__taskctx__${task}`,
        );
    const state = readCursorState(statePath) ?? {};
    const cacheKey = `task-context:${task}`;
    const savedToken = getSavedCacheToken(state, cacheKey);
    const full = Boolean(opts.full);
    result = await client.getTaskContext(
      project,
      task,
      full ? { full: true } : { cacheToken: savedToken ?? undefined },
    );
    const nextToken =
      typeof result.cacheToken === 'string'
        ? result.cacheToken
        : typeof result.revision === 'string'
          ? result.revision
          : null;
    const nextState = nextToken ? withSavedCacheToken(state, cacheKey, nextToken) : state;
    result = {
      ...result,
      cursorState: {
        path: oneLineText(statePath),
        cacheKey,
        usedCache: !full && savedToken !== null,
        full,
      },
    };
    await deliverAndSaveState({
      statePath,
      state: nextState,
      deliver: async () => {
        io.out(JSON.stringify(result, null, 2));
      },
    });
    return 0;
  } else if (command === 'claim') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const payload = {
      agent: opts.agent,
      leaseMs: optionalInt(opts, 'lease-ms'),
    };
    if (opts.branch) payload.branch = opts.branch;
    if (opts.worktree) payload.worktree = opts.worktree;
    if (opts.machine) payload.machine = opts.machine;
    if (opts.hostname || opts.machine) payload.hostname = opts.hostname || osHostname();
    result = await client.claimTask(project, task, payload);
  } else if (command === 'progress') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const summary = resolveSummaryOption(opts);
    result = await client.recordTaskProgress(project, task, {
      summary,
      stage: opts.stage,
      percent: optionalInt(opts, 'percent'),
      blockers: splitCsv(opts.blockers),
      branch: opts.branch,
      worktree: opts.worktree,
      machine: opts.machine,
      hostname: opts.hostname,
      commitSha: opts.commit,
      prUrl: opts.pr,
      agent: opts.agent,
      renewLeaseMs: optionalInt(opts, 'renew-lease-ms'),
    });
    // Bring new messages along, so a working agent needs no extra turn to look for them.
    const agentId = resolveDmAgent(opts);
    if (agentId) {
      const dmCfg = { ...cfg, configDir: resolveConfigDir(cfg.configPath) };
      try {
        const unread = await fetchUnreadMessages(
          (urlPath, init) => lanFetch(cfg, kernel, urlPath, init),
          dmCfg,
          { project, agentId },
        );
        if (unread.messages.length > 0) {
          io.out(JSON.stringify({ ...result, messages: unread.messages }, null, 2));
          markMessagesRead(dmCfg, { project, agentId, nextSince: unread.nextSince });
          return 0;
        }
      } catch (err) {
        // The progress is already saved; a message problem must not make it look failed.
        result = { ...result, messagesError: err instanceof Error ? err.message : String(err) };
      }
    }
  } else if (command === 'direct') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const summary = requireOpt(opts, 'summary');
    result = await client.issueTaskDirective(project, task, {
      summary,
      kind: opts.kind || 'direction_change',
      details: opts.details,
      requiresAck: !opts['no-ack'],
      issuedBy: opts['issued-by'],
    });
  } else if (command === 'directives') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    result = await client.listTaskDirectives(project, task, { unacked: Boolean(opts.unacked) });
  } else if (command === 'ack') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const directive = requireOpt(opts, 'directive');
    result = await client.ackTaskDirective(project, task, directive, {
      note: opts.note,
      agent: opts.agent,
    });
  } else if (command === 'handoff') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const summary = requireOpt(opts, 'summary');
    result = await client.handoffTask(project, task, {
      summary,
      reason: opts.reason,
      nextSteps: splitCsv(opts['next-steps']),
      blockers: splitCsv(opts.blockers),
      targetAgent: opts['target-agent'],
      targetNodeId: opts['target-node'],
      branch: opts.branch,
      worktree: opts.worktree,
      machine: opts.machine,
      hostname: opts.hostname,
      commitSha: opts.commit,
      prUrl: opts.pr,
      agent: opts.agent,
    });
  } else if (command === 'complete') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const summary = resolveSummaryOption(opts);
    result = await client.completeTask(project, task, {
      summary,
      failed: Boolean(opts.failed),
    });
  } else if (command === 'failed-approach') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const approach = requireOpt(opts, 'approach');
    const resultText = requireOpt(opts, 'result');
    const recorded = await client.recordTaskFailedApproach(project, task, {
      approach,
      result: resultText,
      ...(opts.evidence ? { evidence: opts.evidence } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
    });
    // verify write by reading back
    const readBack = await client.getTaskContext(project, task, { full: true });
    const approaches = Array.isArray(readBack.failedApproaches) ? readBack.failedApproaches : [];
    const found = approaches.some((a) => a && a.approach === approach && a.result === resultText);
    result = { ...recorded, verified: found, failedApproaches: approaches };
  } else if (command === 'failed-approaches') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const ctx = await client.getTaskContext(project, task, { full: true });
    result = {
      projectId: project,
      taskId: task,
      failedApproaches: Array.isArray(ctx.failedApproaches) ? ctx.failedApproaches : [],
      readiness: ctx.readiness ?? null,
    };
  } else if (command === 'stalled') {
    const project = requireOpt(opts, 'project');
    result = await client.getProjectCoordinationStatus(project, {
      noProgressMs: optionalInt(opts, 'no-progress-ms'),
      unackedMs: optionalInt(opts, 'unacked-ms'),
    });
  } else if (command === 'inbox') {
    const project = requireOpt(opts, 'project');
    const agentName = opts.agent ?? opts['agent-id'] ?? cfg.nodeId ?? 'agent';
    const taskIds = splitCsv(opts.task ?? opts.tasks ?? opts['task-ids']);
    const kinds = splitCsv(opts.kind ?? opts.kinds) ?? [
      'directive',
      'progress',
      'handoff',
      'task_lifecycle',
      'update',
    ];
    const excludeNodeId = splitCsv(opts['exclude-node']);
    const excludeAgent = splitCsv(opts['exclude-agent']);
    const excludeSelf = Boolean(opts['exclude-self']);
    const dmAgent = resolveDmAgent(opts);
    const scope = cursorScopeKey(project, {
      command: 'inbox',
      taskIds,
      kinds,
      excludeSelf,
      excludeNodeId,
      excludeAgent,
    });
    const statePath = opts['cursor-state']
      ? path.resolve(String(opts['cursor-state']))
      : cursorStatePath(resolveConfigDir(cfg.configPath), cfg.nodeId ?? 'node', agentName, scope);
    const state = readCursorState(statePath) ?? {};
    const savedSince = getSavedCursor(state);
    const explicitSince = optionalInt(opts, 'since');
    const full = Boolean(opts.full);
    const since = explicitSince ?? (full ? 0 : (savedSince ?? 0));
    const waitMs = optionalInt(opts, 'wait-ms') ?? 20000;
    const limit = optionalInt(opts, 'limit') ?? 200;
    const projectPoll = {
      sinceSeq: since,
      waitMs,
      limit,
      ...(taskIds ? { taskId: taskIds.slice(0, 16) } : {}),
      kind: kinds,
      ...(excludeNodeId ? { excludeNodeId } : {}),
      ...(excludeAgent ? { excludeAgent } : {}),
      ...(excludeSelf ? { excludeSelf: true, selfAgent: agentName } : {}),
    };

    let dmResult = null;
    let dmCursor = null;
    if (dmAgent) {
      dmCursor = readDmCursor(cfg, project, dmAgent);
      const dmSince = full ? 0 : (dmCursor.savedSince ?? 0);
      const { projectResult, dmResult: dmRes } = await raceProjectAndDm({
        cfg,
        kernel,
        project,
        projectPoll,
        dmAgent,
        dmSince,
        dmWaitMs: waitMs,
        dmLimit: limit,
      });
      if (projectResult?.ok) {
        result = projectResult.value;
      } else {
        // Project poll failed; still return DM if possible.
        result = {
          projectId: project,
          events: [],
          updates: [],
          sinceSeq: since,
          latestSeq: since,
          cursor: since,
          nextSince: since,
          hasMore: false,
          error: projectResult?.error ?? 'project poll failed',
        };
      }
      dmResult = dmRes?.value ?? null;
      if (dmResult) {
        dmResult = {
          ...dmResult,
          cursorState: {
            path: oneLineText(dmCursor.statePath),
            savedSinceSeq: safeSeqNumber(dmCursor.savedSince),
            usedSinceSeq: safeSeqNumber(dmSince),
            full,
          },
        };
      }
    } else {
      result = await client.pollEvents(project, projectPoll);
    }

    const nextSince =
      typeof result.nextSince === 'number'
        ? result.nextSince
        : typeof result.cursor === 'number'
          ? result.cursor
          : result.latestSeq;
    result = {
      ...result,
      cursorState: {
        path: oneLineText(statePath),
        savedSinceSeq: safeSeqNumber(savedSince),
        usedSinceSeq: safeSeqNumber(since),
        full,
      },
      filter: { taskIds: taskIds ?? null, kinds },
    };
    if (dmAgent) {
      result = { ...result, dm: dmResult };
    }

    await deliverAndAdvanceCursor({
      statePath,
      state,
      nextSinceSeq: nextSince,
      deliver: async () => {
        if (opts.json) {
          io.out(JSON.stringify(result, null, 2));
        } else {
          io.out(
            `Inbox ${oneLineText(project)}: ${result.events.length} event(s) since ${safeSeqText(since)}, cursor=${safeSeqText(nextSince)}, latestSeq=${safeSeqText(result.latestSeq)}`,
          );
          for (const event of result.events) {
            io.out(
              `#${event.seq} type=${event.type ?? 'unknown'} ${event.summary ?? ''}`.trimEnd(),
            );
          }
          if (dmAgent && dmResult) {
            const dmMsgs = Array.isArray(dmResult.messages) ? dmResult.messages : [];
            io.out(
              `DM ${oneLineText(dmAgent)}: ${dmMsgs.length} message(s), nextSince=${safeSeqText(dmResult.nextSince)}`,
            );
            for (const msg of dmMsgs) {
              io.out(
                `  dm#${msg.seq} from=${msg.fromAgentId ?? ''} thread=${msg.threadId ?? ''} ${(msg.body ?? '').slice(0, 120)}`.trimEnd(),
              );
            }
            if (dmResult.error) io.out(`  dm error: ${oneLineText(dmResult.error)}`);
          }
        }
      },
    });
    // Advance DM cursor only after delivery (at-least-once), separate from project cursor.
    if (dmAgent && dmCursor && dmResult && dmResult.ok !== false) {
      const dmNextSince =
        typeof dmResult.nextSince === 'number'
          ? dmResult.nextSince
          : (dmResult.cursorState?.usedSinceSeq ?? null);
      if (typeof dmNextSince === 'number' && Number.isInteger(dmNextSince) && dmNextSince >= 0) {
        const nextState = {
          ...(dmCursor.state || {}),
          sinceSeq: dmNextSince,
          updatedAt: new Date().toISOString(),
        };
        writeCursorState(dmCursor.statePath, nextState);
      }
    }
    return 0;
  } else if (command === 'watch') {
    const project = requireOpt(opts, 'project');
    const agentName = opts.agent ?? opts['agent-id'] ?? cfg.nodeId ?? 'agent';
    const taskIds = splitCsv(opts.task ?? opts.tasks ?? opts['task-ids'])?.slice(0, 16) ?? [];
    const kinds = splitCsv(opts.kind ?? opts.kinds) ?? [
      'directive',
      'handoff',
      'task_lifecycle',
      'update',
    ];
    const excludeNodeId = splitCsv(opts['exclude-node']);
    const excludeAgent = splitCsv(opts['exclude-agent']);
    const excludeSelf = opts['exclude-self'] === undefined ? true : Boolean(opts['exclude-self']);
    const dmAgent = resolveDmAgent(opts);
    const scope = cursorScopeKey(project, {
      command: 'watch',
      taskIds,
      kinds,
      excludeSelf,
      excludeNodeId,
      excludeAgent,
    });
    const statePath = opts['cursor-state']
      ? path.resolve(String(opts['cursor-state']))
      : cursorStatePath(resolveConfigDir(cfg.configPath), cfg.nodeId ?? 'node', agentName, scope);
    const lockPath = `${statePath}.lock`;
    // single-flight lock per node+agent+project+scope
    mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
      if (existsSync(lockPath)) {
        // stale only when the recorded holder process is gone
        let alive = false;
        try {
          const holder = Number(readFileSync(lockPath, 'utf8').trim());
          if (Number.isInteger(holder) && holder > 0) {
            try {
              process.kill(holder, 0);
              alive = true;
            } catch {
              alive = false;
            }
          }
        } catch {}
        if (!alive) rmSync(lockPath, { force: true });
      }
      // atomic create
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
    } catch {
      // lock held - exit quietly (single-flight)
      result = {
        projectId: project,
        locked: true,
        lockPath,
        message: 'watch already running for this scope',
      };
      if (opts.json) io.out(JSON.stringify(result, null, 2));
      else io.out(`watch: already running (${lockPath})`);
      return 0;
    }
    const cleanupLock = () => {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        /* ignore */
      }
    };
    process.once('exit', cleanupLock);
    process.once('SIGINT', () => {
      cleanupLock();
      process.exit(130);
    });
    process.once('SIGTERM', () => {
      cleanupLock();
      process.exit(143);
    });

    let state = readCursorState(statePath) ?? {};
    const savedSince = getSavedCursor(state);
    const explicitSince = optionalInt(opts, 'since');
    const full = Boolean(opts.full);
    let since = explicitSince ?? (full ? 0 : (savedSince ?? 0));
    const waitMs = optionalInt(opts, 'wait-ms') ?? 20000;
    const limit = Math.min(optionalInt(opts, 'limit') ?? 200, 500);
    const intervalMs = optionalInt(opts, 'interval-ms') ?? 0;
    let dmCursor = dmAgent ? readDmCursor(cfg, project, dmAgent) : null;
    let dmSince = dmCursor ? (full ? 0 : (dmCursor.savedSince ?? 0)) : 0;

    // silent seed: on first run for broad watches, record cursor at latest without replaying history.
    // Targeted task watches default from 0 so existing directives/events are visible.
    if (explicitSince === undefined && savedSince === null && !full && taskIds.length === 0) {
      try {
        const seed = await client.pollEvents(project, { sinceSeq: 0, waitMs: 0, limit: 1 });
        since = typeof seed.latestSeq === 'number' ? seed.latestSeq : 0;
        state = { ...(state || {}), sinceSeq: since, seededAt: new Date().toISOString() };
        writeCursorState(statePath, state);
      } catch {
        /* seed best-effort */
      }
    }

    const isAddressedToUs = (event) => {
      const p = event?.payload && typeof event.payload === 'object' ? event.payload : {};
      const targetAgent = p.targetAgent ?? p.toAgent ?? p.assignedAgent ?? null;
      const targetNode = p.toNodeId ?? p.targetNodeId ?? p.targetNode ?? null;
      // If handoff is addressed, only wake when it's for us (or unaddressed)
      if (event?.type === 'task_handoff' || event?.type?.startsWith?.('task_handoff')) {
        if (targetAgent && String(targetAgent) !== String(agentName)) return false;
        if (targetNode && cfg.nodeId && String(targetNode) !== String(cfg.nodeId)) return false;
      }
      return true;
    };

    let backoffMs = 1000;
    while (true) {
      let poll;
      let dmResult = null;
      try {
        if (dmAgent) {
          const raced = await raceProjectAndDm({
            cfg,
            kernel,
            project,
            projectPoll: {
              sinceSeq: since,
              waitMs,
              limit,
              ...(taskIds.length > 0 ? { taskId: taskIds } : {}),
              kind: kinds,
              ...(excludeNodeId ? { excludeNodeId } : {}),
              ...(excludeAgent ? { excludeAgent } : {}),
              ...(excludeSelf ? { excludeSelf: true, selfAgent: agentName } : {}),
            },
            dmAgent,
            dmSince,
            dmWaitMs: waitMs,
            dmLimit: limit,
          });
          if (raced.projectResult?.ok) {
            poll = raced.projectResult.value;
          } else if (raced.projectResult?.aborted) {
            poll = {
              events: [],
              latestSeq: since,
              nextSince: since,
              cursor: since,
              hasMore: false,
            };
          } else {
            throw new Error(raced.projectResult?.error ?? 'project poll failed');
          }
          dmResult = raced.dmResult?.value ?? null;
        } else {
          poll = await client.pollEvents(project, {
            sinceSeq: since,
            waitMs,
            limit,
            ...(taskIds.length > 0 ? { taskId: taskIds } : {}),
            kind: kinds,
            ...(excludeNodeId ? { excludeNodeId } : {}),
            ...(excludeAgent ? { excludeAgent } : {}),
            ...(excludeSelf ? { excludeSelf: true, selfAgent: agentName } : {}),
          });
        }
        backoffMs = 1000;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/\b(401|403)\b/.test(msg) || /UNAUTHORIZED|FORBIDDEN/i.test(msg)) {
          cleanupLock();
          throw err;
        }
        // transient backoff that never aborts
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 30000);
        continue;
      }
      const nextSince =
        typeof poll.nextSince === 'number'
          ? poll.nextSince
          : typeof poll.cursor === 'number'
            ? poll.cursor
            : poll.latestSeq;
      const relevant = (poll.events ?? []).filter((e) => isAddressedToUs(e));
      const hadEvents = relevant.length > 0;
      const dmMessages = Array.isArray(dmResult?.messages) ? dmResult.messages : [];
      const hadDm = dmMessages.length > 0;
      let compat = {};
      if (taskIds.length === 1) {
        try {
          compat = await client.listTaskDirectives(project, taskIds[0], { unacked: true });
        } catch {}
      }
      await deliverAndAdvanceCursor({
        statePath,
        state,
        nextSinceSeq: nextSince,
        deliver: async () => {
          if (hadEvents || hadDm || intervalMs <= 0) {
            const out = {
              projectId: project,
              ...compat,
              found: hadEvents || hadDm || (compat.unackedCount ?? 0) > 0,
              events: relevant,
              sinceSeq: since,
              nextSince,
              latestSeq: poll.latestSeq,
              hasMore: poll.hasMore ?? false,
              nextPollMs: poll.nextPollMs,
              poll: {
                sinceSeq: since,
                nextSince,
                latestSeq: poll.latestSeq,
                hasMore: poll.hasMore ?? false,
                nextPollMs: poll.nextPollMs,
                events: relevant,
              },
              cursorState: {
                path: oneLineText(statePath),
                savedSinceSeq: safeSeqNumber(savedSince),
                usedSinceSeq: safeSeqNumber(since),
              },
            };
            if (dmAgent) {
              out.dm = {
                ...dmResult,
                cursorState: dmCursor
                  ? {
                      path: oneLineText(dmCursor.statePath),
                      savedSinceSeq: safeSeqNumber(dmCursor.savedSince),
                      usedSinceSeq: safeSeqNumber(dmSince),
                      full,
                    }
                  : undefined,
              };
            }
            if (opts.json) io.out(JSON.stringify(out, null, 2));
            else if (hadEvents || hadDm) {
              io.out(
                `WATCH ${oneLineText(project)}: ${relevant.length} event(s) cursor=${safeSeqText(nextSince)}`,
              );
              for (const e of relevant)
                io.out(`#${e.seq} type=${e.type ?? 'unknown'} ${e.summary ?? ''}`.trimEnd());
              if (hadDm) {
                io.out(
                  `DM ${oneLineText(dmAgent)}: ${dmMessages.length} message(s) nextSince=${safeSeqText(dmResult?.nextSince)}`,
                );
                for (const msg of dmMessages) {
                  io.out(
                    `  dm#${msg.seq} from=${msg.fromAgentId ?? ''} ${(msg.body ?? '').slice(0, 120)}`.trimEnd(),
                  );
                }
              }
            } else {
              io.out(
                `WATCH ${oneLineText(project)}: 0 event(s) cursor=${safeSeqText(nextSince)} latestSeq=${safeSeqText(poll.latestSeq)}`,
              );
            }
          }
        },
      });
      state = readCursorState(statePath) ?? state;
      since = nextSince;
      // Advance DM cursor only after delivery (at-least-once), separate state file.
      if (dmAgent && dmCursor && dmResult && dmResult.ok !== false) {
        const dmNextSince = typeof dmResult.nextSince === 'number' ? dmResult.nextSince : null;
        if (typeof dmNextSince === 'number' && Number.isInteger(dmNextSince) && dmNextSince >= 0) {
          const nextDmState = {
            ...(dmCursor.state || {}),
            sinceSeq: dmNextSince,
            updatedAt: new Date().toISOString(),
          };
          writeCursorState(dmCursor.statePath, nextDmState);
          dmCursor = { ...dmCursor, state: nextDmState, savedSince: dmNextSince };
          dmSince = dmNextSince;
        }
      } else if (dmAgent && dmCursor) {
        // Refresh local view of cursor state even on error (no advance).
        dmCursor = readDmCursor(cfg, project, dmAgent);
        dmSince = full ? 0 : (dmCursor.savedSince ?? dmSince);
      }
      if (hadEvents || hadDm) {
        if (intervalMs <= 0) {
          cleanupLock();
          return 0;
        }
      }
      if (intervalMs > 0) {
        await new Promise((r) => setTimeout(r, intervalMs));
        continue;
      }
      // one-shot: if no events, keep waiting (long poll already waited); but we should exit after one poll window
      if (!hadEvents && !hadDm) {
        cleanupLock();
        return 0;
      }
    }
  } else if (command === 'launch') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const agent = requireOpt(opts, 'agent');
    const resumeSessionId = opts.resume ?? opts.session ?? null;
    const model = opts.model ?? null;
    const dryRun = Boolean(opts['dry-run'] || opts['print-only']);
    const identityOverride =
      typeof opts.identity === 'string' && opts.identity.trim() !== ''
        ? sanitizeAgentId(opts.identity.trim())
        : null;
    const unsetEnvNames = parseUnsetEnvNames(opts['unset-env']);
    let envFromVars = {};
    let envFromNames = [];
    let envFromError = null;
    if (typeof opts['env-from'] === 'string' && opts['env-from'].trim() !== '') {
      try {
        const loaded = loadEnvFromFile(opts['env-from']);
        envFromVars = loaded.vars;
        envFromNames = loaded.names;
      } catch (err) {
        envFromError = err instanceof Error ? err.message : String(err);
        // Do not fail for dry-run? For launch this is a real config error.
        throw new Error(`Failed to load --env-from: ${envFromError}`);
      }
    }
    // Default the child cwd to this checkout so the bootstrap's relative CLI commands resolve.
    const cwd =
      opts.cwd ??
      opts.worktree ??
      path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const normalizedAgent = String(agent || '')
      .trim()
      .toLowerCase();
    const identity = identityOverride || defaultLaunchAgentId(normalizedAgent, task);
    const sessionPlan = preassignSessionId(normalizedAgent, { resumeSessionId });
    const spec = buildLaunchSpec({
      agent,
      projectId: project,
      taskId: task,
      configPath: cfg.configPath,
      resumeSessionId,
      sessionId: sessionPlan.sessionId,
      resume: sessionPlan.resumed,
      model,
      cwd: cwd ?? null,
      agentId: identity,
    });
    if (opts['agent-cmd']) spec.command = String(opts['agent-cmd']);

    let claimedTask = null;
    let claimState = 'dry_run';
    let registration = { status: dryRun ? 'skipped_dry_run' : 'pending', agentId: identity };
    let sessionId = sessionPlan.sessionId ?? null;

    if (!dryRun) {
      // Register or resume DM agent identity before launch. Non-fatal.
      try {
        const reg = await registerOrResumeAgent(client, cfg, {
          project,
          agentId: identity,
          displayName: identity,
          sessionId,
          harness: spec.agent,
          machine: opts.machine ?? process.env['INTENTMEANS_MACHINE'] ?? osHostname(),
          resumeHint: sessionId ? `session:${sessionId}` : `task:${task}`,
          taskIds: [task],
        });
        registration = {
          status: reg.created ? 'created' : 'resumed',
          agentId: identity,
          secretStored: reg.secretStored,
          created: reg.created,
        };
      } catch (err) {
        registration = {
          status: 'error',
          agentId: identity,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // Claim or verify the claim, then record execution metadata.
      try {
        claimedTask = await client.claimTask(project, task, {
          agent,
          branch: opts.branch,
          worktree: cwd,
          machine: opts.machine ?? process.env['INTENTMEANS_MACHINE'] ?? null,
          hostname: opts.hostname || osHostname(),
        });
        claimState = 'claimed';
      } catch (err) {
        // If already claimed, verify it is claimed by us/same node; otherwise fail.
        const ctx = await client.getTaskContext(project, task);
        const t = ctx.task ?? {};
        const assignee = t.assignedAgent ?? t.agent ?? null;
        const assignedNode = t.assignedNodeId ?? t.nodeId ?? null;
        const sameAgent = assignee && String(assignee) === String(agent);
        const sameNode = cfg.nodeId && assignedNode && String(assignedNode) === String(cfg.nodeId);
        if (t.status === 'claimed' && (sameAgent || sameNode || !assignee)) {
          claimedTask = t;
          claimState = 'verified_existing_claim';
        } else {
          throw err;
        }
      }

      // Record execution metadata (idempotent progress marker).
      try {
        await client.recordTaskProgress(project, task, {
          summary: `Launcher prepared ${spec.agent} worker for ${task}`,
          stage: 'launched',
          agent,
          branch: opts.branch,
          worktree: cwd,
          machine: opts.machine ?? process.env['INTENTMEANS_MACHINE'] ?? null,
          hostname: opts.hostname || osHostname(),
          commitSha: opts.commit,
          prUrl: opts.pr,
        });
      } catch {
        // non-fatal: launch can still proceed
      }

      // Best-effort: record task->session link on the identity (never fails launch).
      try {
        const secret = loadLocalSecret(cfg.configDir, project, identity);
        if (secret) {
          await client.request(
            `/api/lan/projects/${encodeURIComponent(project)}/agents/${encodeURIComponent(identity)}/links`,
            {
              method: 'POST',
              body: {
                taskId: task,
                sessionId: sessionId ?? undefined,
                note: `launched ${spec.agent} for ${task}`,
              },
              headers: { 'X-IntentMeans-Agent-Secret': secret },
            },
          );
        }
      } catch {
        // non-fatal
      }
    } else {
      registration = {
        status: 'skipped_dry_run',
        agentId: identity,
        planned: true,
      };
    }

    const sidecar = {
      enabled: !opts['no-sidecar'] && !dryRun,
      intervalSec: Math.max(30, optionalInt(opts, 'sidecar-interval-sec') ?? 120),
      command: process.execPath,
      args: [
        path.resolve(path.dirname(new URL(import.meta.url).pathname), 'lan-client.mjs'),
        '--config',
        cfg.configPath,
        'heartbeat',
        '--interval',
        String(Math.max(30, optionalInt(opts, 'sidecar-interval-sec') ?? 120)),
        '--renew-tasks',
        `${project}:${task}`,
      ],
      pid: null,
    };

    result = {
      projectId: project,
      taskId: task,
      agent: spec.agent,
      identity,
      sessionId,
      claimState,
      registration,
      task: claimedTask,
      prompt: spec.prompt,
      command: spec.command,
      args: spec.args,
      env: spec.env,
      envControls: {
        unset: unsetEnvNames,
        loadedFromFile: envFromNames,
        envFrom: typeof opts['env-from'] === 'string' ? path.resolve(opts['env-from']) : null,
      },
      cwd: cwd ?? null,
      sidecar,
      dryRun,
    };

    if (!dryRun) {
      const mergedEnv = { ...process.env, ...spec.env };
      // For claude, ensure API key vars are unset (directive requires this).
      if (spec.agent === 'claude') {
        delete mergedEnv.ANTHROPIC_API_KEY;
        delete mergedEnv.ANTHROPIC_AUTH_TOKEN;
      }
      const controlled = applyEnvControls(mergedEnv, {
        unsetEnv: unsetEnvNames,
        envFromVars,
      });
      // Re-apply claude safety after controls? No: explicit controls should win as documented,
      // but we must not accidentally reintroduce secrets. The user asked for explicit controls;
      // --env-from may set them deliberately, and --unset-env may remove them. We honor controls.
      // Keep claude defaults only when not explicitly controlled.
      if (spec.agent === 'claude') {
        if (!unsetEnvNames.includes('ANTHROPIC_API_KEY') && !('ANTHROPIC_API_KEY' in envFromVars)) {
          delete controlled.env.ANTHROPIC_API_KEY;
        }
        if (
          !unsetEnvNames.includes('ANTHROPIC_AUTH_TOKEN') &&
          !('ANTHROPIC_AUTH_TOKEN' in envFromVars)
        ) {
          delete controlled.env.ANTHROPIC_AUTH_TOKEN;
        }
      }
      result.envControls = {
        unset: controlled.unsetNames,
        loadedFromFile: controlled.loadedNames,
        envFrom: typeof opts['env-from'] === 'string' ? path.resolve(opts['env-from']) : null,
      };

      let sidecarProc = null;
      const startedAtMs = Date.now();
      const child = spawn(spec.command, spec.args, {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: controlled.env,
        ...(cwd ? { cwd } : {}),
      });
      result.pid = child.pid ?? null;
      if (sidecar.enabled) {
        sidecarProc = spawn(sidecar.command, sidecar.args, {
          stdio: 'ignore',
          env: process.env,
          detached: false,
        });
        sidecar.pid = sidecarProc.pid ?? null;
        result.sidecar = sidecar;
      }
      const stopSidecar = () => {
        if (sidecarProc && !sidecarProc.killed) {
          try {
            sidecarProc.kill('SIGTERM');
          } catch {
            /* ignore */
          }
        }
      };
      const onSig = (sig) => () => {
        stopSidecar();
        try {
          child.kill(sig);
        } catch {}
        process.exit(sig === 'SIGINT' ? 130 : 143);
      };
      process.once('SIGINT', onSig('SIGINT'));
      process.once('SIGTERM', onSig('SIGTERM'));
      child.on('exit', stopSidecar);
      child.on('error', stopSidecar);
      const exitCode = await new Promise((resolveP) => {
        child.on('error', () => resolveP(127));
        child.on('exit', (code, signal) => {
          if (signal) resolveP(128);
          else resolveP(code ?? 0);
        });
      });
      stopSidecar();

      // Codex: capture best-effort session id after start/exit.
      if (!sessionId && spec.agent === 'codex') {
        try {
          const captured = findCodexSessionId({ cwd, startedAtMs });
          if (captured) {
            sessionId = captured;
            result.sessionId = captured;
            result.sessionCapture = { status: 'captured', source: 'codex-sessions' };
            // Best-effort: update identity link with the captured session.
            try {
              const secret = loadLocalSecret(cfg.configDir, project, identity);
              if (secret) {
                await client.request(
                  `/api/lan/projects/${encodeURIComponent(project)}/agents/${encodeURIComponent(identity)}/register`,
                  {
                    method: 'POST',
                    body: {
                      agentId: identity,
                      agentSecret: secret,
                      sessionId: captured,
                      harness: spec.agent,
                      machine: opts.machine ?? process.env['INTENTMEANS_MACHINE'] ?? osHostname(),
                      resumeHint: `session:${captured}`,
                      taskIds: [task],
                    },
                    headers: { 'X-IntentMeans-Agent-Secret': secret },
                  },
                );
                await client.request(
                  `/api/lan/projects/${encodeURIComponent(project)}/agents/${encodeURIComponent(identity)}/links`,
                  {
                    method: 'POST',
                    body: {
                      taskId: task,
                      sessionId: captured,
                      note: `codex session captured for ${task}`,
                    },
                    headers: { 'X-IntentMeans-Agent-Secret': secret },
                  },
                );
              }
            } catch {
              // non-fatal
            }
          } else {
            result.sessionCapture = { status: 'not_found' };
          }
        } catch (err) {
          result.sessionCapture = {
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      result.exitCode = exitCode;
      result.sidecar = sidecar;
    }
  } else {
    throw new Error(`Unknown command: ${command}`);
  }

  if (opts.json) {
    io.out(JSON.stringify(result, null, 2));
  } else if (command === 'stalled') {
    io.out(
      `Project ${result.projectId}: claimed=${result.totals.claimed} stalled=${result.totals.stalled} unacked=${result.totals.withUnackedDirectives} handoffs=${result.totals.pendingHandoffs}`,
    );
    for (const item of result.stalledTasks) {
      io.out(
        `  STALLED ${item.taskId} (${item.assignedAgent ?? 'unassigned'}): ${item.stall.reasons.join(', ')}`,
      );
    }
  } else if (command === 'directives' || command === 'watch') {
    io.out(
      `Task ${result.taskId}: ${result.directives.length} directive(s), ${result.unackedCount} unacked`,
    );
    for (const d of result.directives) {
      const ack = d.acknowledgedAt ? `acked by ${d.acknowledgedBy}` : 'UNACKED';
      io.out(`  [${d.id}] (${d.kind}, ${ack}) ${d.summary}`);
    }
  } else {
    io.out(JSON.stringify(result, null, 2));
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCoordCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
