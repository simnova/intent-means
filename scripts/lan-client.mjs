#!/usr/bin/env node
/**
 * IntentMeans LAN team node client CLI.
 *
 * Reads the per-node config written by lan-join.mjs (default
 * ~/.intentmeans/lan-node.json), detects locally installed coding agents
 * without reading credential values, and talks to the LAN coordinator via
 * LanTeamClient. The `agents` command works offline without a config file.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const USAGE = `Usage:
  node scripts/lan-client.mjs [--config <path>] <command> [options]

Commands:
  agents [--json]
      Detect locally installed & signed-in coding agents (offline).
  heartbeat [--json]
      Re-detect local agents and heartbeat to the coordinator.
  nodes [--json]
      List all joined nodes and their advertised agents.
  projects [--json]
      List projects on the coordinator.
  claim --project <p> --branch <b> --files <f1,f2> [--worktree <w>] [--agent <id>] [--json]
      Claim files on a branch; conflicts with other nodes/agents fail.
  release --project <p> --claim <id> --version <v> [--json]
      Release a claim with optimistic-concurrency version checking.
  publish --project <p> --kind <k> --summary <s> [--json]
      Publish an update event to a project.
  poll --project <p> [--since <seq>] [--json]
      Poll project events after a sequence cursor (default 0).
  propose-intent --project <p> --title <t> --rationale <r> [--json]
      Propose an intent change for human owner approval.

Options:
  --config <path>   Node config file (default ~/.intentmeans/lan-node.json).
  --server <url>    Coordinator URL override (default from config file).
  --json            Print machine-readable JSON.
  -h, --help        Show this help.
`;

const VALUE_ALIASES = new Map([
  ['config', 'config'],
  ['config-path', 'config'],
  ['server', 'server'],
  ['server-url', 'server'],
  ['serverUrl', 'server'],
  ['url', 'server'],
  ['base-url', 'server'],
  ['project', 'project'],
  ['project-id', 'project'],
  ['branch', 'branch'],
  ['files', 'files'],
  ['paths', 'files'],
  ['path', 'files'],
  ['ttl-ms', 'ttl'],
  ['ttlMs', 'ttl'],
  ['worktree', 'worktree'],
  ['agent', 'agent'],
  ['agent-id', 'agent'],
  ['claim', 'claim'],
  ['claim-id', 'claim'],
  ['version', 'version'],
  ['expected-version', 'version'],
  ['kind', 'kind'],
  ['summary', 'summary'],
  ['message', 'summary'],
  ['symbols', 'symbols'],
  ['since', 'since'],
  ['since-seq', 'since'],
  ['title', 'title'],
  ['rationale', 'rationale'],
  ['description', 'rationale'],
  ['content', 'rationale'],
]);
const GLOBAL_VALUE_FLAGS = new Set(['config', 'server']);
const BOOLEAN_FLAGS = new Set(['json', 'help']);
const COMMAND_VALUES = {
  agents: new Set(['config', 'server']),
  heartbeat: new Set(['config', 'server']),
  nodes: new Set(['config', 'server']),
  projects: new Set(['config', 'server']),
  claim: new Set(['config', 'server', 'project', 'branch', 'files', 'worktree', 'agent', 'ttl']),
  release: new Set(['config', 'server', 'project', 'claim', 'version']),
  publish: new Set(['config', 'server', 'project', 'kind', 'summary', 'files', 'agent', 'symbols']),
  poll: new Set(['config', 'server', 'project', 'since']),
  'propose-intent': new Set(['config', 'server', 'project', 'title', 'rationale', 'agent']),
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

function readFlagValue(argv, index, rawName, inline) {
  if (inline !== undefined) {
    if (inline === '') {
      throw new UsageError(`Missing value for --${rawName}`);
    }
    return { value: inline, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`Missing value for --${rawName}`);
  }
  return { value, nextIndex: index + 1 };
}

function parseCommandFlags(rest, command) {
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
    const read = readFlagValue(rest, i, rawName, inline);
    i = read.nextIndex;
    values[canonical] = read.value;
  }
  return { values, booleans };
}

function parseArgs(argv) {
  const leading = {};
  const leadingBooleans = new Set();
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] ?? '';
    if (token === '-h' || token === '--help' || token === 'help') {
      return { command: '__help', values: leading, booleans: new Set(['help']) };
    }
    if (!token.startsWith('--')) {
      break;
    }
    const eq = token.indexOf('=');
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(rawName)) {
      if (rawName === 'help') {
        return { command: '__help', values: leading, booleans: new Set(['help']) };
      }
      if (inline === undefined || inline === 'true') {
        leadingBooleans.add(rawName);
      }
      index += 1;
      continue;
    }
    const canonical = VALUE_ALIASES.get(rawName);
    if (canonical === undefined || !GLOBAL_VALUE_FLAGS.has(canonical)) {
      throw new UsageError(`Unknown option before command: --${rawName}`);
    }
    const read = readFlagValue(argv, index, rawName, inline);
    leading[canonical] = read.value;
    index = read.nextIndex + 1;
  }
  const rawCommand = argv[index];
  if (rawCommand === undefined) {
    throw new UsageError('Missing command');
  }
  const command = rawCommand.replace(/_/g, '-');
  if (!Object.hasOwn(COMMAND_VALUES, command)) {
    throw new UsageError(`Unknown command: ${rawCommand}`);
  }
  const parsed = parseCommandFlags(argv.slice(index + 1), command);
  const values = { ...leading, ...parsed.values };
  const booleans = new Set([...leadingBooleans, ...parsed.booleans]);
  return {
    command: booleans.has('help') ? '__help' : command,
    values,
    booleans,
  };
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

function resolveConfigPath(values) {
  return values.config !== undefined && values.config.trim() !== ''
    ? path.resolve(expandHome(values.config.trim()))
    : defaultConfigPath();
}

function loadConfig(values) {
  const configPath = resolveConfigPath(values);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(
      `Node config not found or invalid at ${configPath}. ` +
        'Join the team first: node scripts/lan-join.mjs --server <url> --code <CODE>',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Node config at ${configPath} must be a JSON object`);
  }
  const serverUrlRaw =
    values.server ?? parsed.serverUrl ?? parsed.server ?? parsed.baseUrl ?? parsed.url;
  const nodeToken = parsed.token;
  if (typeof serverUrlRaw !== 'string' || serverUrlRaw.trim() === '') {
    throw new Error(`Node config at ${configPath} does not contain a server URL`);
  }
  if (typeof nodeToken !== 'string' || nodeToken === '') {
    throw new Error(`Node config at ${configPath} does not contain a node credential`);
  }
  return {
    configPath,
    serverUrl: serverUrlRaw.trim().replace(/\/+$/g, ''),
    token: nodeToken,
    nodeId: typeof parsed.nodeId === 'string' ? parsed.nodeId : undefined,
    role: parsed.role === 'owner' || parsed.role === 'agent-worker' ? parsed.role : undefined,
  };
}

function makeClient(kernel, values) {
  const config = loadConfig(values);
  return {
    config,
    client: new kernel.LanTeamClient({
      serverUrl: config.serverUrl,
      token: config.token,
      nodeId: config.nodeId,
      role: config.role,
    }),
  };
}

function parseCommaList(name, value) {
  const parts = value.split(',').map((part) => part.trim());
  if (parts.some((part) => part === '')) {
    throw new UsageError(
      `Invalid --${name}: expected a comma-separated list without empty entries`,
    );
  }
  return parts;
}

function parseNonNegativeInteger(name, raw) {
  if (!/^\d+$/.test(raw.trim())) {
    throw new UsageError(`Invalid --${name}: expected a non-negative integer, got ${raw}`);
  }
  return Number(raw);
}

function parsePositiveInteger(name, raw) {
  if (!/^\d+$/.test(raw.trim()) || Number(raw) <= 0) {
    throw new UsageError(`Invalid --${name}: expected a positive integer, got ${raw}`);
  }
  return Number(raw);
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

function agentLine(agent) {
  const parts = [
    `displayName=${agent.displayName ?? agent.id}`,
    `installed=${agent.installed ? 'yes' : 'no'}`,
    `signedIn=${agent.signedIn ? 'yes' : 'no'}`,
    `authSource=${agent.authSource ?? 'none'}`,
    `canDelegate=${agent.canDelegate ? 'yes' : 'no'}`,
  ];
  if (typeof agent.version === 'string' && agent.version !== '') {
    parts.push(`version=${agent.version}`);
  }
  if (typeof agent.binaryPath === 'string' && agent.binaryPath !== '') {
    parts.push(`binary=${agent.binaryPath}`);
  }
  return `  ${agent.id}: ${parts.join(' ')}`;
}

function printAgentsHuman(report) {
  const where = [report.hostname, report.platform, report.arch].filter(Boolean).join('/');
  console.log(
    `Detected coding agents${where === '' ? '' : ` on ${where}`} at ${report.detectedAt}:`,
  );
  const agents = Array.isArray(report.agents) ? report.agents : [];
  if (agents.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const agent of agents) {
    console.log(agentLine(agent));
  }
}

function detectReport(kernel) {
  const report = kernel.detectLocalAgents();
  if (typeof kernel.assertNoSecretsInReport === 'function') {
    kernel.assertNoSecretsInReport(report);
  }
  return report;
}

function pickDefaultAgentId(report) {
  const agents = Array.isArray(report?.agents) ? report.agents : [];
  const delegable = agents.find((agent) => agent.canDelegate === true);
  if (delegable !== undefined) {
    return delegable.id;
  }
  const installed = agents.find((agent) => agent.installed === true);
  return installed?.id;
}

function printNodesHuman(nodes) {
  console.log(`Nodes (${nodes.length}):`);
  if (nodes.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const node of nodes) {
    console.log(
      `  ${node.nodeName ?? node.name ?? 'unknown-node'} (${node.nodeId ?? node.id}) role=${node.role}`,
    );
    const agents = Array.isArray(node.agents) ? node.agents : [];
    if (agents.length === 0) {
      console.log('    agents: (none advertised)');
    } else {
      for (const agent of agents) {
        console.log(
          `    ${agent.id}: ${agent.displayName ?? agent.id} ` +
            `(installed=${agent.installed ? 'yes' : 'no'}, signedIn=${agent.signedIn ? 'yes' : 'no'})`,
        );
      }
    }
  }
}

async function main() {
  const { command, values, booleans } = parseArgs(process.argv.slice(2));
  if (command === '__help') {
    console.log(USAGE);
    return;
  }
  const kernel = await loadKernel();
  const asJson = booleans.has('json');

  if (command === 'agents') {
    const report = detectReport(kernel);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printAgentsHuman(report);
    }
    return;
  }

  const { client } = makeClient(kernel, values);

  if (command === 'heartbeat') {
    const report = detectReport(kernel);
    const result = await client.heartbeat(report.agents);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Heartbeat ok at ${result.serverTime ?? ''}`.trimEnd());
      if (result.node !== undefined) {
        printAgentsHuman({ ...report, agents: result.node.agents ?? report.agents });
      } else {
        printAgentsHuman(report);
      }
    }
    return;
  }

  if (command === 'nodes') {
    const nodes = await client.listNodes();
    if (asJson) {
      console.log(JSON.stringify({ nodes }, null, 2));
    } else {
      printNodesHuman(nodes);
    }
    return;
  }

  if (command === 'projects') {
    const projects = await client.listProjects();
    if (asJson) {
      console.log(JSON.stringify({ projects }, null, 2));
    } else {
      console.log(`Projects (${projects.length}):`);
      if (projects.length === 0) {
        console.log('  (none)');
      } else {
        for (const project of projects) {
          console.log(
            `  ${project.id} (${project.name}) latestSeq=${project.latestSeq ?? project.seq ?? 0}`,
          );
        }
      }
    }
    return;
  }

  if (command === 'claim') {
    const project = requireValue(values, 'project');
    const branch = requireValue(values, 'branch');
    const files = parseCommaList('files', requireValue(values, 'files'));
    let agentId = values.agent;
    if (agentId === undefined || agentId === '') {
      try {
        agentId = pickDefaultAgentId(detectReport(kernel));
      } catch {
        agentId = undefined;
      }
    }
    const claim = await client.claim(project, {
      branch,
      files,
      ...(typeof values.worktree === 'string' && values.worktree !== ''
        ? { worktree: values.worktree }
        : {}),
      ...(typeof agentId === 'string' && agentId !== '' ? { agentId } : {}),
      ...(values.ttl !== undefined ? { ttlMs: parsePositiveInteger('ttl-ms', values.ttl) } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...claim, claim }, null, 2));
    } else {
      console.log(`Claimed files on ${project} branch ${branch}:`);
      console.log(`  claim: ${claim.id}`);
      console.log(`  agent: ${claim.agentId ?? agentId ?? ''}`.trimEnd());
      console.log(`  files: ${claim.files.join(', ')}`);
      console.log(`  version: ${claim.version}`);
      console.log(`  expires: ${claim.expiresAt}`);
    }
    return;
  }

  if (command === 'release') {
    const project = requireValue(values, 'project');
    const claimId = requireValue(values, 'claim');
    const version = parseNonNegativeInteger('version', requireValue(values, 'version'));
    const claim = await client.releaseClaim(project, claimId, version);
    if (asJson) {
      console.log(JSON.stringify({ ...claim, claim }, null, 2));
    } else {
      console.log(
        `Released claim ${claim.id} on ${project} (status ${claim.status}, version ${claim.version})`,
      );
    }
    return;
  }

  if (command === 'publish') {
    const project = requireValue(values, 'project');
    const kind = requireValue(values, 'kind');
    const summary = requireValue(values, 'summary');
    const event = await client.publishUpdate(project, {
      kind,
      summary,
      ...(values.files !== undefined ? { paths: parseCommaList('files', values.files) } : {}),
      ...(values.symbols !== undefined
        ? { symbols: parseCommaList('symbols', values.symbols) }
        : {}),
      ...(values.agent !== undefined ? { agentId: values.agent } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...event, event, update: event }, null, 2));
    } else {
      console.log(`Published #${event.seq} [${kind}] on ${project}: ${event.summary ?? summary}`);
    }
    return;
  }

  if (command === 'poll') {
    const project = requireValue(values, 'project');
    const since =
      values.since !== undefined ? parseNonNegativeInteger('since', values.since) : undefined;
    const result = await client.pollEvents(
      project,
      since !== undefined ? { sinceSeq: since } : undefined,
    );
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Project ${project}: ${result.events.length} event(s) since ${result.sinceSeq}, latestSeq=${result.latestSeq}`,
      );
      if (result.events.length === 0) {
        console.log('  (none)');
      } else {
        for (const event of result.events) {
          const label = event.kind ?? event.type ?? 'update';
          // Always show the server-stamped type, author role, and node
          // alongside kind/summary so a worker cannot disguise the origin
          // of an event in human-readable poll output.
          const typeLabel = event.type ?? 'unknown';
          const roleLabel = event.role ?? 'unknown';
          const nodeLabel = event.nodeId ?? 'unknown';
          console.log(
            `  #${event.seq} [${label}] type=${typeLabel} role=${roleLabel} nodeId=${nodeLabel} ${event.summary ?? ''}`.trimEnd(),
          );
        }
      }
    }
    return;
  }

  if (command === 'propose-intent') {
    const project = requireValue(values, 'project');
    const title = requireValue(values, 'title');
    const rationale = requireValue(values, 'rationale');
    const proposal = await client.proposeIntent(project, {
      title,
      rationale,
      content: rationale,
      ...(values.agent !== undefined ? { agentId: values.agent } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify({ ...proposal, proposal }, null, 2));
    } else {
      console.log(
        `Proposal ${proposal.id} on ${project} is ${proposal.status}: ${proposal.title ?? title}`,
      );
    }
    return;
  }

  throw new UsageError(`Unknown command: ${command}`);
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
