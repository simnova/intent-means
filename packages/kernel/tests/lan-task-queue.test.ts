import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LanTeamClient } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { type LanTeamServer, startLanTeamServer } from './helpers/lan-server.js';

const tmpRoots: string[] = [];
const servers: LanTeamServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined);
  }
  for (const dir of tmpRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lan-task-queue-test-'));
  tmpRoots.push(dir);
  return dir;
}

async function startTestServer(now?: () => number): Promise<{
  server: LanTeamServer;
  dataDir: string;
  url: string;
  ownerToken: string;
}> {
  const dataDir = makeDataDir();
  const server = await startLanTeamServer({ dataDir, port: 0, now });
  servers.push(server);
  const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
  return { server, dataDir, url: server.url, ownerToken };
}

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

async function api(
  url: string,
  pathname: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<ApiResult> {
  const headers = new Headers();
  if (init.token !== undefined) {
    headers.set('authorization', `Bearer ${init.token}`);
  }
  let body: string | undefined;
  if (init.body !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.body);
  }
  const response = await fetch(`${url}${pathname}`, {
    method: init.method ?? 'GET',
    headers,
    body,
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

function agentStub(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    displayName: id,
    installed: true,
    signedIn: true,
    authSource: 'local-subscription',
    binaryPath: `/opt/${id}`,
    version: '1.0.0',
    canDelegate: true,
    ...overrides,
  };
}

async function joinWorker(
  url: string,
  ownerToken: string,
  nodeName: string,
  opts: { agents?: unknown[]; capabilities?: string[] } = {},
): Promise<{ nodeId: string; token: string }> {
  const pairing = await api(url, '/api/lan/pair', {
    method: 'POST',
    token: ownerToken,
    body: {},
  });
  expect(pairing.status).toBe(201);
  const exchange = await api(url, '/api/lan/pair/exchange', {
    method: 'POST',
    body: {
      code: pairing.body.code,
      nodeName,
      hostname: 'worker-host',
      platform: 'darwin',
      arch: 'arm64',
      agents: opts.agents ?? [agentStub('claude')],
      ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
    },
  });
  expect(exchange.status).toBe(201);
  return {
    nodeId: exchange.body.nodeId as string,
    token: exchange.body.token as string,
  };
}

async function setupProject(url: string, ownerToken: string, projectId = 'queue-proj') {
  const created = await api(url, '/api/lan/projects', {
    method: 'POST',
    token: ownerToken,
    body: { id: projectId },
  });
  expect([200, 201, 409]).toContain(created.status);
}

/** The capabilities a client reports for this input. */
async function reportedCapabilities(raw: unknown): Promise<string[]> {
  let sent: string[] | undefined;
  const client = new LanTeamClient({
    serverUrl: 'http://127.0.0.1:9',
    token: 't',
    nodeId: 'node_1',
    fetchFn: async (_url, init) => {
      sent = JSON.parse(String(init?.body)).capabilities;
      return new Response('{}', { status: 200 });
    },
  });
  await client.heartbeat([], { capabilities: raw as string[] });
  return sent ?? [];
}

/** A server with one project, and shortcuts to add and list its tasks as the owner. */
async function startQueue() {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const { url, ownerToken } = await startTestServer(() => nowMs);
  await setupProject(url, ownerToken);
  const tasksPath = '/api/lan/projects/queue-proj/tasks';
  return {
    url,
    ownerToken,
    advanceClock: (ms: number) => {
      nowMs += ms;
    },
    add: async (title: string, fields: Record<string, unknown> = {}): Promise<string> => {
      const created = await api(url, tasksPath, {
        method: 'POST',
        token: ownerToken,
        body: { title, ...fields },
      });
      expect(created.status).toBe(201);
      return created.body.id as string;
    },
    list: async (query: string, token = ownerToken): Promise<string[]> => {
      const listed = await api(url, `${tasksPath}?${query}`, { token });
      expect(listed.status).toBe(200);
      return (listed.body.tasks as Array<{ title: string }>).map((task) => task.title);
    },
    listIds: async (query: string): Promise<string[]> => {
      const listed = await api(url, `${tasksPath}?${query}`, { token: ownerToken });
      return (listed.body.tasks as Array<{ id: string }>).map((task) => task.id);
    },
  };
}

describe('capabilities a node reports', () => {
  it('lowercases, trims, dedupes, and splits comma-separated strings', async () => {
    expect(await reportedCapabilities([' GPU ', 'gpu', 'Rust', 'go'])).toEqual([
      'gpu',
      'rust',
      'go',
    ]);
    expect(await reportedCapabilities('GPU, rust ,go')).toEqual(['gpu', 'rust', 'go']);
    expect(await reportedCapabilities(['a,b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('drops invalid, empty, and overlong entries and caps at 32', async () => {
    expect(
      await reportedCapabilities(['', '  ', 'has space', 'bad!', 'ok-1', 'x'.repeat(65)]),
    ).toEqual(['ok-1']);
    const many = Array.from({ length: 40 }, (_, i) => `cap-${i}`);
    const normalized = await reportedCapabilities(many);
    expect(normalized).toHaveLength(32);
    expect(normalized[0]).toBe('cap-0');
    expect(normalized[31]).toBe('cap-31');
  });

  it('tolerates nullish and non-string input', async () => {
    expect(await reportedCapabilities(null)).toEqual([]);
    expect(await reportedCapabilities(undefined)).toEqual([]);
    expect(await reportedCapabilities([1, null, 'a', {}])).toEqual(['a']);
    expect(await reportedCapabilities(42)).toEqual([]);
  });

  it('is flat and bounded: ignores nested entries without recursing', async () => {
    expect(await reportedCapabilities([['gpu'], 'rust'])).toEqual(['rust']);
    expect(await reportedCapabilities([['gpu', ['nested']]])).toEqual([]);
    expect(await reportedCapabilities(new Set(['GPU', 'rust']))).toEqual(['gpu', 'rust']);
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(await reportedCapabilities(cyclic)).toEqual([]);
    // Raw input is bounded before splitting and the result stays capped.
    expect(await reportedCapabilities('a,'.repeat(5000))).toEqual(['a']);
    expect(
      await reportedCapabilities(Array.from({ length: 5000 }, (_, i) => `cap${i}`)),
    ).toHaveLength(32);
  });

  it('accepts the documented token characters', async () => {
    const tokens = ['a.b', 'a_b', 'a:b', 'a-b', 'a1'];
    expect(await reportedCapabilities(tokens)).toEqual(tokens);
  });
});

describe('tasks open to a worker', { timeout: 20_000 }, () => {
  it('treats open/pending unassigned tasks as open', async () => {
    const queue = await startQueue();
    await queue.add('open', { status: 'open' });
    await queue.add('pending', { status: 'pending' });
    expect((await queue.list('suitable=1')).sort()).toEqual(['open', 'pending']);
  });

  it('rejects assigned or non-open statuses', async () => {
    const queue = await startQueue();
    await queue.add('assigned', { assignedNodeId: 'node_1' });
    for (const status of ['claimed', 'in_progress', 'completed', 'failed', 'cancelled']) {
      await queue.add(status, { status });
    }
    expect(await queue.list('ranked=1')).toHaveLength(6);
    expect(await queue.list('suitable=1')).toEqual([]);
  });
});

describe('capabilities a node can use', { timeout: 20_000 }, () => {
  /** Which of these single-capability tasks the server offers to a node. */
  async function usable(
    node: { agents?: unknown[]; capabilities?: string[] },
    query: string,
    wanted: string[],
  ) {
    const queue = await startQueue();
    for (const capability of wanted) {
      await queue.add(capability, { requiredCapabilities: [capability] });
    }
    const { token } = await joinWorker(queue.url, queue.ownerToken, 'worker', node);
    return (await queue.list(`suitable=1${query}`, token)).sort();
  }

  it('combines signed-in and installed agents with node and extra capabilities', async () => {
    const agents = [
      agentStub('claude'),
      agentStub('codex', { signedIn: false }),
      agentStub('grok', { installed: false }),
      agentStub('opencode'),
    ];
    expect(
      await usable({ agents, capabilities: ['GPU'] }, '&capabilities=Rust,gpu', [
        'claude',
        'codex',
        'grok',
        'opencode',
        'gpu',
        'rust',
      ]),
    ).toEqual(['claude', 'gpu', 'opencode', 'rust']);
  });

  it('counts bare agent stubs but not entries that are no agent record', async () => {
    expect(
      await usable({ agents: [{ id: 'cursor' }, 'grok'] }, '', ['cursor', 'grok', 'codex']),
    ).toEqual(['cursor']);
  });

  it('handles missing agents and capabilities', async () => {
    expect(await usable({ agents: [] }, '', ['a', 'claude'])).toEqual([]);
    expect(await usable({ agents: [] }, '&capabilities=a', ['a', 'claude'])).toEqual(['a']);
  });
});

describe('tasks suited to a node', { timeout: 20_000 }, () => {
  it('enforces requiredAgent against the agents asking', async () => {
    const queue = await startQueue();
    await queue.add('codex-only', { requiredAgent: 'codex' });
    expect(await queue.list('suitable=1&agents=claude')).toEqual([]);
    expect(await queue.list('suitable=1&agents=codex')).toEqual(['codex-only']);
  });

  it('enforces every required capability via capabilities or agent union', async () => {
    const queue = await startQueue();
    await queue.add('both', { requiredCapabilities: ['gpu', 'claude'] });
    await queue.add('upper-case', { requiredCapabilities: ['GPU'] });
    expect((await queue.list('suitable=1&agents=claude&capabilities=gpu')).sort()).toEqual([
      'both',
      'upper-case',
    ]);
    expect(await queue.list('suitable=1&agents=claude')).toEqual([]);
  });
});

describe('task ranking', { timeout: 20_000 }, () => {
  it('sorts by priority descending', async () => {
    const queue = await startQueue();
    await queue.add('low', { priority: -5 });
    await queue.add('high', { priority: 10 });
    expect(await queue.list('ranked=1')).toEqual(['high', 'low']);
  });

  it('ranks preferredAgent matches first within the same priority when agents are given', async () => {
    const queue = await startQueue();
    await queue.add('other', { priority: 1, preferredAgent: 'claude' });
    queue.advanceClock(1000);
    await queue.add('preferred', { priority: 1, preferredAgent: 'codex' });
    expect(await queue.list('ranked=1&agents=codex')).toEqual(['preferred', 'other']);
    // Without agents the preference does not influence ordering.
    expect(await queue.list('ranked=1')).toEqual(['other', 'preferred']);
  });

  it('breaks ties by createdAt ascending then id ascending', async () => {
    const queue = await startQueue();
    const first = [await queue.add('a'), await queue.add('b'), await queue.add('c')].sort();
    queue.advanceClock(1000);
    const later = await queue.add('d');
    expect(await queue.listIds('ranked=1')).toEqual([...first, later]);
  });

  it('filters by status, intentId, minPriority, and suitability', async () => {
    const queue = await startQueue();
    await queue.add('task_1', { intentId: 'intent_1', priority: 5 });
    await queue.add('task_2', { intentId: 'intent_2', priority: 5, status: 'pending' });
    await queue.add('task_3', { intentId: 'intent_1', priority: 1, status: 'completed' });
    await queue.add('task_4', { priority: 9, requiredCapabilities: ['gpu'] });
    const sorted = async (query: string) => (await queue.list(`ranked=1&${query}`)).sort();
    expect(await sorted('status=open')).toEqual(['task_1', 'task_4']);
    expect(await sorted('status=open,pending')).toEqual(['task_1', 'task_2', 'task_4']);
    expect(await sorted('intentId=intent_1')).toEqual(['task_1', 'task_3']);
    expect(await sorted('intentId=null')).toEqual(['task_4']);
    expect(await sorted('minPriority=5')).toEqual(['task_1', 'task_2', 'task_4']);
    expect(await sorted('suitable=1&capabilities=gpu')).toEqual(['task_1', 'task_2', 'task_4']);
    expect(await sorted('suitable=1')).toEqual(['task_1', 'task_2']);
  });
});

describe('shared task queue server', { timeout: 20_000 }, () => {
  it('creates tasks with queue defaults and validates queue fields', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const worker = await joinWorker(url, ownerToken, 'creator-mac');

    const created = await api(url, '/api/lan/projects/queue-proj/tasks', {
      method: 'POST',
      token: worker.token,
      body: {
        title: 'GPU render pass',
        intentId: 'intent_42',
        priority: 7,
        requiredCapabilities: ['GPU', 'gpu', 'rust'],
        requiredAgent: 'codex',
        preferredAgent: 'claude',
        filesHint: ['src/engine.ts', 'src/scene.ts'],
        description: 'needs a GPU',
      },
    });
    expect(created.status).toBe(201);
    const task = created.body.task as Record<string, unknown>;
    expect(task.status).toBe('open');
    expect(task.intentId).toBe('intent_42');
    expect(task.priority).toBe(7);
    expect(task.requiredCapabilities).toEqual(['gpu', 'rust']);
    expect(task.requiredAgent).toBe('codex');
    expect(task.preferredAgent).toBe('claude');
    expect(task.filesHint).toEqual(['src/engine.ts', 'src/scene.ts']);
    expect(task.claimedAt).toBeNull();
    expect(task.completedAt).toBeNull();
    expect(task.version).toBe(1);

    for (const badBody of [
      { title: 'x', priority: 1001 },
      { title: 'x', priority: 1.5 },
      { title: 'x', priority: 'high' },
      { title: 'x', intentId: 'i'.repeat(129) },
      { title: 'x', intentId: 42 },
      { title: 'x', requiredAgent: 'bob' },
      { title: 'x', preferredAgent: 'bob' },
      { title: 'x', filesHint: Array.from({ length: 65 }, (_, i) => `src/f${i}.ts`) },
      { title: 'x', requiredCapabilities: [42] },
    ]) {
      const bad = await api(url, '/api/lan/projects/queue-proj/tasks', {
        method: 'POST',
        token: worker.token,
        body: badBody,
      });
      expect(bad.status, JSON.stringify(badBody)).toBe(400);
      expect(bad.body.error).toBe('VALIDATION_ERROR');
    }
  });

  it('lists tasks ranked, filtered by status/intent, and suitable for a node', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const worker = await joinWorker(url, ownerToken, 'lister-mac');
    const mk = async (body: Record<string, unknown>) => {
      const res = await api(url, '/api/lan/projects/queue-proj/tasks', {
        method: 'POST',
        token: worker.token,
        body,
      });
      expect(res.status).toBe(201);
      return res.body.task as Record<string, unknown>;
    };
    const low = await mk({ title: 'low', priority: 1, intentId: 'intent_1' });
    const high = await mk({ title: 'high', priority: 10, intentId: 'intent_1' });
    const gpu = await mk({
      title: 'gpu',
      priority: 20,
      intentId: 'intent_2',
      requiredCapabilities: ['gpu'],
    });

    const ranked = await api(url, '/api/lan/projects/queue-proj/tasks?ranked=1', {
      token: worker.token,
    });
    expect(ranked.status).toBe(200);
    expect((ranked.body.tasks as Array<Record<string, unknown>>).map((t) => t.id)).toEqual([
      gpu.id,
      high.id,
      low.id,
    ]);

    const byIntent = await api(
      url,
      '/api/lan/projects/queue-proj/tasks?intentId=intent_1&ranked=true',
      {
        token: worker.token,
      },
    );
    expect((byIntent.body.tasks as Array<Record<string, unknown>>).map((t) => t.id)).toEqual([
      high.id,
      low.id,
    ]);

    const byStatus = await api(url, '/api/lan/projects/queue-proj/tasks?status=completed', {
      token: worker.token,
    });
    expect(byStatus.body.tasks).toEqual([]);

    const suitableNoGpu = await api(url, '/api/lan/projects/queue-proj/tasks?suitable=1', {
      token: worker.token,
    });
    expect((suitableNoGpu.body.tasks as Array<Record<string, unknown>>).map((t) => t.id)).toEqual([
      high.id,
      low.id,
    ]);

    const suitableGpu = await api(
      url,
      '/api/lan/projects/queue-proj/tasks?suitable=true&capabilities=gpu',
      { token: worker.token },
    );
    expect((suitableGpu.body.tasks as Array<Record<string, unknown>>)[0]?.id).toBe(gpu.id);
  });

  it('claim-next picks the highest-ranked suitable task and reports none available', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const worker = await joinWorker(url, ownerToken, 'claimer-mac');
    const client = new LanTeamClient({
      serverUrl: url,
      token: worker.token,
      nodeId: worker.nodeId,
    });
    const mk = async (body: Record<string, unknown>) =>
      client.createTask('queue-proj', body as never);
    await mk({ title: 'low', priority: 1 });
    const high = await mk({ title: 'high', priority: 10, intentId: 'intent_x' });
    await mk({ title: 'gpu only', priority: 99, requiredCapabilities: ['gpu'] });

    const otherIntent = await client.claimNextTask('queue-proj', { intentId: 'intent_other' });
    expect(otherIntent.claimed).toBe(false);
    expect(otherIntent.task).toBeNull();

    const first = await client.claimNextTask('queue-proj', {});
    expect(first.claimed).toBe(true);
    expect(first.task?.id).toBe(high.id);
    expect(first.task?.status).toBe('claimed');
    expect(first.task?.assignedNodeId).toBe(worker.nodeId);
    expect(first.task?.assignedAgent).toBe('claude');
    expect(typeof first.task?.claimedAt).toBe('string');
    expect(first.task?.version).toBe(2);

    // The GPU task is unsuitable without the capability; with it, it claims.
    const second = await client.claimNextTask('queue-proj', { intentId: 'intent_x' });
    expect(second.claimed).toBe(false);
    const gpuClaim = await client.claimNextTask('queue-proj', { capabilities: ['gpu'] });
    expect(gpuClaim.claimed).toBe(true);
    expect(gpuClaim.task?.title).toBe('gpu only');
  });

  it('never double-claims under parallel claim-next from two workers', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice-mac');
    const bob = await joinWorker(url, ownerToken, 'bob-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });
    const bobClient = new LanTeamClient({ serverUrl: url, token: bob.token, nodeId: bob.nodeId });
    const only = await aliceClient.createTask('queue-proj', { title: 'only task', priority: 5 });

    const [a, b] = await Promise.all([
      aliceClient.claimNextTask('queue-proj', {}),
      bobClient.claimNextTask('queue-proj', {}),
    ]);
    const winners = [a, b].filter((r) => r.claimed);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.task?.id).toBe(only.id);
    const loser = winners[0] === a ? b : a;
    expect(loser.claimed).toBe(false);

    const listed = await aliceClient.listTasks('queue-proj');
    const stored = listed.find((t) => t.id === only.id);
    expect(stored?.status).toBe('claimed');
    expect([alice.nodeId, bob.nodeId]).toContain(stored?.assignedNodeId);
    expect(stored?.assignedNodeId).toBe(winners[0]?.task?.assignedNodeId);
  });

  it('claims a specific task atomically and rejects double-claim and capability mismatch', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice2-mac', {
      agents: [agentStub('claude')],
    });
    const bob = await joinWorker(url, ownerToken, 'bob2-mac', {
      agents: [agentStub('codex')],
    });
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });
    const gpuTask = await aliceClient.createTask('queue-proj', {
      title: 'gpu task',
      requiredCapabilities: ['gpu'],
    });

    const mismatch = await api(url, `/api/lan/projects/queue-proj/tasks/${gpuTask.id}/claim`, {
      method: 'POST',
      token: alice.token,
      body: {},
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error).toBe('CAPABILITY_MISMATCH');

    const claimed = await aliceClient.claimTask('queue-proj', gpuTask.id, {
      capabilities: ['gpu'],
    });
    expect(claimed.status).toBe('claimed');
    expect(claimed.assignedNodeId).toBe(alice.nodeId);
    expect(claimed.version).toBe(2);

    const double = await api(url, `/api/lan/projects/queue-proj/tasks/${gpuTask.id}/claim`, {
      method: 'POST',
      token: bob.token,
      body: { capabilities: ['gpu'], agentId: 'codex' },
    });
    expect(double.status).toBe(409);
    expect(double.body.error).toBe('TASK_ALREADY_CLAIMED');

    // Parallel specific claims on a fresh task: exactly one wins.
    const raceTask = await aliceClient.createTask('queue-proj', { title: 'race', priority: 3 });
    const bobClient = new LanTeamClient({ serverUrl: url, token: bob.token, nodeId: bob.nodeId });
    const outcomes = await Promise.allSettled([
      aliceClient.claimTask('queue-proj', raceTask.id, {}),
      bobClient.claimTask('queue-proj', raceTask.id, { agentId: 'codex' }),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === 'rejected');
    expect(rejected?.status).toBe('rejected');
    if (rejected?.status === 'rejected') {
      expect(rejected.reason).toMatchObject({ status: 409 });
    }
  });

  it('completes assigned tasks, rejects unauthorized complete/release, and honors versions', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice3-mac');
    const bob = await joinWorker(url, ownerToken, 'bob3-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });
    const bobClient = new LanTeamClient({ serverUrl: url, token: bob.token, nodeId: bob.nodeId });

    const task = await aliceClient.createTask('queue-proj', { title: 'finish me' });
    await aliceClient.claimTask('queue-proj', task.id, {});

    const bobComplete = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/complete`, {
      method: 'POST',
      token: bob.token,
      body: { summary: 'mine?' },
    });
    expect(bobComplete.status).toBe(403);

    const bobRelease = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/release`, {
      method: 'POST',
      token: bob.token,
      body: {},
    });
    expect(bobRelease.status).toBe(403);

    const stale = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/complete`, {
      method: 'POST',
      token: alice.token,
      body: { summary: 'x', expectedVersion: 1 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('VERSION_CONFLICT');

    const completed = await aliceClient.completeTask('queue-proj', task.id, {
      summary: 'rendered frames',
    });
    expect(completed.status).toBe('completed');
    expect(completed.resultSummary).toBe('rendered frames');
    expect(typeof completed.completedAt).toBe('string');
    expect(completed.version).toBe(3);

    const failedTask = await aliceClient.createTask('queue-proj', { title: 'will fail' });
    await bobClient.claimNextTask('queue-proj', {});
    // bob claimed the only remaining open task (failedTask).
    const failed = await bobClient.completeTask('queue-proj', failedTask.id, {
      summary: 'gpu melted',
      status: 'failed',
    });
    expect(failed.status).toBe('failed');
    expect(failed.resultSummary).toBe('gpu melted');

    const events = await api(url, '/api/lan/projects/queue-proj/events?sinceSeq=0', {
      token: alice.token,
    });
    const types = (events.body.events as Array<Record<string, unknown>>).map((e) => e.type);
    expect(types).toContain('task_claimed');
    expect(types).toContain('task_completed');
    expect(types).toContain('task_failed');
  });

  it('keeps what failed on the task for the next worker, and refuses to drop it silently', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const node = await joinWorker(url, ownerToken, 'alice5-mac');
    const client = new LanTeamClient({ serverUrl: url, token: node.token, nodeId: node.nodeId });
    const { id } = await client.createTask('queue-proj', { title: 'hard one' });
    const claim = () => client.claimTask('queue-proj', id, {});

    await claim();
    await expect(client.releaseTask('queue-proj', id, {})).rejects.toMatchObject({
      code: 'REASON_REQUIRED',
    });
    await expect(client.completeTask('queue-proj', id, { status: 'failed' })).rejects.toMatchObject(
      { code: 'SUMMARY_REQUIRED' },
    );
    const back = await client.releaseTask('queue-proj', id, 'the push was refused');
    expect(back.failedApproaches).toMatchObject([
      { seq: 1, result: 'the push was refused', recordedByNodeId: node.nodeId },
    ]);

    // A worker that never started has nothing to teach.
    await claim();
    await client.releaseTask('queue-proj', id, { reason: 'no credits', notTried: true });
    await claim();
    const failed = await client.completeTask('queue-proj', id, {
      status: 'failed',
      summary: 'needs a login',
    });
    expect(failed.failedApproaches?.map((note) => note.result)).toEqual([
      'the push was refused',
      'needs a login',
    ]);
  });

  it('releases a claimed task back to open so another node can reclaim it', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice4-mac');
    const bob = await joinWorker(url, ownerToken, 'bob4-mac', { agents: [agentStub('codex')] });
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });
    const bobClient = new LanTeamClient({ serverUrl: url, token: bob.token, nodeId: bob.nodeId });

    const task = await aliceClient.createTask('queue-proj', { title: 'boomerang' });
    await aliceClient.claimNextTask('queue-proj', {});

    const released = await aliceClient.releaseTask('queue-proj', task.id, {
      reason: 'blocked on assets',
    });
    expect(released.status).toBe('open');
    expect(released.assignedNodeId).toBeNull();
    expect(released.assignedAgent).toBeNull();
    expect(released.claimedAt).toBeNull();
    expect(released.version).toBe(3);

    const reclaimed = await bobClient.claimNextTask('queue-proj', {});
    expect(reclaimed.claimed).toBe(true);
    expect(reclaimed.task?.id).toBe(task.id);
    expect(reclaimed.task?.assignedNodeId).toBe(bob.nodeId);
    expect(reclaimed.task?.assignedAgent).toBe('codex');
  });

  it('persists heartbeat capabilities on the node and uses them for suitability', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const worker = await joinWorker(url, ownerToken, 'gpu-mac', {
      agents: [agentStub('claude')],
      capabilities: ['initial-cap'],
    });
    const client = new LanTeamClient({
      serverUrl: url,
      token: worker.token,
      nodeId: worker.nodeId,
    });

    const nodesBefore = await client.listNodes();
    expect(nodesBefore.find((n) => n.nodeId === worker.nodeId)?.capabilities).toEqual([
      'initial-cap',
    ]);

    await client.heartbeat([agentStub('claude')], { capabilities: ['GPU', 'Rust'] });
    const nodesAfter = await client.listNodes();
    expect(nodesAfter.find((n) => n.nodeId === worker.nodeId)?.capabilities).toEqual([
      'gpu',
      'rust',
    ]);

    await client.createTask('queue-proj', {
      title: 'needs gpu',
      priority: 4,
      requiredCapabilities: ['gpu'],
    });
    // No per-request capabilities: the persisted heartbeat capability applies.
    const claim = await client.claimNextTask('queue-proj', {});
    expect(claim.claimed).toBe(true);
    expect(claim.task?.title).toBe('needs gpu');
  });

  it('filters claim-next by intentId and minPriority, and lets the owner claim with body context', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const worker = await joinWorker(url, ownerToken, 'filter-mac');
    const ownerClient = new LanTeamClient({
      serverUrl: url,
      token: ownerToken,
      nodeId: 'owner',
      role: 'owner',
    });
    const workerClient = new LanTeamClient({
      serverUrl: url,
      token: worker.token,
      nodeId: worker.nodeId,
    });
    await workerClient.createTask('queue-proj', {
      title: 'low intent-a',
      intentId: 'intent_a',
      priority: 1,
    });
    await workerClient.createTask('queue-proj', {
      title: 'high intent-b',
      intentId: 'intent_b',
      priority: 50,
    });
    await workerClient.createTask('queue-proj', {
      title: 'codex only',
      intentId: 'intent_b',
      priority: 60,
      requiredAgent: 'codex',
    });

    const tooLow = await workerClient.claimNextTask('queue-proj', { minPriority: 100 });
    expect(tooLow.claimed).toBe(false);

    const intentA = await workerClient.claimNextTask('queue-proj', { intentId: 'intent_a' });
    expect(intentA.task?.title).toBe('low intent-a');

    // Worker (claude only) cannot suit the codex-only task even at high priority.
    const skipCodex = await workerClient.claimNextTask('queue-proj', {});
    expect(skipCodex.task?.title).toBe('high intent-b');

    // Owner has no registered node, so body agents/capabilities drive suitability.
    const ownerClaim = await ownerClient.claimNextTask('queue-proj', { agentId: 'codex' });
    expect(ownerClaim.claimed).toBe(true);
    expect(ownerClaim.task?.title).toBe('codex only');
    expect(ownerClaim.task?.assignedNodeId).toBe('owner');
    expect(ownerClaim.task?.assignedAgent).toBe('codex');
  });

  it("rejects cross-node PATCH on another node's claimed task (P1-01)", async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'patch-alice-mac');
    const bob = await joinWorker(url, ownerToken, 'patch-bob-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });

    const claimedTask = await aliceClient.createTask('queue-proj', { title: 'alice claimed' });
    await aliceClient.claimTask('queue-proj', claimedTask.id, {});

    // Bob (not owner, not assignee) may not patch Alice's claimed task at all.
    const bobPatch = await api(url, `/api/lan/projects/queue-proj/tasks/${claimedTask.id}`, {
      method: 'PATCH',
      token: bob.token,
      body: { expectedVersion: 2, title: 'hijacked by bob' },
    });
    expect(bobPatch.status).toBe(403);
    expect(bobPatch.body.error).toBe('FORBIDDEN');

    // Bob may not reassign Alice's task to himself either.
    const bobReassign = await api(url, `/api/lan/projects/queue-proj/tasks/${claimedTask.id}`, {
      method: 'PATCH',
      token: bob.token,
      body: { expectedVersion: 2, assignedNodeId: bob.nodeId },
    });
    expect(bobReassign.status).toBe(403);
    expect(bobReassign.body.error).toBe('FORBIDDEN');

    // The assignee may not alter scheduling fields on an actively claimed task.
    const alicePriority = await api(url, `/api/lan/projects/queue-proj/tasks/${claimedTask.id}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 2, priority: 99 },
    });
    expect(alicePriority.status).toBe(403);

    // The assignee may update working fields on her claimed task.
    const alicePatch = await api(url, `/api/lan/projects/queue-proj/tasks/${claimedTask.id}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 2, title: 'alice claimed (updated)', resultSummary: 'working' },
    });
    expect(alicePatch.status).toBe(200);
    expect((alicePatch.body.task as Record<string, unknown>).title).toBe('alice claimed (updated)');

    // On an open task, a non-creator may not patch title or scheduling fields;
    // the creator may alter priority on her own open task.
    const openTask = await aliceClient.createTask('queue-proj', { title: 'alice open' });
    const bobOpenPatch = await api(url, `/api/lan/projects/queue-proj/tasks/${openTask.id}`, {
      method: 'PATCH',
      token: bob.token,
      body: { expectedVersion: 1, title: 'bob was here' },
    });
    expect(bobOpenPatch.status).toBe(403);
    const bobOpenPriority = await api(url, `/api/lan/projects/queue-proj/tasks/${openTask.id}`, {
      method: 'PATCH',
      token: bob.token,
      body: { expectedVersion: 1, priority: 99 },
    });
    expect(bobOpenPriority.status).toBe(403);
    const bobOpenReassign = await api(url, `/api/lan/projects/queue-proj/tasks/${openTask.id}`, {
      method: 'PATCH',
      token: bob.token,
      body: { expectedVersion: 1, assignedNodeId: bob.nodeId },
    });
    expect(bobOpenReassign.status).toBe(403);
    const aliceOpenPriority = await api(url, `/api/lan/projects/queue-proj/tasks/${openTask.id}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 1, priority: 9 },
    });
    expect(aliceOpenPriority.status).toBe(200);
    expect((aliceOpenPriority.body.task as Record<string, unknown>).priority).toBe(9);

    // The owner may patch any task, including one claimed by another node.
    const ownerPatch = await api(url, `/api/lan/projects/queue-proj/tasks/${claimedTask.id}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { expectedVersion: 3, title: 'owner edit' },
    });
    expect(ownerPatch.status).toBe(200);
  });

  it('rejects non-owner PATCH assigning any node regardless of status (P1-01)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'patch-assign-alice-mac');
    const bob = await joinWorker(url, ownerToken, 'patch-assign-bob-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });

    const task = await aliceClient.createTask('queue-proj', { title: 'finished task' });
    await aliceClient.claimTask('queue-proj', task.id, {});
    await aliceClient.completeTask('queue-proj', task.id, { summary: 'done' });
    // The task is now completed (version 3) and still assigned to Alice.
    // A non-owner may not set assignedNodeId to any non-null value there,
    // not even to herself - claim/claim-next are the only way to claim.
    for (const assignedNodeId of [alice.nodeId, bob.nodeId]) {
      const attempt = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}`, {
        method: 'PATCH',
        token: alice.token,
        body: { expectedVersion: 3, assignedNodeId },
      });
      expect(attempt.status, assignedNodeId).toBe(403);
      expect(attempt.body.error).toBe('FORBIDDEN');
    }

    // The same holds on a failed task.
    const failedTask = await aliceClient.createTask('queue-proj', { title: 'failed task' });
    await aliceClient.claimTask('queue-proj', failedTask.id, {});
    await aliceClient.completeTask('queue-proj', failedTask.id, {
      summary: 'boom',
      status: 'failed',
    });
    const failedAssign = await api(url, `/api/lan/projects/queue-proj/tasks/${failedTask.id}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 3, assignedNodeId: alice.nodeId },
    });
    expect(failedAssign.status).toBe(403);
    expect(failedAssign.body.error).toBe('FORBIDDEN');

    // The assignee may unassign herself by setting assignedNodeId to null.
    const unassigned = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 3, assignedNodeId: null },
    });
    expect(unassigned.status).toBe(200);
    expect((unassigned.body.task as Record<string, unknown>).assignedNodeId).toBeNull();

    // The owner may still assign any task to any node via PATCH.
    const ownerAssign = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { expectedVersion: 4, assignedNodeId: bob.nodeId },
    });
    expect(ownerAssign.status).toBe(200);
    expect((ownerAssign.body.task as Record<string, unknown>).assignedNodeId).toBe(bob.nodeId);
  });

  it('synchronizes claimedAt/completedAt on PATCH status changes (P2-02)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'lifecycle-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });
    const task = await aliceClient.createTask('queue-proj', { title: 'lifecycle' });
    expect(task.claimedAt).toBeNull();
    expect(task.completedAt).toBeNull();

    // The owner patches here so the sequence can move through
    // claimed/in_progress regardless of assignment state.
    const patch = async (
      expectedVersion: number,
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const res = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}`, {
        method: 'PATCH',
        token: ownerToken,
        body: { expectedVersion, ...body },
      });
      expect(res.status, JSON.stringify(body)).toBe(200);
      return res.body.task as Record<string, unknown>;
    };

    const inProgress = await patch(1, { status: 'in_progress' });
    expect(typeof inProgress.claimedAt).toBe('string');
    expect(inProgress.completedAt).toBeNull();
    const claimedAt = inProgress.claimedAt;

    // claimed/in_progress preserve an existing claimedAt.
    const claimed = await patch(2, { status: 'claimed' });
    expect(claimed.claimedAt).toBe(claimedAt);
    expect(claimed.completedAt).toBeNull();

    // completed stamps completedAt server-side, ignoring client timestamps.
    const completed = await patch(3, {
      status: 'completed',
      claimedAt: '2000-01-01T00:00:00.000Z',
      completedAt: '2000-01-01T00:00:00.000Z',
    });
    expect(completed.claimedAt).toBe(claimedAt);
    expect(typeof completed.completedAt).toBe('string');
    expect(completed.completedAt).not.toBe('2000-01-01T00:00:00.000Z');
    const completedAt = completed.completedAt;

    // cancelled preserves an existing completedAt.
    const cancelled = await patch(4, { status: 'cancelled' });
    expect(cancelled.claimedAt).toBe(claimedAt);
    expect(cancelled.completedAt).toBe(completedAt);

    // Reopening clears both timestamps.
    const reopened = await patch(5, { status: 'open' });
    expect(reopened.claimedAt).toBeNull();
    expect(reopened.completedAt).toBeNull();

    const failed = await patch(6, { status: 'failed' });
    expect(failed.claimedAt).toBeNull();
    expect(typeof failed.completedAt).toBe('string');

    const pending = await patch(7, { status: 'pending' });
    expect(pending.claimedAt).toBeNull();
    expect(pending.completedAt).toBeNull();

    // cancelled without a prior completedAt stamps it now.
    const cancelledFresh = await patch(8, { status: 'cancelled' });
    expect(cancelledFresh.claimedAt).toBeNull();
    expect(typeof cancelledFresh.completedAt).toBe('string');
  });

  it('rejects non-owner POST /tasks that assigns any node (P1-01)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'assign-alice-mac');
    const bob = await joinWorker(url, ownerToken, 'assign-bob-mac');

    const spoofed = await api(url, '/api/lan/projects/queue-proj/tasks', {
      method: 'POST',
      token: bob.token,
      body: { title: 'pre-claimed for alice', assignedNodeId: alice.nodeId },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.error).toBe('FORBIDDEN');

    // Even assigning the task to oneself is rejected for non-owners:
    // workers must use claim/claim-next instead of pre-assigning. The
    // owner assigning any task to any node remains allowed.
    const selfAssigned = await api(url, '/api/lan/projects/queue-proj/tasks', {
      method: 'POST',
      token: bob.token,
      body: { title: 'bob for bob', assignedNodeId: bob.nodeId },
    });
    expect(selfAssigned.status).toBe(403);
    expect(selfAssigned.body.error).toBe('FORBIDDEN');

    const ownerAssigned = await api(url, '/api/lan/projects/queue-proj/tasks', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'owner for alice', assignedNodeId: alice.nodeId },
    });
    expect(ownerAssigned.status).toBe(201);
    expect((ownerAssigned.body.task as Record<string, unknown>).assignedNodeId).toBe(alice.nodeId);
  });

  it('rejects malformed expectedVersion with 400 instead of ignoring it (P2-01)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'version-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });
    const task = await aliceClient.createTask('queue-proj', { title: 'versioned' });
    await aliceClient.claimTask('queue-proj', task.id, {});

    for (const malformed of ['abc', 0, -1, 1.5]) {
      const completed = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/complete`, {
        method: 'POST',
        token: alice.token,
        body: { summary: 'x', expectedVersion: malformed },
      });
      expect(completed.status, `expectedVersion=${JSON.stringify(malformed)}`).toBe(400);
      expect(completed.body.error).toBe('VALIDATION_ERROR');

      const released = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/release`, {
        method: 'POST',
        token: alice.token,
        body: { expectedVersion: malformed },
      });
      expect(released.status, `expectedVersion=${JSON.stringify(malformed)}`).toBe(400);
      expect(released.body.error).toBe('VALIDATION_ERROR');

      const patched = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}`, {
        method: 'PATCH',
        token: alice.token,
        body: { expectedVersion: malformed, title: 'nope' },
      });
      expect(patched.status, `expectedVersion=${JSON.stringify(malformed)}`).toBe(400);
      expect(patched.body.error).toBe('VALIDATION_ERROR');
    }

    // Malformed expectedVersion is also rejected on claim and claim-next,
    // even though claim-next has no version to compare against.
    const open = await aliceClient.createTask('queue-proj', { title: 'still open' });
    const claim = await api(url, `/api/lan/projects/queue-proj/tasks/${open.id}/claim`, {
      method: 'POST',
      token: alice.token,
      body: { expectedVersion: 0 },
    });
    expect(claim.status).toBe(400);
    expect(claim.body.error).toBe('VALIDATION_ERROR');
    const claimNext = await api(url, '/api/lan/projects/queue-proj/tasks/claim-next', {
      method: 'POST',
      token: alice.token,
      body: { expectedVersion: 'abc' },
    });
    expect(claimNext.status).toBe(400);
    expect(claimNext.body.error).toBe('VALIDATION_ERROR');

    // A well-formed but stale version still conflicts (409), proving the
    // malformed cases above were not merely version conflicts.
    const stale = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/complete`, {
      method: 'POST',
      token: alice.token,
      body: { summary: 'x', expectedVersion: 1 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('VERSION_CONFLICT');
  });

  it('rejects oversized task fields on create/patch/claim/complete/release (P2-02)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'bounds-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });

    const badCreates: Array<Record<string, unknown>> = [
      { title: 't'.repeat(257) },
      { summary: 's'.repeat(257) },
      { title: 'ok', description: 'd'.repeat(4001) },
      { title: 'ok', intentId: 'i'.repeat(129) },
      { title: 'ok', filesHint: ['x'.repeat(513)] },
      { title: 'ok', assignedAgent: 'a'.repeat(65) },
      { title: 'ok', resultSummary: 'r'.repeat(2001) },
      { title: 'ok', priority: 1001 },
    ];
    for (const badBody of badCreates) {
      const bad = await api(url, '/api/lan/projects/queue-proj/tasks', {
        method: 'POST',
        token: alice.token,
        body: badBody,
      });
      expect(bad.status, JSON.stringify(badBody).slice(0, 80)).toBe(400);
      expect(bad.body.error).toBe('VALIDATION_ERROR');
    }

    const task = await aliceClient.createTask('queue-proj', { title: 'bound me' });
    await aliceClient.claimTask('queue-proj', task.id, {});

    const badComplete = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/complete`, {
      method: 'POST',
      token: alice.token,
      body: { summary: 's'.repeat(2001) },
    });
    expect(badComplete.status).toBe(400);
    expect(badComplete.body.error).toBe('VALIDATION_ERROR');

    const badRelease = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}/release`, {
      method: 'POST',
      token: alice.token,
      body: { reason: 'r'.repeat(2001) },
    });
    expect(badRelease.status).toBe(400);
    expect(badRelease.body.error).toBe('VALIDATION_ERROR');

    const badPatch = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 2, resultSummary: 'r'.repeat(2001) },
    });
    expect(badPatch.status).toBe(400);
    expect(badPatch.body.error).toBe('VALIDATION_ERROR');

    const badAgentClaim = await api(url, '/api/lan/projects/queue-proj/tasks/claim-next', {
      method: 'POST',
      token: alice.token,
      body: { agentId: 'a'.repeat(65) },
    });
    expect(badAgentClaim.status).toBe(400);
    expect(badAgentClaim.body.error).toBe('VALIDATION_ERROR');

    const badMinPriority = await api(url, '/api/lan/projects/queue-proj/tasks/claim-next', {
      method: 'POST',
      token: alice.token,
      body: { minPriority: 1001 },
    });
    expect(badMinPriority.status).toBe(400);
    expect(badMinPriority.body.error).toBe('VALIDATION_ERROR');

    const badClaimIntent = await api(url, '/api/lan/projects/queue-proj/tasks/claim-next', {
      method: 'POST',
      token: alice.token,
      body: { intentId: 'i'.repeat(129) },
    });
    expect(badClaimIntent.status).toBe(400);
    expect(badClaimIntent.body.error).toBe('VALIDATION_ERROR');
  });

  it('rejects oversized GET /tasks query params (P2-02)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'query-bounds-mac');

    const oversizedQueries = [
      `intentId=${'i'.repeat(129)}`,
      `status=${'s'.repeat(129)}`,
      `ranked=1&capabilities=${'c'.repeat(1025)}`,
      'minPriority=1001',
      'minPriority=-1001',
      'minPriority=1.5',
    ];
    for (const query of oversizedQueries) {
      const res = await api(url, `/api/lan/projects/queue-proj/tasks?${query}`, {
        token: alice.token,
      });
      expect(res.status, query.slice(0, 60)).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
    }
  });

  it('rejects malformed requiredCapabilities on task creation (P2-03)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'caps-mac');

    const badBodies: Array<Record<string, unknown>> = [
      { title: 'x', requiredCapabilities: [['gpu']] },
      { title: 'x', requiredCapabilities: [['gpu', 'rust']] },
      { title: 'x', requiredCapabilities: ['bad!'] },
      { title: 'x', requiredCapabilities: ['has space'] },
      { title: 'x', requiredCapabilities: ['x'.repeat(65)] },
      { title: 'x', requiredCapabilities: 'bad!' },
      {
        title: 'x',
        requiredCapabilities: Array.from({ length: 33 }, (_, i) => `cap-${i}`),
      },
    ];
    for (const badBody of badBodies) {
      const bad = await api(url, '/api/lan/projects/queue-proj/tasks', {
        method: 'POST',
        token: alice.token,
        body: badBody,
      });
      expect(bad.status, JSON.stringify(badBody).slice(0, 80)).toBe(400);
      expect(bad.body.error).toBe('VALIDATION_ERROR');
    }
  });

  it('never persists or echoes unknown extra properties on POST /tasks (P2-04)', async () => {
    const { url, ownerToken, dataDir } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'allowlist-mac');

    const created = await api(url, '/api/lan/projects/queue-proj/tasks', {
      method: 'POST',
      token: alice.token,
      body: {
        title: 'allowlisted task',
        apiKey: 'secret-123',
        accessToken: 'secret-456',
        nestedSecret: { value: 'secret-789' },
      },
    });
    expect(created.status).toBe(201);
    const task = created.body.task as Record<string, unknown>;
    expect(task.apiKey).toBeUndefined();
    expect(task.accessToken).toBeUndefined();
    expect(task.nestedSecret).toBeUndefined();
    expect(JSON.stringify(created.body)).not.toContain('secret-123');
    expect(JSON.stringify(created.body)).not.toContain('secret-456');
    expect(JSON.stringify(created.body)).not.toContain('secret-789');

    const fetched = await api(url, `/api/lan/projects/queue-proj/tasks/${task.id as string}`, {
      token: alice.token,
    });
    expect(fetched.status).toBe(200);
    expect(JSON.stringify(fetched.body)).not.toContain('secret-123');

    const listed = await api(url, '/api/lan/projects/queue-proj/tasks', { token: alice.token });
    expect(JSON.stringify(listed.body)).not.toContain('secret-123');

    const persisted = readFileSync(path.join(dataDir, 'lan-state.json'), 'utf8');
    expect(persisted).not.toContain('secret-123');
    expect(persisted).not.toContain('secret-456');
    expect(persisted).not.toContain('secret-789');
  });

  it('rejects unauthenticated task mutations with 401 (P2-05)', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'unauth-mac');
    const aliceClient = new LanTeamClient({
      serverUrl: url,
      token: alice.token,
      nodeId: alice.nodeId,
    });
    const task = await aliceClient.createTask('queue-proj', { title: 'guarded' });

    const unauthenticatedCalls: Array<{ pathname: string; method: string; body?: unknown }> = [
      { pathname: '/api/lan/projects/queue-proj/tasks', method: 'POST', body: { title: 'x' } },
      {
        pathname: `/api/lan/projects/queue-proj/tasks/${task.id}`,
        method: 'PATCH',
        body: { expectedVersion: 1, title: 'x' },
      },
      { pathname: '/api/lan/projects/queue-proj/tasks/claim-next', method: 'POST', body: {} },
      { pathname: `/api/lan/projects/queue-proj/tasks/${task.id}/claim`, method: 'POST', body: {} },
      {
        pathname: `/api/lan/projects/queue-proj/tasks/${task.id}/complete`,
        method: 'POST',
        body: { summary: 'x' },
      },
      {
        pathname: `/api/lan/projects/queue-proj/tasks/${task.id}/release`,
        method: 'POST',
        body: {},
      },
    ];
    for (const call of unauthenticatedCalls) {
      const res = await api(url, call.pathname, { method: call.method, body: call.body });
      expect(res.status, `${call.method} ${call.pathname}`).toBe(401);
      expect(res.body.error).toBe('UNAUTHORIZED');
    }
  });
});
