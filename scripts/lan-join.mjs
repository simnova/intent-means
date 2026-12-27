#!/usr/bin/env node
/**
 * Join an IntentMeans LAN team as an agent-worker node.
 *
 * Detects locally installed coding agents without reading or transmitting
 * credentials, exchanges a short-lived pairing code for a per-node bearer
 * credential via LanTeamClient.join, and saves it to a 0o600 config file
 * under a 0o700 directory. The credential value is never printed.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';

const USAGE = `Usage:
  node scripts/lan-join.mjs --server <url> --code <CODE> [--tls-cert <base64url-der-or-pem-path>]
      [--tls-pin sha256:<fp>] [--name <nodeName>] [--config <path>] [--json]

Options:
  --server <url>     LAN coordinator URL, e.g. https://<lan-ip>:4310 for the
                     encrypted direct LAN (recommended) or
                     http://127.0.0.1:4310 via an SSH tunnel (required).
                     Non-loopback http:// URLs warn that pairing
                     codes/tokens travel in cleartext.
  --tls-cert <value> Pinned TLS certificate for an https:// server: compact
                     base64url DER from \`pair create\`, inline PEM, or a PEM
                     file path. The exact certificate is pinned as the sole
                     trust anchor (rejectUnauthorized: true) and its SHA-256
                     digest is checked before any HTTP is sent.
  --tls-pin <fp>     Optional TLS certificate SHA-256 fingerprint cross-check
                     (sha256:<64 hex>) for the --tls-cert value.
  --code <CODE>      Short-lived pairing code from the coordinator (required).
  --name <nodeName>  Node name advertised to the coordinator (default: hostname).
  --config <path>    Config file to write (default ~/.intentmeans/lan-node.json).
  --json             Print the join result as JSON (credential value omitted).
  -h, --help         Show this help.
`;

const VALUE_ALIASES = new Map([
  ['server', 'server'],
  ['server-url', 'server'],
  ['serverUrl', 'server'],
  ['url', 'server'],
  ['base-url', 'server'],
  ['code', 'code'],
  ['pairing-code', 'code'],
  ['pairingCode', 'code'],
  ['name', 'name'],
  ['node-name', 'name'],
  ['nodeName', 'name'],
  ['config', 'config'],
  ['config-path', 'config'],
  ['tls-pin', 'tls-pin'],
  ['tlsPin', 'tls-pin'],
  ['tls-fingerprint', 'tls-pin'],
  ['tlsFingerprint', 'tls-pin'],
  ['tls-cert', 'tls-cert'],
  ['tlsCert', 'tls-cert'],
  ['tls-cert-pem', 'tls-cert'],
]);
const BOOLEAN_FLAGS = new Set(['json', 'help']);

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

function parseArgs(argv) {
  const values = {};
  const booleans = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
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
    if (canonical === undefined) {
      throw new UsageError(`Unknown option: --${rawName}`);
    }
    let value = inline;
    if (value === undefined) {
      i += 1;
      value = argv[i];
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

function requireValue(values, name) {
  const value = values[name];
  if (value === undefined || value === '') {
    throw new UsageError(`Missing required option: --${name}`);
  }
  return value;
}

function defaultConfigPath() {
  return path.join(homedir(), '.intentmeans', 'lan-node.json');
}

// Strip ANSI escape sequences and replace terminal control characters
// (\r, \n, \t, \x00-\x1f, \x7f) with spaces so untrusted strings (node
// names, server URLs, ...) cannot forge extra terminal lines or smuggle
// escape sequences into human-readable output.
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
    const status = typeof error.status === 'number' ? error.status : undefined;
    const body = error.body !== null && typeof error.body === 'object' ? error.body : undefined;
    const bodyMessage =
      body !== undefined && typeof body.message === 'string' ? body.message : undefined;
    const message = bodyMessage ?? (error instanceof Error ? error.message : String(error));
    return sanitizeTerminal(status !== undefined ? `${message} (status ${status})` : message);
  }
  return sanitizeTerminal(error);
}

function isLoopbackHttpServerUrl(serverUrl) {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol !== 'http:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

function warnIfNonLoopbackHttp(serverUrl) {
  let protocol;
  try {
    protocol = new URL(serverUrl).protocol;
  } catch {
    return;
  }
  if (protocol !== 'http:' || isLoopbackHttpServerUrl(serverUrl)) {
    return;
  }
  console.error(
    `Warning: joining non-loopback HTTP server ${sanitizeTerminal(serverUrl)} — ` +
      'the pairing code and the issued node token will travel in cleartext over HTTP on the LAN. ' +
      'Prefer the encrypted direct LAN (https://<lan-ip>:4310 with --tls-cert <base64url-der> from `pair create`), ' +
      'or a loopback URL through an SSH tunnel: ' +
      'ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4310:127.0.0.1:4310 <m1-host>, ' +
      'then join http://127.0.0.1:4310 (see docs/lan-team-setup.md).',
  );
}

// Resolve a --tls-cert value: inline PEM, compact base64url DER, or a path
// to a file containing either. Returns canonical PEM via the kernel.
function resolveTlsCertInput(kernel, raw) {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) {
    return kernel.decodeCertDerBase64Url(trimmed);
  }
  const candidate = path.resolve(expandHome(trimmed));
  if (existsSync(candidate)) {
    return kernel.decodeCertDerBase64Url(readFileSync(candidate, 'utf8').trim());
  }
  return kernel.decodeCertDerBase64Url(trimmed);
}

async function main() {
  const { values, booleans } = parseArgs(process.argv.slice(2));
  if (booleans.has('help')) {
    console.log(USAGE);
    return;
  }
  const kernel = await loadKernel();
  const serverUrl = requireValue(values, 'server').trim().replace(/\/+$/g, '');
  warnIfNonLoopbackHttp(serverUrl);
  const code = requireValue(values, 'code').trim();
  const configPath =
    values.config !== undefined && values.config.trim() !== ''
      ? path.resolve(expandHome(values.config.trim()))
      : defaultConfigPath();
  const nodeName =
    typeof values.name === 'string' && values.name.trim() !== ''
      ? values.name.trim()
      : hostname().trim() || 'unknown-node';

  // Detection only inspects binary presence, non-empty credential/config
  // file presence, and top-level JSON key names. No credential values are
  // read into the report or transmitted.
  const report = kernel.detectLocalAgents();
  if (typeof kernel.assertNoSecretsInReport === 'function') {
    kernel.assertNoSecretsInReport(report);
  }

  let tlsFingerprint = null;
  let tlsCertPem = null;
  const hasTlsPin = typeof values['tls-pin'] === 'string' && values['tls-pin'].trim() !== '';
  const hasTlsCert = typeof values['tls-cert'] === 'string' && values['tls-cert'].trim() !== '';
  if (hasTlsPin || hasTlsCert) {
    let protocol = null;
    try {
      protocol = new URL(serverUrl).protocol;
    } catch {
      protocol = null;
    }
    if (protocol !== 'https:') {
      throw new UsageError(
        `--tls-cert/--tls-pin requires an https:// server URL (got "${serverUrl}"). ` +
          'Use the https://<lan-ip>:<port> URL and --tls-cert <base64url-der> printed by `pair create`, ' +
          'or drop --tls-cert/--tls-pin when joining loopback http:// through an SSH tunnel.',
      );
    }
    if (hasTlsCert) {
      tlsCertPem = resolveTlsCertInput(kernel, values['tls-cert']);
      tlsFingerprint = kernel.computeCertFingerprintSha256(tlsCertPem);
    }
    if (hasTlsPin) {
      const pin = kernel.normalizeCertFingerprintSha256(values['tls-pin'].trim());
      if (tlsCertPem !== null && pin !== tlsFingerprint) {
        throw new Error(
          `TLS certificate fingerprint mismatch: --tls-pin ${pin} does not match --tls-cert fingerprint ${tlsFingerprint}`,
        );
      }
      tlsFingerprint = pin;
    }
  }

  const joined = await kernel.LanTeamClient.join({
    serverUrl,
    code,
    nodeName,
    report,
    tlsFingerprint,
    tlsCertPem,
  });
  const nodeId = typeof joined.nodeId === 'string' ? joined.nodeId : joined.credentials?.nodeId;
  // The joined credential is persisted to disk only; it is never printed.
  const credential = joined.token ?? joined.credentials?.token;
  const role = typeof joined.role === 'string' ? joined.role : 'agent-worker';
  if (
    typeof nodeId !== 'string' ||
    nodeId === '' ||
    typeof credential !== 'string' ||
    credential === ''
  ) {
    throw new Error('Pairing exchange response did not include node credentials');
  }
  const joinedAt = new Date().toISOString();
  const config = {
    serverUrl,
    nodeId,
    token: credential,
    role,
    joinedAt,
    ...(tlsCertPem !== null ? { tlsCertPem } : {}),
    ...(tlsFingerprint !== null ? { tlsFingerprint } : {}),
  };

  const configDir = path.dirname(configPath);
  const configDirExisted = existsSync(configDir);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  // Only tighten a directory this invocation created. Never chmod a
  // pre-existing directory such as /tmp or the user's home directory.
  if (!configDirExisted) {
    try {
      chmodSync(configDir, 0o700);
    } catch {
      // Directory was just created with mode 0o700 where the platform allows it.
    }
  }
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Mode was already requested at creation time.
  }

  const publicResult = {
    serverUrl,
    nodeId,
    nodeName,
    role,
    joinedAt,
    config: configPath,
    ...(tlsCertPem !== null ? { tlsCertPem } : {}),
    ...(tlsFingerprint !== null ? { tlsFingerprint } : {}),
  };
  if (booleans.has('json')) {
    console.log(JSON.stringify(publicResult, null, 2));
    return;
  }
  console.log(`Joined LAN team server ${sanitizeTerminal(serverUrl)}`);
  console.log(`Node: ${sanitizeTerminal(nodeName)} (${sanitizeTerminal(nodeId)})`);
  console.log(`Role: ${sanitizeTerminal(role)}`);
  if (tlsFingerprint !== null) {
    console.log(`TLS fingerprint: ${sanitizeTerminal(tlsFingerprint)}`);
  }
  console.log(`Config saved to: ${sanitizeTerminal(configPath)}`);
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
