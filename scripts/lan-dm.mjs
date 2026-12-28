#!/usr/bin/env node
/**
 * IntentMeans LAN agent identity + private DM CLI.
 *
 * Stores each agent secret locally in <config-dir>/agent-dm/<project>/<agentId>.json
 * (mode 0600) at registration and reuses it automatically. Agent secrets are
 * never printed.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import path from 'node:path';

const USAGE = `Usage:
  node scripts/lan-dm.mjs [--config <path>] <command> [options]

Commands:
  register --project <p> --agent <id> [--display-name <n>] [--session-id <s>]
      [--harness <h>] [--machine <m>] [--resume-hint <r>] [--task-ids <t1,t2>]
      [--json]
      Register a new agent identity or resume an existing one. The agent secret
      is stored locally (never printed) and reused automatically.
  agents --project <p> [--task <id>] [--json]
      List registered agent identities (no secrets).
  link --project <p> --agent <id> --task <taskId> [--session-id <s>] [--note <n>] [--json]
      Link a task/work item to the exact agent session (agent secret required; loaded locally).
  send --project <p> --agent <id> --to <a,b> --body <text> [--thread <id>] [--reply-to <dmId>] [--json]
      Send a private DM from --agent to --to (1..8 recipients).
  inbox --project <p> --agent <id> [--since <seq>] [--wait-ms <ms>] [--limit <n>] [--json]
      Read private inbox for --agent (exclusive cursor; optional long poll).
  thread --project <p> --agent <id> --thread <id> [--json]
      Read a private DM thread (only if the agent participates).

Options:
  --config <path>      Node config JSON (default ~/.intentmeans/lan-node.json).
  --project <p>        Project id.
  --agent <id>         Agent id (stable identity).
  --display-name <n>   Display name (register).
  --session-id <s>     Session id / resume handle (register/link).
  --harness <h>        Harness name (register), e.g. opencode, claude, codex.
  --machine <m>        Machine name (register).
  --resume-hint <r>    Resume hint (register).
  --task-ids <t1,t2>   Task ids to link (register).
  --task <id>          Task id filter (agents) or task id (link).
  --to <a,b>           Recipient agent ids (send).
  --body <text>        Message body (send).
  --thread <id>        Thread id (send/inbox filter not supported; thread read).
  --reply-to <dmId>    Reply to DM id (send).
  --since <seq>        Inbox cursor (default 0).
  --wait-ms <ms>       Inbox long-poll wait in ms (0..20000, default 0).
  --limit <n>          Max messages (inbox).
  --note <n>           Link note.
  --json               Emit raw JSON.
  -h, --help           Show this help.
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
  'agent',
  'display-name',
  'session-id',
  'harness',
  'machine',
  'resume-hint',
  'task-ids',
  'task',
  'to',
  'body',
  'thread',
  'reply-to',
  'since',
  'wait-ms',
  'limit',
  'note',
  'server',
  'token',
  'tls-cert',
  'tls-pin',
]);
const BOOL_FLAGS = new Set(['json', 'help']);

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
      if (next === undefined) throw new Error(`Missing value for --${key}`);
      opts[key] = next;
      i += 1;
    }
  }
  return { command, opts };
}

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

function resolveConfig(opts) {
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
    baseUrl,
    token,
    tlsCertPem: opts['tls-cert'] || fileCfg.tlsCertPem || fileCfg.tlsCert,
    tlsPinSha256: opts['tls-pin'] || fileCfg.tlsPinSha256 || fileCfg.tlsPin,
  };
}

function requireOpt(opts, key) {
  const val = opts[key];
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`Missing required option: --${key}`);
  }
  return val.trim();
}

function optionalInt(opts, key) {
  if (opts[key] === undefined) return undefined;
  const n = Number(opts[key]);
  if (!Number.isFinite(n)) throw new Error(`--${key} must be a number`);
  return Math.floor(n);
}

function splitCsv(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function secretFilePath(configDir, project, agentId) {
  const safeProject = encodeURIComponent(project);
  const safeAgent = encodeURIComponent(agentId);
  return path.join(configDir, 'agent-dm', safeProject, `${safeAgent}.json`);
}

function loadLocalSecret(configDir, project, agentId) {
  const file = secretFilePath(configDir, project, agentId);
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data && typeof data.agentSecret === 'string' && data.agentSecret.trim() !== '') {
      return data.agentSecret;
    }
  } catch {
    // ignore
  }
  return null;
}

function saveLocalSecret(configDir, project, agentId, agentSecret) {
  const file = secretFilePath(configDir, project, agentId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = { projectId: project, agentId, agentSecret, savedAt: new Date().toISOString() };
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
}

function redact(value) {
  // Defense in depth: never print secrets.
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'agentSecret' || k === 'secretHash' || k === 'token') {
      out[k] = '[redacted]';
    } else {
      out[k] = redact(v);
    }
  }
  return out;
}

async function main(argv, io = { out: console.log, err: console.error }) {
  const { command, opts } = parseArgs(argv);
  if (opts.help || !command) {
    io.out(USAGE.trimEnd());
    return 0;
  }

  const cfg = resolveConfig(opts);
  const kernel = await loadKernel();
  const client = new kernel.LanTeamClient({
    baseUrl: cfg.baseUrl,
    token: cfg.token,
    tlsCertPem: cfg.tlsCertPem,
    tlsPinSha256: cfg.tlsPinSha256,
  });

  const project = requireOpt(opts, 'project');
  let result;

  if (command === 'register') {
    const agentId = requireOpt(opts, 'agent');
    const existingSecret = loadLocalSecret(cfg.configDir, project, agentId);
    const body = {
      agentId,
      displayName: opts['display-name'],
      sessionId: opts['session-id'],
      harness: opts.harness,
      machine: opts.machine || osHostname(),
      resumeHint: opts['resume-hint'],
      taskIds: splitCsv(opts['task-ids']),
    };
    // Reuse local secret for resume (never accept secret on CLI).
    if (existingSecret) body.agentSecret = existingSecret;
    result = await client.request(
      `/api/lan/projects/${encodeURIComponent(project)}/agents/register`,
      {
        method: 'POST',
        body,
        headers: existingSecret ? { 'X-IntentMeans-Agent-Secret': existingSecret } : {},
      },
    );
    // Store secret locally if returned (created). Never print it.
    if (result && typeof result.agentSecret === 'string' && result.agentSecret) {
      saveLocalSecret(cfg.configDir, project, agentId, result.agentSecret);
    }
  } else if (command === 'agents') {
    const taskId = opts.task ? String(opts.task).trim() : '';
    const qs = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
    result = await client.request(`/api/lan/projects/${encodeURIComponent(project)}/agents${qs}`);
  } else if (command === 'link') {
    const agentId = requireOpt(opts, 'agent');
    const taskId = requireOpt(opts, 'task');
    const secret = loadLocalSecret(cfg.configDir, project, agentId);
    if (!secret) throw new Error(`No local agent secret found for ${agentId}. Register first.`);
    result = await client.request(
      `/api/lan/projects/${encodeURIComponent(project)}/agents/${encodeURIComponent(agentId)}/links`,
      {
        method: 'POST',
        body: { taskId, sessionId: opts['session-id'], note: opts.note },
        headers: { 'X-IntentMeans-Agent-Secret': secret },
      },
    );
  } else if (command === 'send') {
    const agentId = requireOpt(opts, 'agent');
    const to = splitCsv(requireOpt(opts, 'to'));
    const body = requireOpt(opts, 'body');
    const secret = loadLocalSecret(cfg.configDir, project, agentId);
    if (!secret) throw new Error(`No local agent secret found for ${agentId}. Register first.`);
    result = await client.request(`/api/lan/projects/${encodeURIComponent(project)}/dm`, {
      method: 'POST',
      body: {
        fromAgentId: agentId,
        toAgentIds: to,
        body,
        threadId: opts.thread,
        replyTo: opts['reply-to'],
      },
      headers: { 'X-IntentMeans-Agent-Secret': secret },
    });
  } else if (command === 'inbox') {
    const agentId = requireOpt(opts, 'agent');
    const secret = loadLocalSecret(cfg.configDir, project, agentId);
    if (!secret) throw new Error(`No local agent secret found for ${agentId}. Register first.`);
    const since = optionalInt(opts, 'since') ?? 0;
    const waitMs = optionalInt(opts, 'wait-ms') ?? 0;
    const limit = optionalInt(opts, 'limit');
    const params = new URLSearchParams();
    params.set('since', String(since));
    if (waitMs) params.set('waitMs', String(waitMs));
    if (limit !== undefined) params.set('limit', String(limit));
    result = await client.request(
      `/api/lan/projects/${encodeURIComponent(project)}/dm/inbox?${params.toString()}`,
      {
        method: 'GET',
        headers: {
          'X-IntentMeans-Agent': agentId,
          'X-IntentMeans-Agent-Secret': secret,
        },
      },
    );
  } else if (command === 'thread') {
    const agentId = requireOpt(opts, 'agent');
    const threadId = requireOpt(opts, 'thread');
    const secret = loadLocalSecret(cfg.configDir, project, agentId);
    if (!secret) throw new Error(`No local agent secret found for ${agentId}. Register first.`);
    result = await client.request(
      `/api/lan/projects/${encodeURIComponent(project)}/dm/threads/${encodeURIComponent(threadId)}`,
      {
        method: 'GET',
        headers: {
          'X-IntentMeans-Agent': agentId,
          'X-IntentMeans-Agent-Secret': secret,
        },
      },
    );
  } else {
    throw new Error(`Unknown command: ${command}`);
  }

  const safe = redact(result);
  if (opts.json) {
    io.out(JSON.stringify(safe, null, 2));
  } else {
    // Human-readable but never leak secrets.
    io.out(JSON.stringify(safe, null, 2));
  }
  return 0;
}

export { main };

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('lan-dm.mjs')) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
