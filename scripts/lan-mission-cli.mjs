#!/usr/bin/env node
/**
 * Mission brief CLI: inspect and manage task->intent links and intent hierarchy.
 *
 * Uses the same node config format as scripts/lan-client.mjs (serverUrl, token,
 * optional pinned TLS cert fields).
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { normalizeLanBaseUrl, sanitizeTerminal } from './lan-shared.mjs';

const USAGE = `Usage:
  node scripts/lan-mission-cli.mjs --config <node-config.json> brief --project <p> --task <id> [--text]
  node scripts/lan-mission-cli.mjs --config <node-config.json> audit --project <p> [--json]
  node scripts/lan-mission-cli.mjs --config <node-config.json> hierarchy --project <p>
  node scripts/lan-mission-cli.mjs --config <node-config.json> link --project <p> --task <id> --intent <id> [--reason <r>]
  node scripts/lan-mission-cli.mjs --config <node-config.json> backfill --project <p> [--apply]
  node scripts/lan-mission-cli.mjs --config <node-config.json> notify-changes --project <p>
  node scripts/lan-mission-cli.mjs --config <owner-config.json> approve-node --id <id>
  node scripts/lan-mission-cli.mjs --config <node-config.json> propose-node --id <id> --level <company|project|nested> --title <t> [--purpose <p>] [--end-state <s>] [--parent <id>] [--projects <a,b>]

Options:
  --config <path>   Node config JSON (default ~/.intentmeans/lan-node.json)
  --server <url>    Override server URL
  --tls-cert <val>  Pinned TLS cert (base64url DER or PEM path)
  --tls-pin <fp>    TLS cert SHA-256 fingerprint cross-check
  --json            Machine-readable JSON output (where supported)
  -h, --help        Show help
`;

class UsageError extends Error {}

// Brief text comes from the server response. Strip ANSI escape sequences
// and terminal control characters (keeping newlines and tabs, which brief
// formatting relies on) so a compromised or malformed response cannot
// inject escape sequences into the operator's terminal.
function stripTerminalEscapes(text) {
  let result = '';
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a) {
      result += ch;
    } else if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      result += ch;
    }
    // Other C0, DEL, and C1 (U+0080-U+009F) control characters (including
    // ESC) are dropped, which also neutralizes any ANSI escape sequences
    // into inert visible text.
  }
  return result;
}

// Single print helper for brief --text, shared by the plain-HTTP and the
// pinned-TLS HTTPS branches so neither can print raw brief text.
function printBriefText(text) {
  console.log(stripTerminalEscapes(text));
}

// Single-line server-supplied fields (audit rows, error messages):
// sanitizeTerminal consumes ANSI/OSC sequences and blanks C0/DEL (so a
// hostile value cannot forge extra lines), and stripTerminalEscapes then
// drops any C1 controls it leaves behind.
function sanitizeField(value) {
  return stripTerminalEscapes(sanitizeTerminal(value));
}

let kernelPromise;
function loadKernel() {
  kernelPromise ??= import(new URL('../packages/kernel/dist/index.js', import.meta.url).href).catch(
    (error) => {
      throw new Error(
        `Failed to load ../packages/kernel/dist/index.js (${error instanceof Error ? error.message : String(error)}). Build the kernel first: pnpm --filter @intentmeans/kernel build`,
      );
    },
  );
  return kernelPromise;
}

function expandHome(target) {
  if (target === '~') return homedir();
  if (target.startsWith('~/') || target.startsWith('~\\'))
    return path.join(homedir(), target.slice(2));
  return target;
}

function parseArgs(argv) {
  const values = {};
  const booleans = new Set();
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      booleans.add('help');
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = (eq === -1 ? arg.slice(2) : arg.slice(2, eq)).trim();
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);
      if (inline !== undefined) {
        values[name] = inline;
      } else {
        // booleans we know
        if (['json', 'text', 'apply', 'help'].includes(name)) {
          booleans.add(name);
        } else {
          const next = argv[i + 1];
          if (
            next === undefined ||
            (next.startsWith('--') &&
              name !== 'reason' &&
              name !== 'purpose' &&
              name !== 'end-state' &&
              name !== 'title')
          ) {
            // allow empty? no
          }
          if (next === undefined) throw new UsageError(`Missing value for --${name}`);
          values[name] = next;
          i++;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return { values, booleans, positionals };
}

function requireValue(values, name) {
  const v = values[name];
  if (v === undefined || v === '') throw new UsageError(`Missing required option: --${name}`);
  return v;
}

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

function resolveConfigPath(values) {
  return values.config
    ? path.resolve(expandHome(String(values.config).trim()))
    : defaultConfigPath();
}

function loadConfig(values) {
  const configPath = resolveConfigPath(values);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(
      `Node config not found or invalid at ${configPath}. Join first with scripts/lan-join.mjs.`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Node config at ${configPath} must be a JSON object`);
  }
  const serverUrlRaw =
    values.server ?? parsed.serverUrl ?? parsed.server ?? parsed.baseUrl ?? parsed.url;
  const token = parsed.token;
  if (typeof serverUrlRaw !== 'string' || !serverUrlRaw.trim())
    throw new Error(`Node config at ${configPath} missing server URL`);
  if (typeof token !== 'string' || !token)
    throw new Error(`Node config at ${configPath} missing token`);
  return {
    configPath,
    serverUrl: normalizeLanBaseUrl(serverUrlRaw.trim()),
    token,
    nodeId: typeof parsed.nodeId === 'string' ? parsed.nodeId : undefined,
    role: parsed.role === 'owner' || parsed.role === 'agent-worker' ? parsed.role : undefined,
    tlsFingerprint:
      typeof parsed.tlsFingerprint === 'string'
        ? parsed.tlsFingerprint
        : typeof parsed.tlsPin === 'string'
          ? parsed.tlsPin
          : undefined,
    tlsCertPem:
      typeof parsed.tlsCertPem === 'string'
        ? parsed.tlsCertPem
        : typeof parsed.tlsCert === 'string'
          ? parsed.tlsCert
          : undefined,
  };
}

function resolveTlsCertInput(kernel, raw) {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) return kernel.decodeCertDerBase64Url(trimmed);
  const candidate = path.resolve(expandHome(trimmed));
  if (existsSync(candidate))
    return kernel.decodeCertDerBase64Url(readFileSync(candidate, 'utf8').trim());
  return kernel.decodeCertDerBase64Url(trimmed);
}

async function buildClient(values) {
  const kernel = await loadKernel();
  const config = loadConfig(values);
  let tlsCertPem = null;
  let tlsFingerprint = null;
  const serverUrl = config.serverUrl;
  let isHttps = false;
  try {
    isHttps = new URL(serverUrl).protocol === 'https:';
  } catch {
    isHttps = false;
  }

  const explicitPin =
    typeof values['tls-pin'] === 'string' && values['tls-pin'].trim()
      ? values['tls-pin'].trim()
      : null;
  const explicitCert =
    typeof values['tls-cert'] === 'string' && values['tls-cert'].trim()
      ? values['tls-cert'].trim()
      : null;
  if (isHttps) {
    const savedPin = config.tlsFingerprint?.trim() || null;
    const savedCert = config.tlsCertPem?.trim() || null;
    const certRaw = explicitCert ?? savedCert;
    if (certRaw) {
      tlsCertPem = resolveTlsCertInput(kernel, certRaw);
      tlsFingerprint = kernel.computeCertFingerprintSha256(tlsCertPem);
      const pinToCheck = explicitPin ?? (savedCert ? null : savedPin);
      if (pinToCheck) {
        const normalized = kernel.normalizeCertFingerprintSha256(pinToCheck);
        if (normalized !== tlsFingerprint)
          throw new Error(
            `TLS fingerprint mismatch: expected ${normalized}, got ${tlsFingerprint}`,
          );
      }
    } else {
      const rawPin = explicitPin ?? savedPin;
      tlsFingerprint = rawPin ? kernel.normalizeCertFingerprintSha256(rawPin) : null;
    }
  }

  const client = new kernel.LanTeamClient({
    serverUrl,
    token: config.token,
    nodeId: config.nodeId,
    role: config.role,
    tlsFingerprint,
    tlsCertPem,
  });
  return { client, config, kernel };
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function _rawRequest(config, method, pathname, { query, body, acceptText } = {}) {
  const kernel = await loadKernel();
  const url = new URL(pathname, config.serverUrl);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const headers = { authorization: `Bearer ${config.token}` };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  // Use LanTeamClient for simplicity by constructing a temporary one; but for text we need raw.
  if (acceptText) {
    // Node's global fetch works; for pinned TLS we need the client. Use client.request when possible.
  }
  // Build a client for proper TLS handling
  const _values = { server: config.serverUrl };
  // We already have config; use kernel client
  const opts = {
    serverUrl: config.serverUrl,
    token: config.token,
    nodeId: config.nodeId,
    role: config.role,
  };
  // tls handling passed via config object we built earlier isn't stored; easier to just use fetch when http
  let isHttps = false;
  try {
    isHttps = url.protocol === 'https:';
  } catch {}
  if (!isHttps) {
    const resp = await fetch(url, { method, headers, body: payload });
    const text = await resp.text();
    if (acceptText) return { status: resp.status, text, ok: resp.ok };
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    if (!resp.ok) {
      const err = new Error(json?.message || json?.error || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.body = json;
      throw err;
    }
    return json;
  }
  // https: use LanTeamClient
  const clientOpts = { ...opts };
  // caller should pass tls info via config._tls
  if (config._tlsCertPem) clientOpts.tlsCertPem = config._tlsCertPem;
  if (config._tlsFingerprint) clientOpts.tlsFingerprint = config._tlsFingerprint;
  const client = new kernel.LanTeamClient(clientOpts);
  if (acceptText) {
    // LanTeamClient.request parses JSON; do manual https fetch using node https is annoying.
    // Fallback: request as JSON but also handle. Simpler: use client.request and stringify.
    // Actually for text format we can just not use acceptText path with client; use /brief and render.
  }
  return client.request(url.pathname + url.search, { method, body });
}

async function cmdBrief(values, booleans) {
  const { client, config } = await buildClient(values);
  const project = requireValue(values, 'project');
  const task = requireValue(values, 'task');
  const _q = booleans.has('text') ? '?format=text' : '';
  if (booleans.has('text')) {
    // Need text response; use raw fetch path via config
    const url = new URL(
      `/api/lan/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/brief?format=text`,
      config.serverUrl,
    );
    let isHttps = false;
    try {
      isHttps = url.protocol === 'https:';
    } catch {}
    if (!isHttps) {
      const resp = await fetch(url, { headers: { authorization: `Bearer ${config.token}` } });
      const text = await resp.text();
      if (!resp.ok) throw new Error(text || `HTTP ${resp.status}`);
      printBriefText(text);
      return;
    }
    // For https with pinned cert, fetch via kernel client would parse json; instead get JSON and print briefText.
    const brief = await client.request(
      `/api/lan/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/brief`,
    );
    printBriefText(brief?.briefText ?? JSON.stringify(brief, null, 2));
    return;
  }
  const brief = await client.request(
    `/api/lan/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/brief`,
  );
  printJson(brief);
}

async function cmdAudit(values, booleans) {
  const { client } = await buildClient(values);
  const project = requireValue(values, 'project');
  const result = await client.request(
    `/api/lan/projects/${encodeURIComponent(project)}/intents/audit`,
  );
  if (booleans.has('json')) {
    printJson(result);
    return;
  }
  console.log(
    `Intent audit for project ${sanitizeField(project)} (${sanitizeField(result.count ?? result.tasks?.length ?? 0)} tasks)`,
  );
  for (const item of result.tasks ?? []) {
    const flags = [];
    if (item.deferred) flags.push('deferred');
    if (!item.resolved) flags.push('UNRESOLVED');
    if (item.legacyLabel) flags.push(`legacy:${sanitizeField(item.legacyLabel)}`);
    console.log(
      `- ${sanitizeField(item.taskId)} [${sanitizeField(item.status ?? 'unknown')}] -> ${sanitizeField(item.resolvedIntentId ?? '(none)')} via ${sanitizeField(item.via ?? 'n/a')}${flags.length ? ` (${flags.join(', ')})` : ''}`,
    );
  }
}

async function cmdHierarchy(values) {
  const { client } = await buildClient(values);
  const project = requireValue(values, 'project');
  const result = await client.request(
    `/api/lan/projects/${encodeURIComponent(project)}/intents/hierarchy`,
  );
  printJson(result);
}

async function cmdLink(values) {
  const { client } = await buildClient(values);
  const project = requireValue(values, 'project');
  const task = requireValue(values, 'task');
  const intent = requireValue(values, 'intent');
  const reason = values.reason ?? '';
  const result = await client.request(
    `/api/lan/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/intent`,
    {
      method: 'PUT',
      body: { intentId: intent, reason },
    },
  );
  printJson(result);
}

async function cmdProposeNode(values) {
  const { client } = await buildClient(values);
  const id = requireValue(values, 'id');
  const level = requireValue(values, 'level');
  const title = requireValue(values, 'title');
  const body = {
    id,
    level,
    title,
    purpose: values.purpose ?? '',
    endState: values['end-state'] ?? '',
    parentId: values.parent ?? null,
    projects:
      typeof values.projects === 'string' && values.projects.trim()
        ? values.projects
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    status: 'proposed',
  };
  const result = await client.request(`/api/lan/intents/nodes/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body,
  });
  printJson(result);
}

async function cmdNotifyChanges(values) {
  const { client } = await buildClient(values);
  const project = requireValue(values, 'project');
  const result = await client.request(
    `/api/lan/projects/${encodeURIComponent(project)}/intents/notify-changes`,
    {
      method: 'POST',
      body: {},
    },
  );
  printJson(result);
}

async function cmdBackfill(values, booleans) {
  const { client } = await buildClient(values);
  const project = requireValue(values, 'project');
  const apply = booleans.has('apply');
  const audit = await client.request(
    `/api/lan/projects/${encodeURIComponent(project)}/intents/audit`,
  );
  const candidates = (audit.tasks ?? []).filter((item) => {
    const active = item.status === 'open' || item.status === 'claimed';
    const deferred = item.deferred === true;
    const needs = item.via === 'project-default' || item.resolved !== true;
    return (active || deferred) && needs;
  });

  const plan = [];
  for (const item of candidates) {
    plan.push({
      taskId: item.taskId,
      status: item.status,
      deferred: item.deferred,
      currentVia: item.via,
      currentResolvedIntentId: item.resolvedIntentId,
      legacyLabel: item.legacyLabel ?? null,
      action: item.resolvedIntentId ? 'link-to-resolved-default' : 'no-resolvable-default',
    });
  }

  if (!apply) {
    printJson({ ok: true, dryRun: true, project, candidates: plan, count: plan.length });
    return;
  }

  const applied = [];
  for (const item of plan) {
    if (!item.currentResolvedIntentId) {
      applied.push({ taskId: item.taskId, applied: false, reason: 'no resolvable default intent' });
      continue;
    }
    try {
      const res = await client.request(
        `/api/lan/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(item.taskId)}/intent`,
        {
          method: 'PUT',
          body: {
            intentId: item.currentResolvedIntentId,
            reason: 'backfill default mission intent link',
          },
        },
      );
      applied.push({
        taskId: item.taskId,
        applied: true,
        intentId: item.currentResolvedIntentId,
        result: res,
      });
    } catch (err) {
      applied.push({ taskId: item.taskId, applied: false, error: err?.message ?? String(err) });
    }
  }
  printJson({ ok: true, dryRun: false, project, applied, count: applied.length });
}

async function main(argv = process.argv.slice(2)) {
  const { values, booleans, positionals } = parseArgs(argv);
  if (booleans.has('help') || positionals.length === 0) {
    console.log(USAGE);
    return 0;
  }
  const command = positionals[0];
  switch (command) {
    case 'brief':
      await cmdBrief(values, booleans);
      return 0;
    case 'audit':
      await cmdAudit(values, booleans);
      return 0;
    case 'hierarchy':
      await cmdHierarchy(values);
      return 0;
    case 'link':
      await cmdLink(values);
      return 0;
    case 'backfill':
      await cmdBackfill(values, booleans);
      return 0;
    case 'notify-changes':
      await cmdNotifyChanges(values);
      return 0;
    case 'approve-node': {
      const { client } = await buildClient(values);
      const id = requireValue(values, 'id');
      printJson(
        await client.request(`/api/lan/intents/nodes/${encodeURIComponent(id)}/approve`, {
          method: 'POST',
        }),
      );
      return 0;
    }
    case 'propose-node':
      await cmdProposeNode(values);
      return 0;
    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((err) => {
    if (err instanceof UsageError) {
      console.error(sanitizeField(err.message));
      console.error('');
      console.error(USAGE);
      process.exitCode = 2;
      return;
    }
    // Error text may carry server-supplied HTTP error bodies verbatim
    // (brief --text throws the raw response text); print it sanitized.
    console.error(sanitizeField(err?.message ?? String(err)));
    process.exitCode = 1;
  });
