/**
 * Shared helpers for IntentMeans agent DM identity/secret storage.
 *
 * Used by lan-dm.mjs (CLI) and lan-coord.mjs (launcher integration).
 * Secrets are stored locally and never printed.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import path from 'node:path';
import { normalizeLanBaseUrl, trimChars } from './lan-shared.mjs';
import {
  cursorScopeKey,
  cursorStatePath,
  getSavedCursor,
  readSeqCursorState,
  writeCursorState,
} from './lan-state.mjs';

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

export function resolveLanConfig(opts = {}) {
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
    // nodeId becomes part of file names and output, so only a plain identifier
    // is accepted; anything else counts as no node id.
    nodeId:
      typeof fileCfg.nodeId === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(fileCfg.nodeId)
        ? fileCfg.nodeId
        : null,
    baseUrl: normalizeLanBaseUrl(baseUrl),
    token,
    tlsCertPem: opts['tls-cert'] || fileCfg.tlsCertPem || fileCfg.tlsCert,
    tlsPinSha256: opts['tls-pin'] || fileCfg.tlsPinSha256 || fileCfg.tlsPin,
  };
}

function secretFilePath(configDir, project, agentId) {
  const safeProject = encodeURIComponent(project);
  const safeAgent = encodeURIComponent(agentId);
  return path.join(configDir, 'agent-dm', safeProject, `${safeAgent}.json`);
}

export function loadLocalSecret(configDir, project, agentId) {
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

export function saveLocalSecret(configDir, project, agentId, agentSecret) {
  const file = secretFilePath(configDir, project, agentId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = { projectId: project, agentId, agentSecret, savedAt: new Date().toISOString() };
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
}

export function sanitizeAgentId(value) {
  const raw = String(value ?? '').trim();
  const cleaned = trimChars(raw.replace(/[^A-Za-z0-9._:@-]+/g, '-'), '-');
  return cleaned.slice(0, 120) || 'agent';
}

export function defaultLaunchAgentId(harness, taskId) {
  return sanitizeAgentId(`${harness}-${taskId}`);
}

/**
 * Register or resume an agent identity. Never returns/prints the secret.
 * Returns { ok, created, agent, secretStored, error }.
 */
export async function registerOrResumeAgent(
  client,
  cfg,
  { project, agentId, displayName, sessionId, harness, machine, resumeHint, taskIds },
) {
  const existingSecret = loadLocalSecret(cfg.configDir, project, agentId);
  const body = {
    agentId,
    displayName,
    harness,
    machine: machine || osHostname(),
    resumeHint,
    taskIds,
  };
  // Omit unknown session ids: an explicit null would clear a previously recorded session.
  if (typeof sessionId === 'string' && sessionId.trim() !== '') body.sessionId = sessionId;
  if (existingSecret) body.agentSecret = existingSecret;
  const result = await client.request(
    `/api/lan/projects/${encodeURIComponent(project)}/agents/register`,
    {
      method: 'POST',
      body,
      headers: existingSecret ? { 'X-IntentMeans-Agent-Secret': existingSecret } : {},
    },
  );
  let secretStored = false;
  if (result && typeof result.agentSecret === 'string' && result.agentSecret) {
    saveLocalSecret(cfg.configDir, project, agentId, result.agentSecret);
    secretStored = true;
  } else if (existingSecret) {
    secretStored = true;
  }
  return {
    ok: true,
    created: Boolean(result?.created),
    agent: result?.agent ?? null,
    secretStored,
  };
}

export function dmAuthHeaders(cfg, project, agentId) {
  const configDir = cfg.configDir ?? (cfg.configPath ? path.dirname(cfg.configPath) : null);
  if (!configDir) return null;
  const secret = loadLocalSecret(configDir, project, agentId);
  if (!secret) return null;
  return {
    secret,
    headers: {
      'X-IntentMeans-Agent': agentId,
      'X-IntentMeans-Agent-Secret': secret,
    },
  };
}

function inboxStatePath(cfg, project, agentId) {
  const scope = cursorScopeKey(project, { command: 'dm-inbox' });
  return cursorStatePath(cfg.configDir, cfg.nodeId ?? 'node', agentId, scope);
}

/**
 * Unread messages from other agents, in the short form agents read. Shares the
 * cursor of `lan-dm.mjs inbox` but does not move it: call markMessagesRead after
 * delivery. `after` skips messages up to that sequence number as well.
 */
export async function fetchUnreadMessages(request, cfg, { project, agentId, after = 0 }) {
  const auth = dmAuthHeaders(cfg, project, agentId);
  if (!auth) throw new Error(`No local agent secret found for ${agentId}. Register first.`);
  const saved = getSavedCursor(readSeqCursorState(inboxStatePath(cfg, project, agentId))) ?? 0;
  const inbox = await request(
    `/api/lan/projects/${encodeURIComponent(project)}/dm/inbox?since=${Math.max(saved, after)}&limit=20&excludeSelf=1`,
    { method: 'GET', headers: auth.headers },
  );
  return {
    // A server from before excludeSelf still returns the agent's own messages.
    messages: inbox.messages
      .filter((message) => message.fromAgentId !== agentId)
      .map(({ id, fromAgentId, body }) => ({ id, from: fromAgentId, body })),
    // Without new messages this is the project's newest sequence number.
    nextSince: inbox.nextSince,
  };
}

export function markMessagesRead(cfg, { project, agentId, nextSince }) {
  const statePath = inboxStatePath(cfg, project, agentId);
  writeCursorState(statePath, { ...readSeqCursorState(statePath), sinceSeq: nextSince });
}
