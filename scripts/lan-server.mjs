#!/usr/bin/env node
/**
 * IntentMeans LAN team coordinator CLI.
 *
 * `serve` starts the durable LAN coordinator (loopback HTTP by default for
 * the SSH-tunnel setup; --lan / a private --host enables auto-generated TLS
 * by default, and only an explicit --no-tls LAN bind requires the
 * --allow-insecure-lan-http opt-in for plaintext HTTP). `pair create`,
 * `nodes`, and `status` are owner-side helpers that read the owner token
 * from <data-dir>/owner-token.txt created on first boot (never printed)
 * and pin <data-dir>/lan-tls.crt automatically over HTTPS.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import path from 'node:path';
import { attachAgentDm } from './lan-agent-dm.mjs';
import { attachMissionBriefs } from './lan-mission.mjs';

const USAGE = `Usage:
  node scripts/lan-server.mjs serve [--host 127.0.0.1] [--lan] [--tls] [--no-tls]
      [--allow-insecure-lan-http] [--port 4310] [--data-dir <dir>]
      [--projects openclinxr,opencloudxr,intent-means] [--model-db <dir>]
  node scripts/lan-server.mjs pair create [--server http://127.0.0.1:4310]
      [--advertise-url https://<lan-ip>:4310] [--tls-cert <base64url-der>]
      [--tls-pin sha256:<fingerprint>] [--data-dir <dir>] [--ttl 300] [--json]
  node scripts/lan-server.mjs nodes [--server <url>] [--tls-cert <base64url-der>] [--tls-pin sha256:<fp>] [--data-dir <dir>] [--json]
  node scripts/lan-server.mjs status [--server <url>] [--tls-cert <base64url-der>] [--tls-pin sha256:<fp>] [--data-dir <dir>] [--json]
  node scripts/lan-server.mjs overview [--server <url>] [--tls-cert <base64url-der>] [--tls-pin sha256:<fp>] [--data-dir <dir>] [--json]

Commands:
  serve        Start the LAN coordinator (default bind 127.0.0.1; --lan binds
               0.0.0.0 and prints detected LAN IPv4 address(es)). --lan (and
               any non-loopback --host) enables auto-generated TLS by
               default and prints the sha256 certificate fingerprint to pin.
               --tls also enables TLS on loopback; --no-tls with --lan
               requires the explicit --allow-insecure-lan-http opt-in for
               cleartext HTTP (see docs/lan-team-setup.md).
  pair create  Mint a short-lived, single-use pairing code for a new node.
  nodes        List registered team nodes and their advertised coding agents.
  status       Show health, projects, nodes, and active claims.
  overview     Unified multi-Mac parallelism & health overview (nodes,
               per-project task/claim/proposal counts, totals).

Options:
  --host <host>            Bind host (default 127.0.0.1, or 0.0.0.0 with --lan).
  --lan                    Allow LAN binding and print LAN listening URLs.
                           Enables TLS by default (--tls-pin pairing).
  --tls                    Enable auto-generated TLS (default with --lan;
                           also works on loopback 127.0.0.1 for tests).
  --no-tls                 Disable TLS (plaintext HTTP). With --lan or a
                           non-loopback --host this additionally requires
                           --allow-insecure-lan-http.
  --allow-insecure-lan-http
                           Explicitly accept plaintext HTTP on the LAN when
                           TLS is disabled with --no-tls: bearer tokens and
                           pairing codes travel in cleartext. Prefer the
                           encrypted direct LAN (default TLS) or loopback
                           binding plus an SSH tunnel.
  --port <port>            Listen port (default 4310; 0 picks a free port).
  --data-dir <dir>         Durable state directory (default ~/.intentmeans/lan-data).
  --model-db <dir>         LAN-owned full-model PGLite copy to serve as the
                           single authoritative writable store (default
                           <data-dir>/model-db when it exists; see
                           scripts/lan-model.mjs import and docs/lan-full-model.md).
  --projects <a,b,c>       Projects to seed idempotently on boot.
  --server <url>           Coordinator URL (default https://127.0.0.1:4310 when
                           <data-dir>/lan-tls.crt exists, else
                           http://127.0.0.1:4310).
  --advertise-url <url>    URL printed in the join command for pair create.
  --tls-cert <base64url>   Pinned TLS certificate as compact base64url DER
                           (or a PEM file path). Defaults to
                           <data-dir>/lan-tls.crt when talking to an
                           https:// server; the exact certificate is pinned
                           with rejectUnauthorized: true.
  --tls-pin <sha256:...>   Expected TLS certificate SHA-256 fingerprint
                           (optional cross-check for --tls-cert).
                           Defaults to the <data-dir>/lan-tls.crt fingerprint
                           when talking to an https:// server.
  --ttl <seconds>          Pairing-code lifetime in seconds (default 300).
  --json                   Print machine-readable JSON.
  -h, --help               Show this help.
`;

const DEFAULT_PROJECTS = ['openclinxr', 'opencloudxr', 'intent-means'];
const VALUE_ALIASES = new Map([
  ['host', 'host'],
  ['hostname', 'host'],
  ['port', 'port'],
  ['data-dir', 'data-dir'],
  ['datadir', 'data-dir'],
  ['dataDir', 'data-dir'],
  ['projects', 'projects'],
  ['seed-projects', 'projects'],
  ['model-db', 'model-db'],
  ['modelDb', 'model-db'],
  ['model-db-dir', 'model-db'],
  ['modelDbDir', 'model-db'],
  ['server', 'server'],
  ['server-url', 'server'],
  ['serverUrl', 'server'],
  ['url', 'server'],
  ['base-url', 'server'],
  ['advertise-url', 'advertise-url'],
  ['advertise', 'advertise-url'],
  ['advertised-url', 'advertise-url'],
  ['ttl', 'ttl'],
  ['ttl-seconds', 'ttl'],
  ['ttlSeconds', 'ttl'],
  ['expires-in', 'ttl'],
  ['tls-pin', 'tls-pin'],
  ['tlsPin', 'tls-pin'],
  ['tls-fingerprint', 'tls-pin'],
  ['tlsFingerprint', 'tls-pin'],
  ['tls-cert', 'tls-cert'],
  ['tlsCert', 'tls-cert'],
  ['tls-cert-pem', 'tls-cert'],
]);
const BOOLEAN_FLAGS = new Set(['lan', 'tls', 'no-tls', 'allow-insecure-lan-http', 'json', 'help']);
const COMMAND_VALUES = {
  serve: new Set(['host', 'port', 'data-dir', 'projects', 'model-db']),
  pair: new Set(['server', 'advertise-url', 'data-dir', 'ttl', 'port', 'tls-pin', 'tls-cert']),
  nodes: new Set(['server', 'data-dir', 'port', 'tls-pin', 'tls-cert']),
  status: new Set(['server', 'data-dir', 'port', 'tls-pin', 'tls-cert']),
  overview: new Set(['server', 'data-dir', 'port', 'tls-pin', 'tls-cert']),
};

class UsageError extends Error {}

let kernelPromise;
function loadKernel() {
  kernelPromise ??= import(new URL('../packages/kernel/dist/index.js', import.meta.url).href).catch(
    (error) => {
      throw new Error(
        `Failed to load ../packages/kernel/dist/index.js (${error instanceof Error ? error.message : String(error)}). ` +
          'Build the kernel first: pnpm --filter @intentmeans/kernel build',
      );
    },
  );
  return kernelPromise;
}

function expandHome(target) {
  if (target === '~') {
    return homedir();
  }
  if (target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(homedir(), target.slice(2));
  }
  return target;
}

function parseFlags(rest, command) {
  const allowed = COMMAND_VALUES[command];
  const values = {};
  const booleans = new Set();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? '';
    if (token === '-h' || token === '--help') {
      booleans.add('help');
      continue;
    }
    if (!token.startsWith('--') || token === '--') {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(rawName)) {
      if (inline === undefined || inline === 'true') {
        booleans.add(rawName);
      } else if (inline !== 'false') {
        throw new UsageError(`Option --${rawName} does not take a value: ${inline}`);
      }
      continue;
    }
    const canonical = VALUE_ALIASES.get(rawName);
    if (canonical === undefined || !allowed.has(canonical)) {
      throw new UsageError(`Unknown option for ${command}: --${rawName}`);
    }
    let value = inline;
    if (value === undefined) {
      i += 1;
      value = rest[i];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`Missing value for --${rawName}`);
      }
    }
    if (value === '') {
      throw new UsageError(`Missing value for --${rawName}`);
    }
    values[canonical] = value;
  }
  return { values, booleans };
}

function parseArgs(argv) {
  if (argv.length === 0) {
    return { command: 'serve', values: {}, booleans: new Set() };
  }
  const [first, ...tail] = argv;
  if (first === '--help' || first === '-h' || first === 'help') {
    return { command: '__help', values: {}, booleans: new Set(['help']) };
  }
  if (first.startsWith('-')) {
    const { values, booleans } = parseFlags(argv, 'serve');
    return { command: booleans.has('help') ? '__help' : 'serve', values, booleans };
  }
  if (first === 'pair-create' || first === 'pair_create') {
    const { values, booleans } = parseFlags(tail, 'pair');
    return { command: booleans.has('help') ? '__help' : 'pair', values, booleans };
  }
  if (first === 'pair') {
    const sub = tail[0];
    let rest;
    if (sub === 'create') {
      rest = tail.slice(1);
    } else if (sub === undefined || sub.startsWith('-')) {
      rest = tail;
    } else {
      throw new UsageError(`Unknown pair subcommand: ${sub} (expected "create")`);
    }
    const { values, booleans } = parseFlags(rest, 'pair');
    return { command: booleans.has('help') ? '__help' : 'pair', values, booleans };
  }
  if (first === 'serve' || first === 'nodes' || first === 'status' || first === 'overview') {
    const { values, booleans } = parseFlags(tail, first);
    return { command: booleans.has('help') ? '__help' : first, values, booleans };
  }
  throw new UsageError(`Unknown command: ${first}`);
}

function defaultDataDir() {
  return path.join(homedir(), '.intentmeans', 'lan-data');
}

function resolveDataDir(values) {
  const raw = values['data-dir'];
  return raw !== undefined && raw.trim() !== ''
    ? path.resolve(expandHome(raw.trim()))
    : defaultDataDir();
}

function normalizeServerUrl(raw) {
  return raw.trim().replace(/\/+$/g, '');
}

function localTlsCertPem(kernel, dataDir) {
  const certPath = path.join(dataDir, 'lan-tls.crt');
  if (!existsSync(certPath)) {
    return null;
  }
  // Canonicalize through the kernel decoder (validates a real X.509 cert).
  return kernel.decodeCertDerBase64Url(readFileSync(certPath, 'utf8'));
}

// Resolve a --tls-cert value: inline PEM, compact base64url DER, or a path
// to a file containing either. Returns canonical PEM.
function resolveTlsCertInput(kernel, raw) {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return kernel.decodeCertDerBase64Url(trimmed);
  }
  const candidate = path.resolve(expandHome(trimmed));
  if (existsSync(candidate)) {
    const contents = readFileSync(candidate, 'utf8').trim();
    return kernel.decodeCertDerBase64Url(contents);
  }
  return kernel.decodeCertDerBase64Url(trimmed);
}

// Owner-side server resolution: when --server is not passed and a local
// TLS certificate exists in --data-dir, talk to https://127.0.0.1:<port>
// pinned to that exact certificate (rejectUnauthorized: true + ca pin);
// otherwise fall back to loopback HTTP (the SSH-tunnel setup). An explicit
// --tls-cert overrides the local certificate, and an explicit --tls-pin is
// a fingerprint cross-check; both require an https:// server URL.
function resolveOwnerServer(values, kernel, dataDir) {
  const serverWasExplicit = typeof values.server === 'string' && values.server.trim() !== '';
  const localCertPem = localTlsCertPem(kernel, dataDir);
  const localFingerprint =
    localCertPem !== null ? kernel.computeCertFingerprintSha256(localCertPem) : null;
  const explicitPinRaw =
    typeof values['tls-pin'] === 'string' && values['tls-pin'].trim() !== ''
      ? values['tls-pin'].trim()
      : null;
  const explicitCertRaw =
    typeof values['tls-cert'] === 'string' && values['tls-cert'].trim() !== ''
      ? values['tls-cert'].trim()
      : null;
  const hasHttpsPinMaterial =
    localFingerprint !== null || explicitPinRaw !== null || explicitCertRaw !== null;
  let serverUrl;
  if (serverWasExplicit) {
    serverUrl = normalizeServerUrl(values.server);
  } else if (values.port !== undefined) {
    const port = parsePortValue(values.port);
    serverUrl = `${hasHttpsPinMaterial ? 'https' : 'http'}://127.0.0.1:${port}`;
  } else {
    serverUrl = `${hasHttpsPinMaterial ? 'https' : 'http'}://127.0.0.1:4310`;
  }
  let isHttps = false;
  try {
    isHttps = new URL(serverUrl).protocol === 'https:';
  } catch {
    isHttps = false;
  }
  if ((explicitPinRaw !== null || explicitCertRaw !== null) && !isHttps) {
    throw new Error(
      `--tls-cert/--tls-pin requires an https:// server URL (got "${serverUrl}"). ` +
        'Use the https:// URL printed by `serve --lan` / `serve --tls`, or drop --tls-cert/--tls-pin for loopback HTTP over an SSH tunnel.',
    );
  }
  const explicitPin =
    explicitPinRaw !== null ? kernel.normalizeCertFingerprintSha256(explicitPinRaw) : null;
  let tlsCertPem = null;
  let tlsFingerprint = null;
  if (explicitCertRaw !== null) {
    tlsCertPem = resolveTlsCertInput(kernel, explicitCertRaw);
    tlsFingerprint = kernel.computeCertFingerprintSha256(tlsCertPem);
    if (explicitPin !== null && explicitPin !== tlsFingerprint) {
      throw new Error(
        `TLS certificate fingerprint mismatch: --tls-pin ${explicitPin} does not match --tls-cert fingerprint ${tlsFingerprint}`,
      );
    }
  } else if (isHttps) {
    tlsCertPem = localCertPem;
    tlsFingerprint = explicitPin ?? localFingerprint;
    if (
      tlsCertPem !== null &&
      explicitPin !== null &&
      kernel.computeCertFingerprintSha256(tlsCertPem) !== explicitPin
    ) {
      throw new Error(
        `TLS certificate fingerprint mismatch: --tls-pin ${explicitPin} does not match the certificate in <data-dir>/lan-tls.crt (${kernel.computeCertFingerprintSha256(tlsCertPem)})`,
      );
    }
  }
  return { serverUrl, tlsFingerprint, tlsCertPem, serverWasExplicit };
}

function isSafeOwnerTokenServerUrl(serverUrl) {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (parsed.protocol !== 'http:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

// The owner bearer token must never traverse a plaintext non-loopback
// HTTP URL. Owner-authenticated subcommands call this before reading or
// sending the token; https:// or loopback http:// is required.
function assertOwnerTokenTransportAllowed(serverUrl) {
  if (!isSafeOwnerTokenServerUrl(serverUrl)) {
    throw new Error(
      `Refusing to send the owner token to non-loopback HTTP server "${serverUrl}". ` +
        'Use a loopback URL (http://127.0.0.1:<port>, http://localhost:<port>, or http://[::1]:<port>), ' +
        'an https:// URL, or an SSH tunnel forwarding to the coordinator loopback port.',
    );
  }
}

function parsePortValue(raw) {
  if (!/^\d+$/.test(raw.trim())) {
    throw new UsageError(`Invalid --port: expected an integer 0-65535, got ${raw}`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UsageError(`Invalid --port: expected an integer 0-65535, got ${raw}`);
  }
  return port;
}

function parsePositiveInt(name, raw, fallback) {
  if (raw === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(raw.trim()) || Number(raw) <= 0) {
    throw new UsageError(`Invalid --${name}: expected a positive integer, got ${raw}`);
  }
  return Number(raw);
}

function parseProjects(values) {
  if (values.projects === undefined) {
    return [...DEFAULT_PROJECTS];
  }
  const list = values.projects
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return [...new Set(list)];
}

function lanIPv4Addresses() {
  const addresses = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (isV4 && !entry.internal && entry.address !== '127.0.0.1') {
        addresses.push(entry.address);
      }
    }
  }
  return [...new Set(addresses)];
}

function readOwnerToken(dataDir) {
  const tokenPath = path.join(dataDir, 'owner-token.txt');
  let token;
  try {
    token = readFileSync(tokenPath, 'utf8').trim();
  } catch {
    throw new Error(
      `Owner token file not found at ${tokenPath}. Start the server first with the same --data-dir ` +
        '(the token file is created on first boot and is never printed).',
    );
  }
  if (token === '') {
    throw new Error(`Owner token file at ${tokenPath} is empty.`);
  }
  return token;
}

// Strip ANSI escape sequences and replace terminal control characters
// (\r, \n, \t, \x00-\x1f, \x7f) with spaces so untrusted server-supplied
// strings (node/agent names, host attributes, ...) cannot forge extra
// terminal lines or smuggle escape sequences into human-readable output.
function sanitizeTerminal(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value);
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      // Skip an ANSI escape sequence: CSI (ESC [ ... final byte), OSC
      // (ESC ] ... BEL or ESC \), or a short ESC sequence of intermediate
      // bytes (0x20-0x2f) followed by one final printable byte.
      const next = text[index + 1];
      if (next === '[') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner >= 0x40 && inner <= 0x7e) {
            break;
          }
        }
        index -= 1;
      } else if (next === ']') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner === 0x07 || (inner === 0x1b && text[index] === '\\')) {
            if (inner === 0x1b) {
              index += 1;
            }
            break;
          }
        }
        index -= 1;
      } else if (next !== undefined) {
        let cursor = index + 1;
        while (cursor < text.length) {
          const inner = text.charCodeAt(cursor);
          if (inner >= 0x20 && inner <= 0x2f) {
            cursor += 1;
            continue;
          }
          if (inner >= 0x30 && inner <= 0x7e) {
            cursor += 1;
          }
          break;
        }
        index = cursor - 1;
      }
      continue;
    }
    result += code < 0x20 || code === 0x7f ? ' ' : text[index];
  }
  return result;
}

function formatError(error) {
  if (error !== null && typeof error === 'object') {
    const record = error;
    const status = typeof record.status === 'number' ? record.status : undefined;
    const body = record.body !== null && typeof record.body === 'object' ? record.body : undefined;
    const bodyMessage =
      body !== undefined && typeof body.message === 'string' ? body.message : undefined;
    const message = bodyMessage ?? (error instanceof Error ? error.message : String(error));
    return sanitizeTerminal(status !== undefined ? `${message} (status ${status})` : message);
  }
  return sanitizeTerminal(error);
}

function formatAgents(agents) {
  if (!Array.isArray(agents) || agents.length === 0) {
    return '(none advertised)';
  }
  return agents
    .map((agent) => {
      const parts = [
        agent.installed ? 'installed' : 'not installed',
        agent.signedIn ? 'signed-in' : 'not signed-in',
      ];
      if (agent.canDelegate) {
        parts.push('can delegate');
      }
      const label = typeof agent.displayName === 'string' ? agent.displayName : agent.id;
      return `${sanitizeTerminal(label)} (${sanitizeTerminal(agent.id)}: ${parts.join(', ')})`;
    })
    .join(', ');
}

function printNodesHuman(nodes) {
  console.log(`Nodes (${nodes.length}):`);
  if (nodes.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const node of nodes) {
    const where = [node.hostname, node.platform, node.arch]
      .filter(Boolean)
      .map((part) => sanitizeTerminal(part))
      .join('/');
    console.log(
      `  ${sanitizeTerminal(node.nodeName ?? node.name ?? 'unknown-node')} (${sanitizeTerminal(node.nodeId ?? node.id)}) ` +
        `role=${sanitizeTerminal(node.role)}${where === '' ? '' : ` host=${where}`}`,
    );
    console.log(`    agents: ${formatAgents(node.agents)}`);
    if (node.lastSeenAt !== undefined) {
      console.log(`    last seen: ${sanitizeTerminal(node.lastSeenAt)}`);
    }
  }
}

function printOverviewHuman(overview) {
  console.log(`Team overview at ${sanitizeTerminal(overview?.generatedAt ?? '')}`.trimEnd());
  const nodes = overview?.nodes ?? {};
  const items = Array.isArray(nodes.items) ? nodes.items : [];
  console.log(
    `Nodes: ${sanitizeTerminal(nodes.total ?? items.length)} total, ${sanitizeTerminal(nodes.online ?? 0)} online, ${sanitizeTerminal(nodes.stale ?? 0)} stale`,
  );
  if (items.length === 0) {
    console.log('  (none)');
  } else {
    for (const node of items) {
      const label = sanitizeTerminal(node.label ?? node.nodeName ?? node.name ?? 'unknown-node');
      const hostname = sanitizeTerminal(node.hostname ?? '');
      console.log(
        `  ${label}${hostname !== '' && hostname !== label ? ` (${hostname})` : ''} ` +
          `(${sanitizeTerminal(node.nodeId ?? node.id)}) role=${sanitizeTerminal(node.role)} ` +
          `agents=${sanitizeTerminal(node.agentsCount ?? 0)} stale=${node.stale ? 'true' : 'false'} ` +
          `lastSeenAt=${sanitizeTerminal(node.lastSeenAt ?? '')}`.trimEnd(),
      );
      if (node.capacity !== undefined && node.capacity !== null) {
        const capacity = node.capacity;
        const pools = Array.isArray(capacity.pools)
          ? capacity.pools
              .map(
                (pool) =>
                  `${sanitizeTerminal(pool.pool)} ${sanitizeTerminal(pool.active)}/${sanitizeTerminal(pool.size)} active, ${sanitizeTerminal(pool.waiting)} waiting`,
              )
              .join('; ')
          : '';
        console.log(
          `    capacity: cpu=${sanitizeTerminal(capacity.cpuCount)} load1m=${sanitizeTerminal(capacity.loadAvg1m)} ` +
            `activeSlots=${sanitizeTerminal(capacity.activeSlots)} waiting=${sanitizeTerminal(capacity.waitingJobs)} ` +
            `quiesced=${capacity.quiesced ? 'yes' : 'no'}${pools === '' ? '' : ` pools=[${pools}]`}`,
        );
      }
    }
  }
  const projects = Array.isArray(overview?.projects) ? overview.projects : [];
  console.log(`Projects (${projects.length}):`);
  if (projects.length === 0) {
    console.log('  (none)');
  } else {
    for (const project of projects) {
      console.log(
        `  ${sanitizeTerminal(project.projectId ?? project.id)} (${sanitizeTerminal(project.name ?? '')}): ` +
          `open=${sanitizeTerminal(project.open ?? 0)} claimed=${sanitizeTerminal(project.claimed ?? 0)} ` +
          `expiredLeases=${sanitizeTerminal(project.expiredLeases ?? 0)} completed=${sanitizeTerminal(project.completed ?? 0)} ` +
          `failed=${sanitizeTerminal(project.failed ?? 0)} activeFileClaims=${sanitizeTerminal(project.activeFileClaims ?? 0)} ` +
          `claimedFiles=${sanitizeTerminal(project.claimedFilesCount ?? 0)} openProposals=${sanitizeTerminal(project.openProposals ?? 0)} ` +
          `latestSeq=${sanitizeTerminal(project.latestEventSeq ?? project.latestSeq ?? project.seq ?? 0)}`,
      );
    }
  }
  const totals = overview?.totals ?? {};
  console.log(
    `Totals: open=${sanitizeTerminal(totals.open ?? 0)} claimed=${sanitizeTerminal(totals.claimed ?? 0)} ` +
      `expiredLeases=${sanitizeTerminal(totals.expiredLeases ?? 0)} completed=${sanitizeTerminal(totals.completed ?? 0)} ` +
      `failed=${sanitizeTerminal(totals.failed ?? 0)} activeFileClaims=${sanitizeTerminal(totals.activeFileClaims ?? 0)}`,
  );
}

async function runServe(values, booleans) {
  const port = values.port !== undefined ? parsePortValue(values.port) : 4310;
  const lan = booleans.has('lan');
  const explicitHost =
    typeof values.host === 'string' && values.host.trim() !== '' ? values.host.trim() : undefined;
  const host = explicitHost ?? (lan ? '0.0.0.0' : '127.0.0.1');
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  const wantsLan = lan || !isLoopback;
  const allowInsecureLanHttp = booleans.has('allow-insecure-lan-http');
  // Encrypted direct LAN by default: --lan (or any non-loopback --host)
  // enables auto-generated TLS unless --no-tls is passed, and --tls enables
  // it on loopback too. Plain loopback serve without --tls stays HTTP for
  // the SSH-tunnel setup. Only an explicit --no-tls LAN bind is cleartext,
  // and that fails closed without --allow-insecure-lan-http.
  const noTls = booleans.has('no-tls');
  const tlsEnabled = noTls ? false : booleans.has('tls') || wantsLan;
  if (wantsLan && !tlsEnabled && !allowInsecureLanHttp) {
    throw new Error(
      `Refusing to bind the LAN team server to non-loopback host "${sanitizeTerminal(host)}" over plaintext HTTP (--no-tls) without --allow-insecure-lan-http. ` +
        'Bearer tokens and pairing codes would travel in cleartext on the LAN. ' +
        'Safer default: serve --lan without --no-tls (auto-generated TLS + sha256 certificate pinning, no tunnel needed), ' +
        'or bind loopback only (serve --port 4310 without --lan or a non-loopback --host) and join through an SSH tunnel ' +
        '(ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4310:127.0.0.1:4310 <m1-host>, then join http://127.0.0.1:4310). ' +
        'Pass --allow-insecure-lan-http explicitly only on an isolated private LAN where cleartext HTTP is acceptable (see docs/lan-team-setup.md).',
    );
  }
  if (allowInsecureLanHttp && !tlsEnabled) {
    console.error(
      'Warning: --allow-insecure-lan-http with --no-tls: bearer tokens and pairing codes travel in cleartext HTTP on the LAN. ' +
        'Use only on an isolated private LAN; prefer encrypted direct LAN (serve --lan, TLS by default) or loopback binding plus an SSH tunnel (see docs/lan-team-setup.md).',
    );
  }
  const kernel = await loadKernel();
  const allowLan = lan || !isLoopback;
  const dataDir = resolveDataDir(values);
  const projects = parseProjects(values);

  const modelDbRaw = values['model-db'];
  const server = kernel.createLanTeamServer({
    host,
    port,
    dataDir,
    allowLan,
    seedProjects: projects,
    tls: tlsEnabled,
    allowCleartextHttp: allowInsecureLanHttp && !tlsEnabled,
    ...(typeof modelDbRaw === 'string' && modelDbRaw.trim() !== ''
      ? { modelDb: path.resolve(expandHome(modelDbRaw.trim())) }
      : {}),
  });
  attachAgentDm(server, { dataDir });
  attachMissionBriefs(server, { dataDir });
  try {
    await server.listen();
  } catch (error) {
    throw new Error(formatError(error));
  }
  const boundPort = server.port;
  console.log(`IntentMeans LAN team server listening on ${sanitizeTerminal(server.url)}`);
  console.log(`Listening URL: ${sanitizeTerminal(server.url)}`);
  console.log(`Data dir: ${sanitizeTerminal(dataDir)}`);
  console.log(
    `Projects: ${projects.length > 0 ? projects.map((project) => sanitizeTerminal(project)).join(', ') : '(none)'}`,
  );
  if (typeof server.modelDbDir === 'string') {
    console.log(`Model DB: ${sanitizeTerminal(server.modelDbDir)}`);
  }
  if (tlsEnabled && typeof server.tlsFingerprint === 'string') {
    console.log(`TLS certificate fingerprint: ${sanitizeTerminal(server.tlsFingerprint)}`);
    console.log(`TLS fingerprint: ${sanitizeTerminal(server.tlsFingerprint)}`);
  }
  const onLan = lan || !isLoopback;
  if (onLan) {
    const protocol =
      typeof server.protocol === 'string' ? server.protocol : tlsEnabled ? 'https' : 'http';
    const lanAddresses = lanIPv4Addresses();
    const urls = [];
    if (!isLoopback && host !== '0.0.0.0' && host !== '::') {
      urls.push(`${protocol}://${host}:${boundPort}`);
    }
    for (const ip of lanAddresses) {
      const url = `${protocol}://${ip}:${boundPort}`;
      if (!urls.includes(url)) {
        urls.push(url);
      }
    }
    if (urls.length > 0) {
      console.log('LAN address(es):');
      for (const url of urls) {
        console.log(`  ${sanitizeTerminal(url)}`);
      }
      console.log(`LAN listening URL: ${sanitizeTerminal(urls[0])}`);
    } else {
      console.log('No LAN IPv4 address detected on this host.');
    }
  }

  await new Promise((resolve) => {
    let finished = false;
    const shutdown = (signal) => {
      if (finished) {
        return;
      }
      finished = true;
      console.log(`Received ${signal}; shutting down LAN team server.`);
      resolve();
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    server.server?.once?.('error', () => shutdown('error'));
  });
  await server.close().catch(() => undefined);
}

async function runPairCreate(values, booleans) {
  const kernel = await loadKernel();
  const ttl = parsePositiveInt('ttl', values.ttl, 300);
  const dataDir = resolveDataDir(values);
  const { serverUrl, tlsFingerprint, tlsCertPem, serverWasExplicit } = resolveOwnerServer(
    values,
    kernel,
    dataDir,
  );
  let advertiseUrl;
  if (typeof values['advertise-url'] === 'string' && values['advertise-url'].trim() !== '') {
    advertiseUrl = normalizeServerUrl(values['advertise-url']);
  } else {
    advertiseUrl = serverUrl;
    try {
      const parsed = new URL(serverUrl);
      const [firstLan] = lanIPv4Addresses();
      if (firstLan !== undefined && (parsed.hostname === '0.0.0.0' || parsed.hostname === '::')) {
        parsed.hostname = firstLan;
        advertiseUrl = normalizeServerUrl(parsed.toString());
      } else if (
        firstLan !== undefined &&
        !serverWasExplicit &&
        tlsFingerprint !== null &&
        parsed.protocol === 'https:'
      ) {
        // Defaulted loopback HTTPS server (serve --lan): advertise the LAN
        // address so the other Mac can paste the join command directly.
        parsed.hostname = firstLan;
        advertiseUrl = normalizeServerUrl(parsed.toString());
      }
    } catch {
      // Keep the operator-supplied server URL as the advertise URL.
    }
  }
  assertOwnerTokenTransportAllowed(serverUrl);
  const ownerToken = readOwnerToken(dataDir);
  const client = new kernel.LanTeamClient({
    serverUrl,
    token: ownerToken,
    nodeId: 'owner',
    role: 'owner',
    tlsFingerprint,
    tlsCertPem,
  });
  const result = await client.request('/api/lan/pair', {
    method: 'POST',
    body: { ttlSeconds: ttl },
  });
  const code = typeof result?.code === 'string' ? result.code : '';
  if (code === '') {
    throw new Error('Pair creation response did not include a pairing code');
  }
  const expiresAt = typeof result.expiresAt === 'string' ? result.expiresAt : '';
  let advertiseIsHttps = false;
  try {
    advertiseIsHttps = new URL(advertiseUrl).protocol === 'https:';
  } catch {
    advertiseIsHttps = false;
  }
  const tlsCert =
    tlsCertPem !== null && advertiseIsHttps ? kernel.encodeCertDerBase64Url(tlsCertPem) : null;
  const joinCommand =
    `node scripts/lan-join.mjs --server ${advertiseUrl} --code ${code}` +
    (tlsCert !== null ? ` --tls-cert ${tlsCert}` : '');
  if (booleans.has('json')) {
    console.log(
      JSON.stringify(
        {
          pairingId: result.pairingId,
          code,
          pairingCode: code,
          expiresAt,
          ...(typeof result.expiresAtMs === 'number' ? { expiresAtMs: result.expiresAtMs } : {}),
          role: typeof result.role === 'string' ? result.role : 'agent-worker',
          ttlSeconds: ttl,
          serverUrl,
          advertiseUrl,
          tlsCert,
          tlsCertPem: tlsCertPem !== null && advertiseIsHttps ? tlsCertPem : null,
          tlsFingerprint,
          joinCommand,
          command: joinCommand,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`Pairing code: ${sanitizeTerminal(code)}`);
  console.log(`Expires at: ${sanitizeTerminal(expiresAt)}`);
  if (tlsFingerprint !== null) {
    console.log(`TLS fingerprint: ${sanitizeTerminal(tlsFingerprint)}`);
  }
  console.log('Ready-to-copy join command:');
  console.log(sanitizeTerminal(joinCommand));
}

async function runNodes(values, booleans) {
  const kernel = await loadKernel();
  const dataDir = resolveDataDir(values);
  const { serverUrl, tlsFingerprint, tlsCertPem } = resolveOwnerServer(values, kernel, dataDir);
  assertOwnerTokenTransportAllowed(serverUrl);
  const ownerToken = readOwnerToken(dataDir);
  const client = new kernel.LanTeamClient({
    serverUrl,
    token: ownerToken,
    nodeId: 'owner',
    role: 'owner',
    tlsFingerprint,
    tlsCertPem,
  });
  const nodes = await client.listNodes();
  if (booleans.has('json')) {
    console.log(JSON.stringify({ nodes }, null, 2));
    return;
  }
  printNodesHuman(nodes);
}

async function runOverview(values, booleans) {
  const kernel = await loadKernel();
  const dataDir = resolveDataDir(values);
  const { serverUrl, tlsFingerprint, tlsCertPem } = resolveOwnerServer(values, kernel, dataDir);
  assertOwnerTokenTransportAllowed(serverUrl);
  const ownerToken = readOwnerToken(dataDir);
  const client = new kernel.LanTeamClient({
    serverUrl,
    token: ownerToken,
    nodeId: 'owner',
    role: 'owner',
    tlsFingerprint,
    tlsCertPem,
  });
  let overview;
  if (typeof client.getTeamOverview === 'function') {
    overview = await client.getTeamOverview();
  } else {
    const result = await client.request('/api/team/overview');
    overview = result?.overview ?? result;
  }
  if (booleans.has('json')) {
    console.log(JSON.stringify({ ...overview, overview }, null, 2));
    return;
  }
  printOverviewHuman(overview);
}

async function runStatus(values, booleans) {
  const kernel = await loadKernel();
  const dataDir = resolveDataDir(values);
  const { serverUrl, tlsFingerprint, tlsCertPem } = resolveOwnerServer(values, kernel, dataDir);
  assertOwnerTokenTransportAllowed(serverUrl);
  const ownerToken = readOwnerToken(dataDir);
  const client = new kernel.LanTeamClient({
    serverUrl,
    token: ownerToken,
    nodeId: 'owner',
    role: 'owner',
    tlsFingerprint,
    tlsCertPem,
  });
  const isHttps = new URL(serverUrl).protocol === 'https:';
  if (isHttps && tlsCertPem === null) {
    throw new Error(
      'Refusing to contact the https:// LAN team server without a pinned TLS certificate. ' +
        'Pass --tls-cert <base64url-der> or use the same --data-dir as the server (its lan-tls.crt is pinned automatically).',
    );
  }
  const healthResponse = isHttps
    ? await kernel.pinnedFetch(`${serverUrl}/health`, {}, tlsCertPem, tlsFingerprint)
    : await fetch(`${serverUrl}/health`);
  const healthText = await healthResponse.text();
  let health;
  try {
    health = JSON.parse(healthText);
  } catch {
    health = { raw: healthText };
  }
  if (!healthResponse.ok) {
    throw new Error(`Health check failed (status ${healthResponse.status})`);
  }
  const projects = await client.listProjects();
  const nodes = await client.listNodes();
  const claims = [];
  for (const project of projects) {
    const projectClaims = await client.listClaims(project.id);
    for (const claim of projectClaims) {
      claims.push({ ...claim, projectId: claim.projectId ?? project.id });
    }
  }
  // Project list and sequence info come from the authenticated
  // /api/lan/projects endpoint, not from the minimal unauthenticated
  // /health payload (which carries only { ok: true, status: 'ok' }).
  const latestSeqByProject = {};
  for (const project of projects) {
    latestSeqByProject[project.id] = project.latestSeq ?? project.seq ?? 0;
  }
  if (booleans.has('json')) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          status: typeof health.status === 'string' ? health.status : 'ok',
          health,
          serverUrl,
          projects,
          nodes,
          claims,
          activeClaims: claims,
          latestSeqByProject,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`Status: ok (${sanitizeTerminal(serverUrl)})`);
  console.log(`Projects (${projects.length}):`);
  if (projects.length === 0) {
    console.log('  (none)');
  } else {
    for (const project of projects) {
      console.log(
        `  ${sanitizeTerminal(project.id)} (${sanitizeTerminal(project.name)}) latestSeq=${sanitizeTerminal(project.latestSeq ?? project.seq ?? 0)}`,
      );
    }
  }
  printNodesHuman(nodes);
  console.log(`Active claims (${claims.length}):`);
  if (claims.length === 0) {
    console.log('  (none)');
  } else {
    for (const claim of claims) {
      console.log(
        `  ${sanitizeTerminal(claim.id)} project=${sanitizeTerminal(claim.projectId)} agent=${sanitizeTerminal(claim.agentId)} ` +
          `branch=${sanitizeTerminal(claim.branch ?? '')} files=${(claim.files ?? []).map((file) => sanitizeTerminal(file)).join(', ')}`,
      );
    }
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === '__help') {
    console.log(USAGE);
    return;
  }
  if (parsed.command === 'serve') {
    await runServe(parsed.values, parsed.booleans);
  } else if (parsed.command === 'pair') {
    await runPairCreate(parsed.values, parsed.booleans);
  } else if (parsed.command === 'nodes') {
    await runNodes(parsed.values, parsed.booleans);
  } else if (parsed.command === 'status') {
    await runStatus(parsed.values, parsed.booleans);
  } else if (parsed.command === 'overview') {
    await runOverview(parsed.values, parsed.booleans);
  } else {
    throw new UsageError(`Unknown command: ${parsed.command}`);
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`Error: ${sanitizeTerminal(error.message)}`);
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    console.error(`Error: ${formatError(error)}`);
    process.exitCode = 1;
  }
}
