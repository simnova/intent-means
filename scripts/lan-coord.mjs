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
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import path from 'node:path';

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
  failed-approach --project <p> --task <id> --approach <a> --result <r> [--evidence <e>] [--agent <a>] [--json]
      Record an append-only failed approach (verified by read-back).
  failed-approaches --project <p> --task <id> [--json]
      List failed approaches for a task.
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
  const p = projectId;
  const t = taskId;
  return [
    'IntentMeans assignment.',
    `project: ${p}`,
    `task: ${t}`,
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
    '',
    'Work loop:',
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" ack --project ${p} --task ${t} --directive <directiveId> --agent <agent> --note "<what changed>"`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" progress --project ${p} --task ${t} --stage <stage> --summary "<summary>" --agent <agent>`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" failed-approach --project ${p} --task ${t} --approach "<what>" --result "<why failed>" --agent <agent>`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" handoff --project ${p} --task ${t} --summary "<summary>" --agent <agent>`,
    `node scripts/lan-coord.mjs --config "$INTENTMEANS_CONFIG" complete --project ${p} --task ${t} --summary "<summary>"`,
    '',
    'Post progress/check-ins as you work. Acknowledge directives after applying them. Record failed approaches before moving on.',
  ].join('\n');
}

export function buildLaunchSpec({
  agent,
  projectId,
  taskId,
  configPath,
  resumeSessionId = null,
  model = null,
  cwd = null,
}) {
  const prompt = buildBootstrapPrompt({ projectId, taskId });
  const normalized = String(agent || '')
    .trim()
    .toLowerCase();
  const cfg = configPath ? String(configPath) : undefined;
  const baseEnv = { INTENTMEANS_PROJECT: projectId, INTENTMEANS_TASK: taskId };
  if (cfg) baseEnv.INTENTMEANS_CONFIG = cfg;

  if (normalized === 'codex') {
    const args = ['exec', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'];
    if (cwd) args.push('--cd', String(cwd));
    if (resumeSessionId) args.push('resume', String(resumeSessionId));
    if (model) args.push('--model', String(model));
    args.push(prompt);
    return { agent: 'codex', command: 'codex', args, prompt, env: baseEnv, resumeSessionId, cwd };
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
    if (resumeSessionId) args.push('--resume', String(resumeSessionId));
    if (model) args.push('--model', String(model));
    const env = {
      ...baseEnv,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
    };
    return { agent: 'claude', command: 'claude', args, prompt, env, resumeSessionId, cwd };
  }

  if (normalized === 'grok') {
    const args = [];
    if (resumeSessionId) args.push('-s', String(resumeSessionId), '-w');
    args.push('-p', prompt);
    return { agent: 'grok', command: 'grok', args, prompt, env: baseEnv, resumeSessionId, cwd };
  }

  // opencode (default / agent-neutral) - working non-interactive invocation
  const args = ['--standalone', 'run', '--auto'];
  args.push('--model', String(model || 'opencode-go/iceman-contributor-free'));
  if (resumeSessionId) args.push('--session', String(resumeSessionId));
  args.push(prompt);
  return {
    agent: normalized || 'opencode',
    command: 'opencode',
    args,
    prompt,
    env: baseEnv,
    resumeSessionId,
    cwd,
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
    const nextState = nextToken ? withSavedCacheToken(state, cacheKey, nextToken) : state;
    result = {
      ...result,
      cursorState: { path: statePath, cacheKey, usedCacheToken: full ? null : savedToken, full },
    };
    await deliverAndSaveState({
      statePath,
      state: nextState,
      deliver: async () => {
        if (opts.json) io.out(JSON.stringify(result, null, 2));
        else io.out(JSON.stringify(result, null, 2));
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
    result = await client.pollEvents(project, {
      sinceSeq: since,
      waitMs,
      limit,
      ...(taskIds ? { taskId: taskIds.slice(0, 16) } : {}),
      kind: kinds,
      ...(excludeNodeId ? { excludeNodeId } : {}),
      ...(excludeAgent ? { excludeAgent } : {}),
      ...(excludeSelf ? { excludeSelf: true, selfAgent: agentName } : {}),
    });
    const nextSince =
      typeof result.nextSince === 'number'
        ? result.nextSince
        : typeof result.cursor === 'number'
          ? result.cursor
          : result.latestSeq;
    result = {
      ...result,
      cursorState: { path: statePath, savedSinceSeq: savedSince, usedSinceSeq: since, full },
      filter: { taskIds: taskIds ?? null, kinds },
    };
    await deliverAndAdvanceCursor({
      statePath,
      state,
      nextSinceSeq: nextSince,
      deliver: async () => {
        if (opts.json) io.out(JSON.stringify(result, null, 2));
        else {
          io.out(
            `Inbox ${project}: ${result.events.length} event(s) since ${since}, cursor=${nextSince}, latestSeq=${result.latestSeq}`,
          );
          for (const event of result.events) {
            io.out(
              `#${event.seq} type=${event.type ?? 'unknown'} ${event.summary ?? ''}`.trimEnd(),
            );
          }
        }
      },
    });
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
      try {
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
          if (hadEvents || intervalMs <= 0) {
            const out = {
              projectId: project,
              ...compat,
              found: hadEvents || (compat.unackedCount ?? 0) > 0,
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
              cursorState: { path: statePath, savedSinceSeq: savedSince, usedSinceSeq: since },
            };
            if (opts.json) io.out(JSON.stringify(out, null, 2));
            else if (hadEvents) {
              io.out(`WATCH ${project}: ${relevant.length} event(s) cursor=${nextSince}`);
              for (const e of relevant)
                io.out(`#${e.seq} type=${e.type ?? 'unknown'} ${e.summary ?? ''}`.trimEnd());
            } else {
              io.out(
                `WATCH ${project}: 0 event(s) cursor=${nextSince} latestSeq=${poll.latestSeq}`,
              );
            }
          }
        },
      });
      state = readCursorState(statePath) ?? state;
      since = nextSince;
      if (hadEvents) {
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
      if (!hadEvents) {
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
    // Default the child cwd to this checkout so the bootstrap's relative CLI commands resolve.
    const cwd =
      opts.cwd ??
      opts.worktree ??
      path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const spec = buildLaunchSpec({
      agent,
      projectId: project,
      taskId: task,
      configPath: cfg.configPath,
      resumeSessionId,
      model,
      cwd: cwd ?? null,
    });
    if (opts['agent-cmd']) spec.command = String(opts['agent-cmd']);

    let claimedTask = null;
    let claimState = 'dry_run';
    if (!dryRun) {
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
      claimState,
      task: claimedTask,
      prompt: spec.prompt,
      command: spec.command,
      args: spec.args,
      env: spec.env,
      cwd: cwd ?? null,
      sidecar,
      dryRun,
      sessionId: resumeSessionId ?? null,
    };

    if (!dryRun) {
      const childEnv = { ...process.env, ...spec.env };
      // For claude, ensure API key vars are unset (directive requires this).
      if (spec.agent === 'claude') {
        delete childEnv.ANTHROPIC_API_KEY;
        delete childEnv.ANTHROPIC_AUTH_TOKEN;
      }
      let sidecarProc = null;
      const child = spawn(spec.command, spec.args, {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: childEnv,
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
      result.exitCode = exitCode;
      result.sidecar = sidecar;
      // session id is recorded when passed for resume; live capture is agent-specific/best-effort.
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
