#!/usr/bin/env node
/**
 * Join an IntentMeans LAN team as an agent-worker node.
 *
 * Detects locally installed coding agents without reading or transmitting
 * credentials, exchanges a short-lived pairing code for a per-node bearer
 * credential via LanTeamClient.join, and saves it to a 0o600 config file
 * under a 0o700 directory. The credential value is never printed.
 */

import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';

const USAGE = `Usage:
  node scripts/lan-join.mjs --server <url> --code <CODE> [--name <nodeName>]
      [--config <path>] [--json]

Options:
  --server <url>     LAN coordinator URL, e.g. http://192.168.1.10:4310 (required).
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

function formatError(error) {
  if (error !== null && typeof error === 'object') {
    const status = typeof error.status === 'number' ? error.status : undefined;
    const body = error.body !== null && typeof error.body === 'object' ? error.body : undefined;
    const bodyMessage =
      body !== undefined && typeof body.message === 'string' ? body.message : undefined;
    const message = bodyMessage ?? (error instanceof Error ? error.message : String(error));
    return status !== undefined ? `${message} (status ${status})` : message;
  }
  return String(error);
}

async function main() {
  const { values, booleans } = parseArgs(process.argv.slice(2));
  if (booleans.has('help')) {
    console.log(USAGE);
    return;
  }
  const kernel = await loadKernel();
  const serverUrl = requireValue(values, 'server').trim().replace(/\/+$/g, '');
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

  const joined = await kernel.LanTeamClient.join({
    serverUrl,
    code,
    nodeName,
    report,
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
  };
  if (booleans.has('json')) {
    console.log(JSON.stringify(publicResult, null, 2));
    return;
  }
  console.log(`Joined LAN team server ${serverUrl}`);
  console.log(`Node: ${nodeName} (${nodeId})`);
  console.log(`Role: ${role}`);
  console.log(`Config saved to: ${configPath}`);
}

try {
  await main();
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`Error: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    console.error(`Error: ${formatError(error)}`);
    process.exitCode = 1;
  }
}
