import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LanTeamClient } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error root .mjs script has no declaration file
import * as lanTeam from '../../../scripts/lan-team.mjs';
import { type LanTeamServer, startLanTeamServer } from './helpers/lan-server.js';

const {
  buildScoutPrompt,
  buildWorkerPrompt,
  computeAdaptiveTargetConcurrency,
  countClaimableTasks,
  parsePrUrlFromOutput,
  parseTeamArgs,
  buildAgentCommand,
  buildHeartbeatPayload,
  classifyTaskTier,
  defaultModelForAgent,
  isTaskEligibleForTier,
  selectNextTaskForTier,
  shouldScoutReplenish,
} = lanTeam;

const tempDirs: string[] = [];
const servers: LanTeamServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) await srv.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function joinWorker(serverUrl: string, ownerToken: string, label: string) {
  const owner = new LanTeamClient({ serverUrl, token: ownerToken });
  const pair = (await owner.request('/api/lan/pair', {
    method: 'POST',
    body: { role: 'agent-worker', label },
  })) as { code: string };
  const joined = await LanTeamClient.join({
    serverUrl,
    code: pair.code,
    nodeName: label,
    agents: [{ id: 'opencode', installed: true, signedIn: true, canDelegate: true }],
  });
  return {
    nodeId: joined.nodeId,
    client: joined,
  };
}

describe('deferred/hold task status and expired-lease auto-reclamation', () => {
  it('never offers deferred and hold tasks to a worker', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'lan-supervisor-deferred-'));
    tempDirs.push(dataDir);
    const server = await startLanTeamServer({ dataDir, port: 0, projects: ['p'] });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const owner = new LanTeamClient({ serverUrl: server.url, token: ownerToken });
    for (const [status, priority] of [
      ['deferred', 90],
      ['hold', 80],
      ['open', 20],
    ] as const) {
      await owner.request('/api/lan/projects/p/tasks', {
        method: 'POST',
        body: { title: status, status, priority },
      });
    }
    const suitable = (await owner.request(
      '/api/lan/projects/p/tasks?suitable=1&agents=opencode',
    )) as {
      tasks: Array<{ title: string }>;
    };
    expect(suitable.tasks.map((task) => task.title)).toEqual(['open']);
    const claimNext = async () =>
      (await owner.request('/api/lan/projects/p/tasks/claim-next', {
        method: 'POST',
        body: { agents: ['opencode'] },
      })) as { claimed: boolean; task: { title: string } | null };
    expect((await claimNext()).task?.title).toBe('open');
    expect((await claimNext()).claimed).toBe(false);
  });

  it('skips deferred/hold tasks in claimNextTask, counts them in overview, and auto-reclaims expired leases', async () => {
    let nowMs = Date.parse('2026-12-28T12:00:00.000Z');
    const dataDir = mkdtempSync(path.join(tmpdir(), 'im-team-sup-'));
    tempDirs.push(dataDir);

    const server = await startLanTeamServer({
      dataDir,
      port: 0,
      projects: ['demo'],
      now: () => nowMs,
    });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();

    const w1 = await joinWorker(server.url, ownerToken, 'worker-1');
    const w2 = await joinWorker(server.url, ownerToken, 'worker-2');

    const deferredTask = await w1.client.createTask('demo', {
      title: 'Deferred high-priority task',
      status: 'deferred',
      priority: 95,
    });
    const holdTask = await w1.client.createTask('demo', {
      title: 'Held hardware task',
      status: 'hold',
      priority: 90,
    });
    const openTask = await w1.client.createTask('demo', {
      title: 'Active claimable task',
      priority: 40,
    });

    expect(deferredTask.status).toBe('deferred');
    expect(holdTask.status).toBe('hold');

    const overviewBefore = await w1.client.getTeamOverview();
    const demoProj = overviewBefore.projects.find((p) => p.projectId === 'demo');
    expect(demoProj?.open).toBe(1);
    expect(demoProj?.deferred).toBe(2);
    expect(overviewBefore.totals.deferred).toBe(2);

    // claimNextTask skips deferred and hold, claiming openTask with a 60s lease
    const claim1 = await w1.client.claimNextTask('demo', { agentId: 'opencode', leaseMs: 60_000 });
    expect(claim1.claimed).toBe(true);
    expect(claim1.task?.id).toBe(openTask.id);

    // While lease is active, worker2 gets nothing
    const claimWhileActive = await w2.client.claimNextTask('demo', { agentId: 'opencode' });
    expect(claimWhileActive.claimed).toBe(false);

    // Advance clock past lease expiry (61s) -> worker2 automatically reclaims & claims openTask
    nowMs += 61_000;
    const claimAfterExpiry = await w2.client.claimNextTask('demo', {
      agentId: 'opencode',
      leaseMs: 120_000,
    });
    expect(claimAfterExpiry.claimed).toBe(true);
    expect(claimAfterExpiry.task?.id).toBe(openTask.id);
    expect(claimAfterExpiry.task?.assignedNodeId).toBe(w2.nodeId);

    // Patching an open task to deferred clears assignment and excludes it from future claims
    await w2.client.releaseTask('demo', openTask.id, { reason: 'done testing lease' });
    const ctx = await w1.client.getTaskContext('demo', openTask.id, { full: true });
    const currentVersion = (ctx.task as { version: number }).version;
    const updated = await w1.client.updateTask('demo', openTask.id, {
      status: 'deferred',
      expectedVersion: currentVersion,
    });
    expect(updated.status).toBe('deferred');

    const claimNone = await w2.client.claimNextTask('demo', { agentId: 'opencode' });
    expect(claimNone.claimed).toBe(false);
  });
});

describe('lan-team.mjs scout and adaptive concurrency helpers', () => {
  it('counts only truly claimable open tasks', () => {
    const count = countClaimableTasks([
      { id: '1', status: 'open', assignedNodeId: null },
      { id: '2', status: 'pending', assignedNodeId: null },
      { id: '3', status: 'deferred', assignedNodeId: null },
      { id: '4', status: 'hold', assignedNodeId: null },
      { id: '5', status: 'claimed', assignedNodeId: 'n1' },
      { id: '6', status: 'open', assignedNodeId: null, ready: false },
      { id: '7', status: 'open', assignedNodeId: 'n2' },
    ]);
    expect(count).toBe(2);
  });

  it('decides scout replenishment with low-water mark, cap, and cooldown', () => {
    const openTwo = [
      { id: '1', status: 'open', assignedNodeId: null },
      { id: '2', status: 'open', assignedNodeId: null },
      { id: '3', status: 'deferred', assignedNodeId: null },
    ];
    const d1 = shouldScoutReplenish({
      tasks: openTwo,
      lowWaterMark: 4,
      maxOpenTasks: 8,
      lastScoutAtMs: 0,
      nowMs: 100_000,
      scoutCooldownMs: 60_000,
    });
    expect(d1.shouldRun).toBe(true);
    expect(d1.claimableCount).toBe(2);
    expect(d1.budget).toBe(4);

    const d2 = shouldScoutReplenish({
      tasks: openTwo,
      lowWaterMark: 4,
      maxOpenTasks: 8,
      lastScoutAtMs: 80_000,
      nowMs: 100_000,
      scoutCooldownMs: 60_000,
    });
    expect(d2.shouldRun).toBe(false);
    expect(d2.reason).toBe('cooldown_active');

    const d3 = shouldScoutReplenish({
      tasks: [
        { id: '1', status: 'open', assignedNodeId: null },
        { id: '2', status: 'open', assignedNodeId: null },
        { id: '3', status: 'open', assignedNodeId: null },
        { id: '4', status: 'open', assignedNodeId: null },
      ],
      lowWaterMark: 4,
      maxOpenTasks: 8,
      lastScoutAtMs: 0,
      nowMs: 100_000,
      scoutCooldownMs: 60_000,
    });
    expect(d3.shouldRun).toBe(false);
    expect(d3.reason).toBe('above_low_water_mark');
  });

  it('stops scouting while open PRs wait for review, but not when the count is unknown', () => {
    const base = { tasks: [], nowMs: 100_000, maxOpenPrs: 10 };
    expect(shouldScoutReplenish({ ...base, openPrCount: 10 })).toMatchObject({
      shouldRun: false,
      budget: 0,
      reason: 'pr_backlog',
    });
    expect(shouldScoutReplenish({ ...base, openPrCount: 9 }).shouldRun).toBe(true);
    expect(shouldScoutReplenish({ ...base, openPrCount: null }).shouldRun).toBe(true);
  });

  it('scales concurrency up on healthy demand and throttles back on load/failures/conflicts', () => {
    const up = computeAdaptiveTargetConcurrency({
      currentTarget: 2,
      activeWorkers: 2,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 4,
      cpuCount: 16,
      maxLoadPerCpu: 0.85,
      lastScaleUpAtMs: 0,
      nowMs: 200_000,
      scaleUpCooldownMs: 60_000,
    });
    expect(up).toEqual({ nextTarget: 3, action: 'scale_up', reason: 'queue_demand' });

    const highLoad = computeAdaptiveTargetConcurrency({
      currentTarget: 3,
      activeWorkers: 3,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 15,
      cpuCount: 16,
      maxLoadPerCpu: 0.85,
    });
    expect(highLoad).toEqual({ nextTarget: 2, action: 'scale_down', reason: 'high_load' });

    const highFailures = computeAdaptiveTargetConcurrency({
      currentTarget: 3,
      activeWorkers: 2,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 2,
      cpuCount: 16,
      recentSuccesses: 1,
      recentFailures: 3,
    });
    expect(highFailures).toEqual({
      nextTarget: 2,
      action: 'scale_down',
      reason: 'high_failure_rate',
    });

    const highConflicts = computeAdaptiveTargetConcurrency({
      currentTarget: 3,
      activeWorkers: 2,
      claimableTasks: 5,
      minWorkers: 1,
      maxWorkers: 4,
      load1m: 2,
      cpuCount: 16,
      recentConflicts: 2,
    });
    expect(highConflicts).toEqual({
      nextTarget: 2,
      action: 'scale_down',
      reason: 'high_conflicts',
    });
  });

  it('parses CLI args, PR URLs, and builds prompts cleanly', () => {
    const parsed = parseTeamArgs([
      'supervise',
      '--machine',
      'm4',
      '--projects',
      'intent-means,openclinxr',
      '--repo',
      'intent-means=/Volumes/files/src/intent-means',
      '--scout',
      '--max-workers=4',
    ]);
    expect(parsed.command).toBe('supervise');
    expect(parsed.values.machine).toBe('m4');
    expect(parsed.values['max-workers']).toBe('4');
    expect(parsed.repos['intent-means']).toBe('/Volumes/files/src/intent-means');
    expect(parsed.booleans.has('scout')).toBe(true);

    expect(
      parsePrUrlFromOutput('Opened https://github.com/simnova/intent-means/pull/67 successfully'),
    ).toBe('https://github.com/simnova/intent-means/pull/67');
    expect(parsePrUrlFromOutput('no pr here')).toBeNull();

    const sp = buildScoutPrompt({
      project: 'intent-means',
      missionText: 'OUT-1',
      budget: 3,
      configPath: '/tmp/cfg.json',
      clientScriptPath: '/tmp/lan-client.mjs',
    });
    expect(sp).toContain('task-create --project intent-means');
    expect(sp).toContain('up to 3');

    const wp = buildWorkerPrompt({
      project: 'intent-means',
      task: { id: 'task_abc', title: 'Fix bug', intentId: 'OUT-1', description: 'Details' },
      worktreePath: '/tmp/wt',
      branchName: 'auto/w1',
      machine: 'm4',
      workerId: 'm4-w1',
      agentKind: 'opencode',
      configPath: '/tmp/cfg.json',
      clientScriptPath: '/tmp/lan-client.mjs',
      coordScriptPath: '/tmp/lan-coord.mjs',
    });
    expect(wp).toContain('cd /tmp/wt || exit 1');
    expect(wp).toContain('task-complete --project intent-means --task task_abc');
  });
});

describe('tiered manager delegation, runner command building, and heartbeat agentsCount', () => {
  it('routes tier:engineering vs tier:small tasks cleanly and skips engineering tasks for opencode', () => {
    const tasks = [
      {
        id: 't_eng_cap',
        status: 'open',
        priority: 80,
        assignedNodeId: null,
        requiredCapabilities: ['tier:engineering'],
        preferredAgent: 'claude',
        createdAt: '2026-12-28T12:00:00.000Z',
      },
      {
        id: 't_eng_pref',
        status: 'open',
        priority: 75,
        assignedNodeId: null,
        preferredAgent: 'codex',
        createdAt: '2026-12-28T12:01:00.000Z',
      },
      {
        id: 't_small_cap',
        status: 'open',
        priority: 60,
        assignedNodeId: null,
        requiredCapabilities: ['tier:small'],
        preferredAgent: 'opencode',
        createdAt: '2026-12-28T12:02:00.000Z',
      },
      {
        id: 't_small_untagged',
        status: 'open',
        priority: 50,
        assignedNodeId: null,
        createdAt: '2026-12-28T12:03:00.000Z',
      },
      {
        id: 't_deferred',
        status: 'deferred',
        priority: 99,
        assignedNodeId: null,
        requiredCapabilities: ['tier:engineering'],
      },
    ];

    expect(classifyTaskTier(tasks[0])).toBe('engineering');
    expect(classifyTaskTier(tasks[1])).toBe('engineering');
    expect(classifyTaskTier(tasks[2])).toBe('small');
    expect(classifyTaskTier(tasks[3])).toBe('small');

    expect(isTaskEligibleForTier(tasks[0], 'small')).toBe(false);
    expect(isTaskEligibleForTier(tasks[0], 'engineering')).toBe(true);
    expect(isTaskEligibleForTier(tasks[2], 'small')).toBe(true);
    expect(isTaskEligibleForTier(tasks[2], 'engineering')).toBe(false);
    expect(isTaskEligibleForTier(tasks[4], 'engineering')).toBe(false);

    expect(countClaimableTasks(tasks)).toBe(4);
    expect(countClaimableTasks(tasks, 'small')).toBe(2);
    expect(countClaimableTasks(tasks, 'engineering')).toBe(2);

    // Small-tier opencode worker picks t_small_cap and never touches t_eng_cap
    expect(selectNextTaskForTier(tasks, 'small', 'opencode')?.id).toBe('t_small_cap');
    // Engineering lead on claude prefers t_eng_cap; codex prefers t_eng_pref
    expect(selectNextTaskForTier(tasks, 'engineering', 'claude')?.id).toBe('t_eng_cap');
    expect(selectNextTaskForTier(tasks, 'engineering', 'codex')?.id).toBe('t_eng_pref');
  });

  it('builds non-interactive runner commands for claude, codex, cursor, and opencode', () => {
    const claudeCmd = buildAgentCommand({
      agentKind: 'claude',
      model: 'claude-opus-5-6',
      prompt: 'Do work',
      cwd: '/tmp/wt',
      homeDir: '/Users/patrick',
    });
    expect(claudeCmd.bin).toBe('/Users/patrick/.local/bin/claude');
    expect(claudeCmd.args).toContain('--permission-mode');
    expect(claudeCmd.args).toContain('bypassPermissions');
    expect(claudeCmd.args).toContain('{"autoMemoryEnabled": false}');
    expect(claudeCmd.args).toContain('claude-opus-5-6');
    expect(claudeCmd.args).not.toContain('--bare');
    expect(claudeCmd.deleteEnv).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
    expect(claudeCmd.envOverrides.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');

    const codexCmd = buildAgentCommand({
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      prompt: 'Do work',
      cwd: '/tmp/wt',
      homeDir: '/Users/patrick',
    });
    expect(codexCmd.bin).toBe('/Users/patrick/.local/bin/codex');
    expect(codexCmd.args[0]).toBe('exec');
    expect(codexCmd.args).toContain('--skip-git-repo-check');
    expect(codexCmd.args).toContain('-C');
    expect(codexCmd.args).toContain('/tmp/wt');
    expect(codexCmd.args).toContain('--model');
    expect(codexCmd.args).toContain('gpt-6.3-astra');
    expect(codexCmd.args[codexCmd.args.length - 1]).toBe('Do work');

    const cursorCmd = buildAgentCommand({
      agentKind: 'cursor',
      model: '',
      prompt: 'Do work',
      cwd: '/tmp/wt',
      homeDir: '/Users/patrick',
    });
    expect(cursorCmd.bin).toBe('/Users/patrick/.local/bin/cursor-agent');
    expect(cursorCmd.args).toContain('-p');
    expect(cursorCmd.args).toContain('--trust');
    expect(cursorCmd.args).toContain('--force');
    expect(cursorCmd.args).toContain('--workspace');
    expect(cursorCmd.args).toContain('/tmp/wt');
    expect(cursorCmd.args[cursorCmd.args.length - 1]).toBe('Do work');

    const opencodeDirenvCmd = buildAgentCommand({
      agentKind: 'opencode',
      model: defaultModelForAgent('opencode'),
      prompt: 'Do small work',
      cwd: '/tmp/wt',
      direnvDir: '/Volumes/files/src/openclinxr',
      homeDir: '/Users/patrick',
    });
    expect(opencodeDirenvCmd.bin).toBe('direnv');
    expect(opencodeDirenvCmd.args.slice(0, 3)).toEqual([
      'exec',
      '/Volumes/files/src/openclinxr',
      '/Users/patrick/.opencode/bin/opencode',
    ]);
  });

  it('lets the scout create nothing, and shows it the rejected PRs', () => {
    const sp = buildScoutPrompt({
      project: 'intent-means',
      missionText: '{}',
      budget: 4,
      configPath: '/tmp/cfg.json',
      clientScriptPath: '/tmp/lan-client.mjs',
      rejectedPrs: '[{"number":183,"title":"keep newer bootstrap"}]',
    });
    expect(sp).toContain('Create between 0 and 4');
    expect(sp).toContain('Never create a task that only adds tests');
    expect(sp).not.toContain('narrow unit tests');
    expect(sp.slice(sp.indexOf('## PRs Closed Without Merging'))).toContain('"number":183');
  });

  it('includes tiered delegation instructions in buildScoutPrompt', () => {
    const sp = buildScoutPrompt({
      project: 'intent-means',
      missionText: '{"outcomes":[{"id":"O-1"}]}',
      budget: 4,
      configPath: '/tmp/cfg.json',
      clientScriptPath: '/tmp/lan-client.mjs',
      scoutAgent: 'codex',
      engineeringAgent: 'codex',
    });
    expect(sp).toContain('--require-cap tier:small --prefer-agent opencode');
    expect(sp).toContain('--require-cap tier:engineering --prefer-agent codex');
  });

  it('fills a free engineering slot before small tasks', () => {
    const scoutPrompt = (engineeringSlots: number, openTasks: object[] = []) =>
      buildScoutPrompt({
        project: 'intent-means',
        missionText: '{}',
        openTasks,
        configPath: '/tmp/cfg.json',
        clientScriptPath: '/tmp/lan-client.mjs',
        engineeringSlots,
      });
    const task = (status: string, tier = 'engineering', stale = false) => ({
      id: `t_${tier}_${status}`,
      status,
      stale,
      assignedNodeId: status === 'claimed' ? 'node_a' : null,
      requiredCapabilities: [`tier:${tier}`],
      title: 'A job',
    });
    const free = 'The engineering lane has a free slot';
    const full = 'The engineering lane is full';
    const limit = 'Create at most 1 tier:engineering task per pass';

    expect(scoutPrompt(1)).toContain(free);
    expect(scoutPrompt(1)).not.toContain(limit);
    expect(scoutPrompt(1)).toContain('Create a tier:small task only when');
    expect(scoutPrompt(1)).toContain('Creating no tasks is a good result');
    expect(scoutPrompt(1, [task('open', 'small'), task('claimed', 'small')])).toContain(free);

    // Running work holds the slot, so the scout does not queue a rival beside it.
    expect(scoutPrompt(1, [task('claimed')])).toContain(full);
    expect(scoutPrompt(1, [task('claimed')])).not.toContain(free);
    expect(scoutPrompt(1, [task('open')])).toContain(full);
    expect(scoutPrompt(2, [task('claimed')])).toContain(free);
    expect(scoutPrompt(2, [task('claimed'), task('open')])).toContain(full);
    // An abandoned claim must not block the lane for good.
    expect(scoutPrompt(1, [task('claimed', 'engineering', true)])).toContain(free);

    expect(scoutPrompt(0)).toContain(limit);
    expect(scoutPrompt(0)).not.toContain(free);
  });

  it('populates heartbeat agents from detectLocalAgents and reports activeAgentCount in capacity + server overview', async () => {
    const mockKernel = {
      detectLocalAgents: () => ({
        agents: [
          { id: 'claude', installed: true, signedIn: true, canDelegate: true },
          { id: 'opencode', installed: true, signedIn: true, canDelegate: true },
        ],
      }),
      readMachineCapacitySnapshot: () => ({
        cpuCount: 10,
        loadAvg1m: 2.5,
        activeSlots: 0,
        waitingJobs: 0,
        quiesced: false,
        pools: [],
      }),
    };
    const payload = buildHeartbeatPayload({
      kernel: mockKernel,
      configuredAgents: ['opencode', 'claude'],
      activeAgentCount: 3,
      capabilities: ['tier:small', 'tier:engineering'],
    });
    expect(payload.agents).toHaveLength(2);
    expect(payload.options.capacity.activeSlots).toBe(3);
    expect(payload.options.capabilities).toEqual(['tier:small', 'tier:engineering']);

    // Fallback when detectLocalAgents is unavailable synthesizes configured agents
    const fallbackPayload = buildHeartbeatPayload({
      kernel: {},
      configuredAgents: ['opencode', 'codex', 'codex'],
      activeAgentCount: 2,
      capabilities: ['tier:small'],
    });
    expect(fallbackPayload.agents.map((a: { id: string }) => a.id)).toEqual(['opencode', 'codex']);
    expect(fallbackPayload.options.capacity.activeSlots).toBe(2);

    // End-to-end check against LanTeamServer overview
    const dataDir = mkdtempSync(path.join(tmpdir(), 'im-team-hb-'));
    tempDirs.push(dataDir);
    const server = await startLanTeamServer({
      dataDir,
      port: 0,
      projects: ['demo'],
    });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const w = await joinWorker(server.url, ownerToken, 'tiered-node');
    await w.client.heartbeat(payload.agents, payload.options);
    const overview = await w.client.getTeamOverview();
    const node = overview.nodes.items.find((n) => n.nodeId === w.nodeId);
    expect(node?.agentsCount).toBe(2);
    expect(node?.capacity?.activeSlots).toBe(3);
    const nodes = await w.client.listNodes();
    const fullNode = nodes.find((n) => n.nodeId === w.nodeId);
    expect(fullNode?.capabilities).toContain('tier:small');
    expect(fullNode?.capabilities).toContain('tier:engineering');
  });
});
