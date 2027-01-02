import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LanTeamClient } from '@intentmeans/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type LanTeamServer, startLanTeamServer } from './helpers/lan-server.js';

type Json = Record<string, unknown>;
type Task = Json & { id: string; version: number };

const PROJECT = '/api/lan/projects/intent-means';
const MISSING = `${PROJECT}/tasks/task_missing`;

let server: LanTeamServer;
let dataDir: string;
let ownerToken: string;
let workerToken: string;
let workerId: string;
let otherToken: string;

async function call(
  method: string,
  route: string,
  body?: unknown,
  token: string = ownerToken,
): Promise<{ status: number; body: Json }> {
  const response = await fetch(`${server.url}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Json };
}

async function joinWorker(name: string): Promise<{ token: string; nodeId: string }> {
  const pair = await call('POST', '/api/lan/pair', {});
  const joined = await LanTeamClient.join({
    serverUrl: server.url,
    code: String(pair.body.code),
    nodeName: name,
  });
  return { token: String(joined.token), nodeId: String(joined.nodeId) };
}

async function createTask(body: Json = {}, token: string = ownerToken): Promise<Task> {
  const created = await call('POST', `${PROJECT}/tasks`, { title: 'work', ...body }, token);
  expect(created.status).toBe(201);
  return created.body.task as Task;
}

async function claimedTask(token: string = workerToken): Promise<Task> {
  const task = await createTask();
  const claimed = await call(
    'POST',
    `${PROJECT}/tasks/${task.id}/claim`,
    { agent: 'claude' },
    token,
  );
  expect(claimed.status).toBe(200);
  return claimed.body.task as Task;
}

async function events(query: string, token: string = ownerToken): Promise<Json> {
  const result = await call('GET', `${PROJECT}/events?${query}`, undefined, token);
  expect(result.status).toBe(200);
  return result.body;
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'lan-task-routes-'));
  server = await startLanTeamServer({ dataDir, port: 0, projects: ['intent-means'] });
  ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
  ({ token: workerToken, nodeId: workerId } = await joinWorker('worker-a'));
  ({ token: otherToken } = await joinWorker('worker-b'));
});

afterAll(async () => {
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('LAN routing', () => {
  it.each([
    ['GET', '/nope'],
    ['GET', '/api/lan'],
    ['GET', '/api/lan/unknown'],
    ['PUT', '/api/lan/projects'],
    ['PUT', '/api/lan/nodes/x'],
    ['DELETE', `${PROJECT}/tasks`],
    ['GET', `${PROJECT}/unknown`],
    ['DELETE', `${PROJECT}/intent`],
  ])('answers 404 for %s %s', async (method, route) => {
    expect((await call(method, route)).status).toBe(404);
  });

  it('serves the same project through the v1 alias and the overview through every alias', async () => {
    const lan = await call('GET', PROJECT);
    expect(lan.status).toBe(200);
    expect(await call('GET', '/api/v1/projects/intent-means')).toEqual(lan);
    for (const route of ['/api/team/overview', '/api/lan/team/overview', '/api/lan/overview']) {
      const overview = await call('GET', route);
      expect(overview.status).toBe(200);
      expect(overview.body.nodes).toMatchObject({ total: 2, online: 2, stale: 0 });
      expect(JSON.stringify(overview.body)).not.toMatch(/tokenHash/i);
    }
    expect((await call('GET', '/api/lan/projects/nope')).status).toBe(404);
  });

  it('looks up single nodes', async () => {
    const found = await call('GET', `/api/lan/nodes/${workerId}`);
    expect(found.body.node).toMatchObject({ nodeId: workerId, nodeName: 'worker-a' });
    expect((await call('GET', '/api/lan/nodes/nope')).body.error).toBe('NODE_NOT_FOUND');
  });

  it.each([
    ['GET', ''],
    ['PATCH', ''],
    ['POST', '/claim'],
    ['POST', '/complete'],
    ['POST', '/release'],
    ['POST', '/renew'],
    ['POST', '/reclaim'],
    ['POST', '/progress'],
    ['POST', '/handoff'],
    ['POST', '/directives'],
    ['GET', '/directives'],
    ['GET', '/failed-approaches'],
  ])('answers TASK_NOT_FOUND for %s on a missing task%s', async (method, suffix) => {
    const result = await call(method, `${MISSING}${suffix}`, method === 'GET' ? undefined : {});
    expect(result).toMatchObject({ status: 404, body: { error: 'TASK_NOT_FOUND' } });
  });
});

describe('task input validation', () => {
  it.each<[string, Json, string]>([
    ['no title', { title: ' ' }, 'title is required'],
    ['a long title', { title: 'x'.repeat(257) }, 'title is 257 characters'],
    ['a long description', { description: 'x'.repeat(4001) }, 'description is 4001'],
    ['a numeric node', { assignedNodeId: 5 }, 'assignedNodeId must be a string'],
    ['an unknown agent', { requiredAgent: 'hal' }, 'requiredAgent must be one of'],
    ['a numeric agent', { preferredAgent: 1 }, 'preferredAgent must be one of'],
    ['a numeric intent', { intentId: 5 }, 'intentId must be a string'],
    ['a long intent', { intentId: 'x'.repeat(129) }, 'intentId must be at most 128'],
    ['a fractional priority', { priority: 1.5 }, 'priority must be an integer'],
    ['a large priority', { priority: '1001' }, 'priority must be an integer'],
    ['a boolean priority', { priority: true }, 'priority must be an integer'],
    ['numeric capabilities', { requiredCapabilities: 5 }, 'must be an array of strings'],
    ['nested capabilities', { requiredCapabilities: [['a']] }, 'must be an array of strings'],
    ['malformed capabilities', { requiredCapabilities: ['a b'] }, 'invalid capability token'],
    [
      'too many capability entries',
      { requiredCapabilities: Array.from({ length: 129 }, () => 'a') },
      'at most 128 entries',
    ],
    [
      'too many capability tokens',
      { requiredCapabilities: Array.from({ length: 33 }, (_, i) => `c${i}`).join(',') },
      'at most 32 entries',
    ],
    [
      'an oversized capability string',
      { requiredCapabilities: ['x'.repeat(2049)] },
      'at most 2048 characters',
    ],
    ['a numeric files hint', { filesHint: 5 }, 'filesHint must be an array of strings'],
    ['an empty file', { filesHint: [''] }, 'array of non-empty strings'],
    ['a long file', { filesHint: ['x'.repeat(513)] }, 'at most 512 characters'],
    [
      'too many files',
      { filesHint: Array.from({ length: 65 }, (_, i) => `f${i}`) },
      'at most 64 entries',
    ],
  ])('rejects a task with %s', async (_label, body, message) => {
    const result = await call('POST', `${PROJECT}/tasks`, { title: 'work', ...body });
    expect(result.status).toBe(400);
    expect(result.body.message).toContain(message);
  });

  it('normalizes accepted scheduling fields', async () => {
    const task = await createTask({
      title: undefined,
      description: 'only a description',
      priority: ' 7 ',
      requiredCapabilities: 'GPU, tier:small,gpu',
      filesHint: 'src/a.ts, ./src/a.ts, /etc/passwd',
      intentId: '  ',
      requiredAgent: 'codex',
    });
    expect(task).toMatchObject({
      title: 'only a description',
      priority: 7,
      filesHint: ['src/a.ts'],
      intentId: null,
      requiredAgent: 'codex',
      status: 'open',
    });
    expect([...(task.requiredCapabilities as string[])].sort()).toEqual(['gpu', 'tier:small']);
  });

  it('only lets the owner pre-assign a task', async () => {
    const worker = await call(
      'POST',
      `${PROJECT}/tasks`,
      { title: 'mine', assignedNodeId: workerId },
      workerToken,
    );
    expect(worker.status).toBe(403);
    expect((await createTask({ assignedNodeId: workerId })).assignedNodeId).toBe(workerId);
  });

  it.each([{ expectedVersion: 0 }, { expectedVersion: 'x' }, { version: 1.5 }])(
    'rejects the malformed version %j',
    async (body) => {
      const task = await createTask();
      const result = await call('PATCH', `${PROJECT}/tasks/${task.id}`, body);
      expect(result.body.message).toBe('expectedVersion must be a positive integer');
      const query = await call('PATCH', `${PROJECT}/tasks/${task.id}?expectedVersion=x`, {});
      expect(query.status).toBe(400);
    },
  );
});

describe('task patching', () => {
  it('derives lifecycle timestamps from the new status', async () => {
    const task = await createTask();
    const patch = async (body: Json): Promise<Task> => {
      const current = (await call('GET', `${PROJECT}/tasks/${task.id}`)).body.task as Task;
      const result = await call('PATCH', `${PROJECT}/tasks/${task.id}`, {
        expectedVersion: current.version,
        ...body,
      });
      expect(result.status).toBe(200);
      return result.body.task as Task;
    };
    const claimed = await patch({ status: 'claimed', assignedNodeId: workerId, agent: 'claude' });
    expect(claimed.claimedAt).toEqual(expect.any(String));
    expect(claimed.leaseExpiresAt).toEqual(expect.any(String));
    expect(await patch({ status: 'deferred' })).toMatchObject({
      claimedAt: null,
      leaseMs: null,
      assignedNodeId: null,
      assignedAgent: null,
    });
    const done = await patch({ status: 'completed', resultSummary: 'done' });
    expect(done).toMatchObject({ completedAt: expect.any(String), resultSummary: 'done' });
    expect(await patch({ status: 'open', resultSummary: null })).toMatchObject({
      completedAt: null,
      resultSummary: null,
    });
    expect(
      await patch({ title: 'renamed', description: 'why', preferredAgent: 'codex', priority: 3 }),
    ).toMatchObject({ title: 'renamed', description: 'why', preferredAgent: 'codex', priority: 3 });
    expect((await patch({ preferredAgent: null })).preferredAgent).toBeNull();
    expect((await patch({ status: 'cancelled' })).completedAt).toEqual(expect.any(String));
  });

  it('rejects stale versions and unknown agents', async () => {
    const task = await createTask();
    const route = `${PROJECT}/tasks/${task.id}`;
    const stale = await call('PATCH', route, { expectedVersion: 99, title: 'x' });
    expect(stale.status).toBe(409);
    const agent = await call('PATCH', route, {
      expectedVersion: task.version,
      preferredAgent: 'hal',
    });
    expect(agent.status).toBe(400);
  });

  it('keeps workers off tasks they neither created nor hold', async () => {
    const foreign = await createTask();
    const own = await createTask({}, workerToken);
    const held = await claimedTask();
    const patch = (task: Task, body: Json, token = workerToken) =>
      call(
        'PATCH',
        `${PROJECT}/tasks/${task.id}`,
        { expectedVersion: task.version, ...body },
        token,
      ).then((result) => result.status);
    expect(await patch(foreign, { title: 'x' })).toBe(403);
    expect(await patch(held, { title: 'x' }, otherToken)).toBe(403);
    expect(await patch(own, { assignedNodeId: workerId })).toBe(403);
    expect(await patch(own, { assignedNodeId: null })).toBe(403);
    expect(await patch(own, { assignedNodeId: 5 })).toBe(400);
    expect(await patch(held, { priority: 5 })).toBe(403);
    expect(await patch(held, { intentId: 'intent:x' })).toBe(200);
    expect(await patch(own, { priority: 5 })).toBe(200);
  });
});

describe('task listing', () => {
  it('filters by status, intent, priority, and linkage', async () => {
    const linked = await createTask({ intentId: 'intent:filter', priority: 900 });
    const held = await createTask({ intentId: 'intent:filter', status: 'deferred' });
    const list = async (query: string): Promise<string[]> => {
      const result = await call('GET', `${PROJECT}/tasks?${query}`);
      expect(result.status).toBe(200);
      return (result.body.tasks as Task[]).map((task) => task.id);
    };
    expect(await list('intentId=intent:filter')).toEqual([linked.id, held.id]);
    expect(await list('intentId=intent:filter&status=deferred,%20x')).toEqual([held.id]);
    expect(await list('minPriority=900')).toEqual([linked.id]);
    const unlinked = await list('unlinked=1');
    expect(unlinked).not.toContain(linked.id);
    expect(await list('intentId=null')).toEqual(unlinked);
    expect((await list('ranked=1&status=open'))[0]).toBe(linked.id);
    expect(await list('stale=1')).toEqual([]);
  });

  it('matches suitable tasks against capabilities and agents', async () => {
    const task = await createTask({ requiredCapabilities: ['quantum'], requiredAgent: 'grok' });
    const suitable = async (query: string): Promise<boolean> => {
      const result = await call(
        'GET',
        `${PROJECT}/tasks?suitable=1&${query}`,
        undefined,
        workerToken,
      );
      return (result.body.tasks as Task[]).some((entry) => entry.id === task.id);
    };
    expect(await suitable('capabilities=quantum&agents=grok')).toBe(true);
    expect(await suitable('capability=quantum')).toBe(false);
    expect(await suitable('agent=grok')).toBe(false);
  });

  it('answers unchanged for a matching cache token', async () => {
    const first = await call('GET', `${PROJECT}/tasks?status=deferred`);
    const token = String(first.body.cacheToken);
    const again = await call('GET', `${PROJECT}/tasks?status=deferred&ifNoneMatch="${token}"`);
    expect(again.body).toMatchObject({ unchanged: true, tasks: [], cacheToken: token });
    expect(again.body.count).toBe((first.body.tasks as Task[]).length);
  });

  it.each([
    ['a word priority', 'minPriority=high'],
    ['a large priority', 'minPriority=1001'],
    ['conflicting intent filters', 'intentId=a&unlinked=1'],
    ['a long status', `status=${'x'.repeat(129)}`],
    ['long capabilities', `capabilities=${'x'.repeat(1025)}`],
    ['long agents', `agents=${'x'.repeat(1025)}`],
  ])('rejects a list query with %s', async (_label, query) => {
    expect((await call('GET', `${PROJECT}/tasks?${query}`)).status).toBe(400);
  });
});

describe('task coordination', () => {
  it('records progress with execution context and renews the lease', async () => {
    const task = await claimedTask();
    const route = `${PROJECT}/tasks/${task.id}/progress`;
    const first = await call(
      'POST',
      route,
      {
        message: ' halfway ',
        phase: 'tests',
        percent: '49.6',
        blockers: ['ci'],
        execution: { branch: 'b1', machine: 'm1' },
        commit: 'abc',
        renewLeaseMs: 600_000,
      },
      workerToken,
    );
    expect(first.status).toBe(200);
    expect(first.body.progress).toMatchObject({
      seq: 1,
      summary: 'halfway',
      stage: 'tests',
      percent: 50,
      blockers: ['ci'],
      agent: 'claude',
    });
    expect(first.body.execution).toMatchObject({ branch: 'b1', machine: 'm1', commitSha: 'abc' });
    expect((first.body.task as Task).leaseMs).toBe(600_000);
    const second = await call('POST', route, { summary: 'more', branch: null }, workerToken);
    expect(second.body.progress).toMatchObject({ seq: 2, percent: null });
    expect(second.body.execution).toMatchObject({ branch: null, machine: 'm1' });
  });

  it('rejects invalid progress', async () => {
    const task = await claimedTask();
    const route = `${PROJECT}/tasks/${task.id}/progress`;
    for (const body of [
      {},
      { summary: 'x', percent: 101 },
      { summary: 'x', percent: 'many' },
      { summary: 'x', branch: 5 },
      { summary: 'x', branch: 'x'.repeat(241) },
    ]) {
      expect((await call('POST', route, body, workerToken)).status).toBe(400);
    }
    expect((await call('POST', route, { summary: 'x' }, otherToken)).status).toBe(403);
    const open = await createTask();
    const unclaimed = await call('POST', `${PROJECT}/tasks/${open.id}/progress`, { summary: 'x' });
    expect(unclaimed).toMatchObject({ status: 409, body: { error: 'TASK_NOT_CLAIMED' } });
  });

  it('issues, lists, and acknowledges directives', async () => {
    const task = await claimedTask();
    const route = `${PROJECT}/tasks/${task.id}/directives`;
    expect((await call('POST', route, {})).status).toBe(400);
    expect((await call('POST', route, { summary: 'x', kind: 'nope' })).status).toBe(400);
    const issued = await call('POST', route, { summary: 'turn left', details: 'now' });
    expect(issued.status).toBe(201);
    const directive = issued.body.directive as Json;
    expect(directive).toMatchObject({ seq: 1, kind: 'direction_change', requiresAck: true });
    await call('POST', route, { summary: 'fyi', requiresAck: false });
    const pending = await call('GET', `${route}?unacked=true`);
    expect(pending.body).toMatchObject({ unackedCount: 1, totalCount: 2 });
    expect(pending.body.directives).toHaveLength(1);
    const unacked = await call('GET', `${PROJECT}/tasks?unacked=1`);
    expect((unacked.body.tasks as Task[]).map((entry) => entry.id)).toContain(task.id);

    const ack = `${route}/${String(directive.id)}/ack`;
    const acked = await call('POST', ack, { note: 'ok' }, workerToken);
    expect(acked.body.directive).toMatchObject({ acknowledgedBy: 'claude', ackNote: 'ok' });
    const amended = await call('POST', ack, { note: 'done', agent: 'codex' }, workerToken);
    expect(amended.body.directive).toMatchObject({ acknowledgedBy: 'claude', ackNote: 'done' });
    expect(amended.body.unackedDirectives).toEqual([]);
    expect((await call('POST', `${route}/nope/ack`, {})).body.error).toBe('DIRECTIVE_NOT_FOUND');
  });

  it('hands a claimed task to another agent, which accepts by claiming', async () => {
    const task = await claimedTask();
    const route = `${PROJECT}/tasks/${task.id}`;
    expect((await call('POST', `${route}/handoff`, { summary: 'x' }, otherToken)).status).toBe(403);
    expect((await call('POST', `${route}/handoff`, {}, workerToken)).status).toBe(400);
    const handed = await call(
      'POST',
      `${route}/handoff`,
      { summary: 'over to you', toAgent: 'codex', next_steps: ['ship'], worktree: '/wt' },
      workerToken,
    );
    expect(handed.body.task).toMatchObject({
      status: 'open',
      assignedNodeId: null,
      preferredAgent: 'codex',
      pendingHandoff: { fromAgent: 'claude', nextSteps: ['ship'] },
    });
    expect((await call('POST', `${route}/handoff`, { summary: 'again' })).status).toBe(409);
    const accepted = await call('POST', `${route}/claim`, { agent: 'codex' }, otherToken);
    expect(accepted.body.task).toMatchObject({
      pendingHandoff: null,
      handoffs: [{ acceptedBy: 'codex' }],
      execution: { worktree: '/wt' },
    });
  });

  it('appends failed approaches', async () => {
    const task = await createTask();
    const route = `${PROJECT}/tasks/${task.id}`;
    expect((await call('POST', `${route}/failed-approach`, { approach: 'a' })).status).toBe(400);
    for (const approach of ['first', 'second']) {
      const recorded = await call('POST', `${route}/failed-approach`, { approach, reason: 'no' });
      expect(recorded.status).toBe(201);
    }
    const listed = await call('GET', `${route}/failed-approaches`);
    expect(listed.body.failedApproaches).toMatchObject([
      { seq: 1, approach: 'first', result: 'no' },
      { seq: 2, approach: 'second', evidence: null },
    ]);
  });
});

describe('event polling', () => {
  it('pages by limit without skipping matching events', async () => {
    const start = Number((await events('limit=1&sinceSeq=0')).latestSeq);
    const task = await createTask();
    await createTask();
    await call('POST', `${PROJECT}/updates`, { summary: 'note' });
    const first = await events(`since=${start}&limit=2`);
    expect(first).toMatchObject({ hasMore: true, nextSince: start + 2, nextPollMs: 1000 });
    const rest = await events(`cursor=${String(first.nextSince)}&limit=2`);
    expect(rest).toMatchObject({ hasMore: false, nextSince: start + 3 });
    const one = await events(`sinceSeq=${start}&taskId=${task.id},%20`);
    expect(one.events).toMatchObject([{ type: 'task_created', payload: { taskId: task.id } }]);
  });

  it('filters by kind alias, node, and agent', async () => {
    const start = Number((await events('limit=1')).latestSeq);
    const task = await claimedTask();
    const route = `${PROJECT}/tasks/${task.id}`;
    await call('POST', `${route}/progress`, { summary: 'p' }, workerToken);
    await call('POST', `${route}/directives`, { summary: 'd', issuedBy: 'lead' });
    await call('POST', `${route}/handoff`, { summary: 'h' }, workerToken);
    await call('POST', `${PROJECT}/updates`, { summary: 'u' });
    const types = async (query: string, token?: string): Promise<unknown[]> =>
      ((await events(`sinceSeq=${start}&${query}`, token)).events as Json[]).map(
        (event) => event.type,
      );
    expect(await types('kind=progress')).toEqual(['task_progress']);
    expect(await types('type=DIRECTIVE')).toEqual(['task_directive']);
    expect(await types('kinds=handoff,claim')).toEqual(['task_claimed', 'task_handoff']);
    expect(await types('kind=task')).toHaveLength(5);
    expect(await types('kind=update')).toHaveLength(1);
    expect(await types('kind=nothing')).toEqual([]);
    expect(await types('excludeAgent=lead&kind=directive')).toEqual([]);
    expect(await types('excludeSelf=1&selfAgent=lead&kind=directive')).toEqual([]);
    const withoutWorker = await types('excludeNodeId=self,%20', workerToken);
    expect(withoutWorker).toContain('task_directive');
    expect(withoutWorker).not.toContain('task_progress');
  });

  it('long-polls until a matching event arrives or the wait expires', async () => {
    const start = Number((await events('limit=1')).latestSeq);
    const waiting = events(`sinceSeq=${start}&waitMs=10000&kind=directive`);
    const task = await createTask();
    await call('POST', `${PROJECT}/tasks/${task.id}/directives`, { summary: 'wake' });
    expect((await waiting).events).toMatchObject([{ type: 'task_directive' }]);
    const latest = Number((await events('limit=1')).latestSeq);
    expect(await events(`sinceSeq=${latest}&waitMs=20`)).toMatchObject({
      events: [],
      nextPollMs: 0,
      waitedMs: 20,
      nextSince: latest,
    });
  });

  it('rejects malformed cursors and oversized task filters', async () => {
    const tooManyTasks = Array.from({ length: 17 }, (_, index) => index).join();
    for (const query of ['sinceSeq=-1', 'sinceSeq=x', `taskId=${tooManyTasks}`]) {
      expect((await call('GET', `${PROJECT}/events?${query}`)).status).toBe(400);
    }
  });
});

describe('LanTeamClient task calls', () => {
  it('drives the task lifecycle with shorthand arguments', async () => {
    const client = new LanTeamClient({
      serverUrl: server.url,
      token: workerToken,
      nodeId: workerId,
    });
    const created = await client.createTask('intent-means', {
      title: 'client',
      intentId: 'intent:client',
      priority: 5,
    });
    const listed = await client.listRankedTasks('intent-means', {
      status: ['open'],
      intentId: 'intent:client',
      minPriority: 5,
      suitable: true,
      stale: false,
      capabilities: ['gpu'],
      agents: 'claude, codex',
    });
    expect(listed.map((task) => task.id)).toEqual([created.id]);
    expect(await client.listTasks('intent-means', { stale: true, agent: 'claude' })).toEqual([]);
    const claimed = await client.claimTask('intent-means', created.id, 'claude');
    expect(claimed).toMatchObject({ status: 'claimed', assignedAgent: 'claude' });
    const renewed = await client.renewTask('intent-means', created.id, 120_000);
    expect(renewed.leaseMs).toBe(120_000);
    const released = await client.releaseTask('intent-means', created.id, {
      reason: 'handing back',
      expectedVersion: renewed.version,
    });
    expect(released.status).toBe('open');
    const next = await client.claimNextTask('intent-means', {
      intentId: 'intent:client',
      minPriority: 5,
      capabilities: ['GPU'],
    });
    expect(next.task?.id).toBe(created.id);
    const done = await client.completeTask('intent-means', created.id, 'shipped');
    expect(done).toMatchObject({ status: 'completed', resultSummary: 'shipped' });
  });

  it('tracks an independent, monotonic event cursor', async () => {
    const client = new LanTeamClient({
      serverUrl: server.url,
      token: workerToken,
      nodeId: workerId,
    });
    client.setCursor('intent-means', 3);
    client.setCursor('intent-means', -1);
    client.setCursor('intent-means', 1.5);
    expect(client.getCursor('intent-means')).toBe(3);
    const event = await client.publishUpdate('intent-means', 'hello');
    expect(client.getCursor('intent-means')).toBe(3);
    const polled = await client.pollEvents('intent-means', {
      since: event.seq - 1,
      limit: 5,
      waitMs: 0,
      kinds: ['update', ' '],
      excludeSelf: true,
      agent: 'someone',
    });
    expect(polled.events.map((entry) => entry.seq)).toEqual([event.seq]);
    expect(client.getCursor('intent-means')).toBe(event.seq);
    expect((await client.pollEvents('intent-means', event.seq)).events).toEqual([]);
  });

  it('accepts every heartbeat argument shape', async () => {
    const client = new LanTeamClient({
      serverUrl: server.url,
      token: workerToken,
      nodeId: workerId,
    });
    const capabilitiesAfter = async (...args: Parameters<LanTeamClient['heartbeat']>) => {
      await client.heartbeat(...args);
      const node = (await call('GET', `/api/lan/nodes/${workerId}`)).body.node as Json;
      return node.capabilities as string[];
    };
    expect(await capabilitiesAfter([], ['One'])).toContain('one');
    expect(await capabilitiesAfter([], 'two')).toContain('two');
    expect(await capabilitiesAfter([], { capabilities: ['three'] })).toContain('three');
    expect(await capabilitiesAfter({ agents: [], cap: 'four' })).toContain('four');
    expect(
      await capabilitiesAfter({ hostname: 'h', agents: [], capabilities: ['five'] }),
    ).toContain('five');
  });

  it('requires a server and a code to join', async () => {
    await expect(LanTeamClient.join({ code: 'x' } as never)).rejects.toThrow('serverUrl');
    await expect(LanTeamClient.join({ serverUrl: server.url } as never)).rejects.toThrow('code');
  });
});

describe('team overview', () => {
  it('counts tasks by effective state at the requested time', async () => {
    const id = 'overview-counts';
    expect((await call('POST', '/api/lan/projects', { id, name: 'Counts' })).status).toBe(201);
    const statuses = ['open', 'pending', 'deferred', 'claimed', 'in_progress', 'completed'];
    for (const status of [...statuses, 'failed', 'cancelled']) {
      await call('POST', `/api/lan/projects/${id}/tasks`, { title: status, status });
    }
    const now = server.getTeamOverview().projectsById?.[id];
    expect(now).toMatchObject({ open: 2, pending: 1, deferred: 1, claimed: 2, expiredLeases: 0 });
    expect(now).toMatchObject({ completed: 1, failed: 1, cancelled: 1, tasks: { total: 8 } });
    const later = new Date(Date.now() + 86_400_000);
    for (const at of [later, later.toISOString(), later.getTime(), { now: later }]) {
      const overview = server.getTeamOverview(at);
      expect(overview.projectsById?.[id]).toMatchObject({ claimed: 0, expiredLeases: 2 });
      expect(overview.nodes).toMatchObject({ online: 0, stale: 2 });
    }
  });
});
