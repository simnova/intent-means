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

import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import path from 'node:path';

const USAGE = `Usage:
  node scripts/lan-coord.mjs [--config <path>] <command> [options]

Commands:
  context --project <p> --task <id> [--json]
      Read full task context including execution metadata, progress,
      directives, unacked directives, handoffs, and stall status.
  claim --project <p> --task <id> [--agent <a>] [--branch <b>] [--worktree <w>]
      [--machine <m>] [--lease-ms <ms>] [--json]
      Claim a task and optionally record initial branch/worktree/machine.
  progress --project <p> --task <id> --summary <s> [--stage <st>] [--percent <n>]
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
  complete --project <p> --task <id> --summary <s> [--failed] [--json]
      Complete (or fail) a claimed task.
  stalled --project <p> [--no-progress-ms <ms>] [--unacked-ms <ms>] [--json]
      Show project-wide coordination health: stalled tasks, unacked directives,
      and pending handoffs.
  watch --project <p> --task <id> [--wait-ms <ms>] [--interval-ms <ms>] [--json]
      Wait for unacknowledged directives on a task (exits immediately when found
      or when --wait-ms elapses).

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
  'stage',
  'percent',
  'branch',
  'worktree',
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
  'target-agent',
  'target-node',
  'no-progress-ms',
  'unacked-ms',
  'wait-ms',
  'interval-ms',
  'server',
  'token',
  'tls-pin',
  'tls-cert',
]);

const BOOL_FLAGS = new Set(['json', 'unacked', 'no-ack', 'failed', 'help']);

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runCoordCli(argv, io = { out: console.log, err: console.error }) {
  const { command, opts } = parseArgs(argv);
  if (opts.help || !command) {
    io.out(USAGE.trimEnd());
    return 0;
  }

  const kernel = await loadKernel();
  const client = new kernel.LanTeamClient(resolveClientConfig(opts));

  let result;
  if (command === 'context') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    result = await client.getTaskContext(project, task);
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
    const summary = requireOpt(opts, 'summary');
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
    const summary = requireOpt(opts, 'summary');
    result = await client.completeTask(project, task, {
      summary,
      failed: Boolean(opts.failed),
    });
  } else if (command === 'stalled') {
    const project = requireOpt(opts, 'project');
    result = await client.getProjectCoordinationStatus(project, {
      noProgressMs: optionalInt(opts, 'no-progress-ms'),
      unackedMs: optionalInt(opts, 'unacked-ms'),
    });
  } else if (command === 'watch') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const waitMs = optionalInt(opts, 'wait-ms') ?? 15_000;
    const intervalMs = Math.max(100, optionalInt(opts, 'interval-ms') ?? 500);
    const deadline = Date.now() + waitMs;
    let latest = await client.listTaskDirectives(project, task, { unacked: true });
    while (latest.unackedCount === 0 && Date.now() < deadline) {
      await sleep(Math.min(intervalMs, Math.max(50, deadline - Date.now())));
      latest = await client.listTaskDirectives(project, task, { unacked: true });
    }
    result = { ...latest, found: latest.unackedCount > 0 };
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
