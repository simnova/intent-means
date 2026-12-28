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
import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import path from 'node:path';

import {
  cursorStatePath,
  deliverAndSaveState,
  getSavedCacheToken,
  readCursorState,
  resolveConfigDir,
  withSavedCacheToken,
} from './lan-state.mjs';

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
  watch --project <p> --task <id> [--wait-ms <ms>] [--since <seq>] [--json]
      Wait for unacknowledged directives/events on a task using server long-poll
      (exits immediately when found or when --wait-ms elapses).
  inbox --project <p> [--task <id,...>] [--since <seq>] [--wait-ms <ms>] [--kind <k,...>] [--exclude-self] [--json]
      Long-poll the project event inbox filtered to task(s)/kinds. Returns
      cursor/nextSince/hasMore/nextPollMs for efficient follow-up polls.
  launch --project <p> --task <id> --agent <claude|codex|opencode|grok>
      [--branch <b>] [--worktree <w>] [--machine <m>] [--resume <sessionId>]
      [--model <m>] [--dry-run] [--no-sidecar] [--json]
      Claim/verify the task, record execution metadata, and start the chosen
      agent with a fixed bootstrap prompt containing only the task reference.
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
    nodeId: typeof fileCfg.nodeId === 'string' ? fileCfg.nodeId : null,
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

export function buildBootstrapPrompt({ projectId, taskId }) {
  return [
    'IntentMeans assignment.',
    `project: ${projectId}`,
    `task: ${taskId}`,
    '',
    'Read your full assignment from IntentMeans task-context before doing anything else. Read project updates since your saved cursor. Acknowledge directives, post progress check-ins, and write results/handoff back to IntentMeans.',
  ].join('\n');
}

export function buildLaunchSpec({
  agent,
  projectId,
  taskId,
  configPath,
  resumeSessionId = null,
  model = null,
}) {
  const prompt = buildBootstrapPrompt({ projectId, taskId });
  const normalized = String(agent || '')
    .trim()
    .toLowerCase();
  const cfg = configPath ? String(configPath) : undefined;
  const baseEnv = { INTENTMEANS_PROJECT: projectId, INTENTMEANS_TASK: taskId };
  if (cfg) baseEnv.INTENTMEANS_CONFIG = cfg;

  if (normalized === 'codex') {
    const args = ['exec'];
    if (resumeSessionId) args.push('resume', String(resumeSessionId));
    if (model) args.push('--model', String(model));
    args.push(prompt);
    return { agent: 'codex', command: 'codex', args, prompt, env: baseEnv, resumeSessionId };
  }

  if (normalized === 'claude') {
    const args = ['-p', prompt, '--output-format', 'text'];
    if (resumeSessionId) args.push('--resume', String(resumeSessionId));
    if (model) args.push('--model', String(model));
    return { agent: 'claude', command: 'claude', args, prompt, env: baseEnv, resumeSessionId };
  }

  if (normalized === 'grok') {
    const args = [];
    if (resumeSessionId) args.push('-s', String(resumeSessionId), '-w');
    args.push('-p', prompt);
    return { agent: 'grok', command: 'grok', args, prompt, env: baseEnv, resumeSessionId };
  }

  // opencode (default / agent-neutral)
  const args = ['run'];
  if (model) args.push('--model', String(model));
  if (resumeSessionId) args.push('--session', String(resumeSessionId));
  args.push(prompt);
  return {
    agent: normalized || 'opencode',
    command: 'opencode',
    args,
    prompt,
    env: baseEnv,
    resumeSessionId,
  };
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
    if (nextToken) writeCursorState(statePath, withSavedCacheToken(state, cacheKey, nextToken));
    result = {
      ...result,
      cursorState: { path: statePath, cacheKey, usedCacheToken: full ? null : savedToken, full },
    };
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
  } else if (command === 'inbox') {
    const project = requireOpt(opts, 'project');
    const since = optionalInt(opts, 'since') ?? 0;
    const waitMs = optionalInt(opts, 'wait-ms') ?? 20000;
    const limit = optionalInt(opts, 'limit') ?? 200;
    const taskIds = splitCsv(opts.task ?? opts.tasks ?? opts['task-ids']);
    const kinds = splitCsv(opts.kind ?? opts.kinds) ?? [
      'directive',
      'progress',
      'handoff',
      'task_lifecycle',
      'update',
    ];
    result = await client.pollEvents(project, {
      sinceSeq: since,
      waitMs,
      limit,
      ...(taskIds ? { taskId: taskIds.slice(0, 16) } : {}),
      kind: kinds,
      ...(opts['exclude-node'] ? { excludeNodeId: splitCsv(opts['exclude-node']) } : {}),
      ...(opts['exclude-agent'] ? { excludeAgent: splitCsv(opts['exclude-agent']) } : {}),
      ...(opts['exclude-self'] ? { excludeSelf: true } : {}),
    });
  } else if (command === 'watch') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const waitMs = optionalInt(opts, 'wait-ms') ?? 15_000;
    // Server-side long poll (no 500ms client loop). We watch project events
    // filtered to this task's directive/handoff/progress lifecycle, then
    // return the current unacked directives for compatibility.
    const since = optionalInt(opts, 'since') ?? 0;
    let poll = null;
    try {
      poll = await client.pollEvents(project, {
        sinceSeq: since,
        waitMs,
        taskId: task,
        kind: ['directive', 'handoff', 'progress', 'task_lifecycle'],
        limit: 50,
      });
    } catch {
      // fall back to direct directives listing on older servers
      poll = null;
    }
    const latest = await client.listTaskDirectives(project, task, { unacked: true });
    result = {
      ...latest,
      found: latest.unackedCount > 0 || (poll?.events?.length ?? 0) > 0,
      poll: poll
        ? {
            sinceSeq: poll.sinceSeq,
            nextSince: poll.nextSince ?? poll.cursor ?? poll.latestSeq,
            latestSeq: poll.latestSeq,
            hasMore: poll.hasMore ?? false,
            nextPollMs: poll.nextPollMs,
            events: poll.events,
          }
        : null,
    };
  } else if (command === 'launch') {
    const project = requireOpt(opts, 'project');
    const task = requireOpt(opts, 'task');
    const agent = requireOpt(opts, 'agent');
    const resumeSessionId = opts.resume ?? opts.session ?? null;
    const model = opts.model ?? null;
    const spec = buildLaunchSpec({
      agent,
      projectId: project,
      taskId: task,
      configPath: cfg.configPath,
      resumeSessionId,
      model,
    });
    if (opts['agent-cmd']) {
      spec.command = String(opts['agent-cmd']);
    }

    // Claim or verify the claim, then record execution metadata.
    let claimedTask = null;
    let claimState = 'already_claimed_by_self';
    try {
      claimedTask = await client.claimTask(project, task, {
        agent,
        branch: opts.branch,
        worktree: opts.worktree,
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
        worktree: opts.worktree,
        machine: opts.machine ?? process.env['INTENTMEANS_MACHINE'] ?? null,
        hostname: opts.hostname || osHostname(),
        commitSha: opts.commit,
        prUrl: opts.pr,
      });
    } catch {
      // non-fatal: launch can still proceed
    }

    const dryRun = Boolean(opts['dry-run'] || opts['print-only']);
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
      claimState,
      task: claimedTask,
      prompt: spec.prompt,
      command: spec.command,
      args: spec.args,
      env: spec.env,
      sidecar,
      dryRun,
    };

    if (dryRun) {
      // do not start anything
    } else {
      const childEnv = { ...process.env, ...spec.env };
      // start lease-renewal sidecar tied to the worker pid (stops when worker exits)
      let sidecarProc = null;
      const child = spawn(spec.command, spec.args, {
        stdio: 'inherit',
        env: childEnv,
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
      const exitCode = await new Promise((resolveP) => {
        child.on('error', () => resolveP(127));
        child.on('exit', (code, signal) => {
          if (signal) resolveP(128);
          else resolveP(code ?? 0);
        });
      });
      if (sidecarProc && !sidecarProc.killed) {
        try {
          sidecarProc.kill('SIGTERM');
        } catch {
          /* ignore */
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
