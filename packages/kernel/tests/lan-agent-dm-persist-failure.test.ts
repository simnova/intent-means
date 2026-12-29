import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LanTeamClient } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { startLanTeamServer } from './helpers/lan-server.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// biome-ignore lint/suspicious/noExplicitAny: test helper parses dynamic JSON fixtures
type Json = any;

async function postJson(
  url: string,
  token: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: Json; headers: Headers }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data: (data ?? {}) as Json, headers: res.headers };
}

async function getJson(
  url: string,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; data: Json; headers: Headers }> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, ...extraHeaders },
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data: (data ?? {}) as Json, headers: res.headers };
}

/**
 * Inject a persist failure that also works when run as root: replace the
 * target file with a directory so the atomic rename fails with EISDIR.
 */
function breakPersist(dataDir: string): void {
  const filePath = path.join(dataDir, 'agent-dm.json');
  rmSync(filePath, { recursive: true, force: true });
  mkdirSync(filePath);
}

function fixPersist(dataDir: string): void {
  rmSync(path.join(dataDir, 'agent-dm.json'), { recursive: true, force: true });
}

function expectNoTempFiles(dataDir: string): void {
  const temps = readdirSync(dataDir).filter((name) => name.startsWith('.agent-dm.json.tmp-'));
  expect(temps).toEqual([]);
}

describe('agent DM persist failure rollback', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startTestServer(): Promise<{
    server: Awaited<ReturnType<typeof startLanTeamServer>>;
    dataDir: string;
    workerToken: string;
  }> {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'im-dm-persist-fail-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dataDir = path.join(tmpDir, 'server');
    mkdirSync(dataDir, { recursive: true });

    const server = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    const closed = false;
    cleanups.push(async () => {
      if (!closed) await server.close().catch(() => undefined);
    });

    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });
    const pair = await owner.request<{ code: string }>('/api/lan/pair', {
      method: 'POST',
      body: {},
    });
    const joined = await owner.request<{ token: string }>('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pair.code,
        nodeName: 'dm-node',
        hostname: 'test-host',
        agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
      },
    });
    return { server, dataDir, workerToken: joined.token };
  }

  function registerUrl(serverUrl: string): string {
    return `${serverUrl}/api/lan/projects/intent-means/agents/register`;
  }

  async function registerAgent(
    serverUrl: string,
    workerToken: string,
    body: Record<string, unknown>,
  ): Promise<string> {
    const res = await postJson(registerUrl(serverUrl), workerToken, body);
    expect(res.status).toBe(201);
    expect(res.data.created).toBe(true);
    expect(typeof res.data.agentSecret).toBe('string');
    return res.data.agentSecret as string;
  }

  async function getAgent(serverUrl: string, workerToken: string, agentId: string): Promise<Json> {
    const res = await getJson(
      `${serverUrl}/api/lan/projects/intent-means/agents/${agentId}`,
      workerToken,
    );
    expect(res.status).toBe(200);
    return res.data.agent as Json;
  }

  it('rolls back a failed first registration so a retry returns 201 with a secret', async () => {
    const { server, dataDir, workerToken } = await startTestServer();

    breakPersist(dataDir);
    const failed = await postJson(registerUrl(server.url), workerToken, {
      agentId: 'agent-alice',
      displayName: 'Alice',
    });
    expect(failed.status).toBe(500);
    expectNoTempFiles(dataDir);

    // The half-registered agent must not linger in memory.
    const list = await getJson(`${server.url}/api/lan/projects/intent-means/agents`, workerToken);
    expect(list.status).toBe(200);
    expect(list.data.agents).toEqual([]);

    fixPersist(dataDir);
    const retry = await postJson(registerUrl(server.url), workerToken, {
      agentId: 'agent-alice',
      displayName: 'Alice',
    });
    expect(retry.status).toBe(201);
    expect(retry.data.created).toBe(true);
    expect(typeof retry.data.agentSecret).toBe('string');

    // The retried secret is the live one.
    const resume = await postJson(registerUrl(server.url), workerToken, {
      agentId: 'agent-alice',
      agentSecret: retry.data.agentSecret,
    });
    expect(resume.status).toBe(200);
  });

  it('rolls back a failed resume registration', async () => {
    const { server, dataDir, workerToken } = await startTestServer();
    const secret = await registerAgent(server.url, workerToken, {
      agentId: 'agent-alice',
      displayName: 'Alice',
      sessionId: 'sess-1',
      machine: 'm1',
    });
    const before = await getAgent(server.url, workerToken, 'agent-alice');

    breakPersist(dataDir);
    const failed = await postJson(registerUrl(server.url), workerToken, {
      agentId: 'agent-alice',
      agentSecret: secret,
      displayName: 'Alice Two',
      sessionId: 'sess-2',
      machine: 'm2',
      taskIds: ['task-9'],
    });
    expect(failed.status).toBe(500);
    expectNoTempFiles(dataDir);

    const after = await getAgent(server.url, workerToken, 'agent-alice');
    expect(after.displayName).toBe(before.displayName);
    expect(after.sessionId).toBe(before.sessionId);
    expect(after.machine).toBe(before.machine);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.lastSeenAt).toBe(before.lastSeenAt);
    expect(after.links).toEqual(before.links);

    const filtered = await getJson(
      `${server.url}/api/lan/projects/intent-means/agents?taskId=task-9`,
      workerToken,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.data.agents).toEqual([]);

    fixPersist(dataDir);
    const retry = await postJson(registerUrl(server.url), workerToken, {
      agentId: 'agent-alice',
      agentSecret: secret,
      displayName: 'Alice Two',
      sessionId: 'sess-2',
      machine: 'm2',
      taskIds: ['task-9'],
    });
    expect(retry.status).toBe(200);
    expect(retry.data.created).toBe(false);
    const retried = await getAgent(server.url, workerToken, 'agent-alice');
    expect(retried.sessionId).toBe('sess-2');
    expect(retried.machine).toBe('m2');
    expect(retried.links.map((l: Json) => l.taskId)).toEqual(['task-9']);
  });

  it('rolls back a failed linkTask', async () => {
    const { server, dataDir, workerToken } = await startTestServer();
    const secret = await registerAgent(server.url, workerToken, {
      agentId: 'agent-alice',
      sessionId: 'sess-1',
    });
    const before = await getAgent(server.url, workerToken, 'agent-alice');
    const linkUrl = `${server.url}/api/lan/projects/intent-means/agents/agent-alice/links`;

    breakPersist(dataDir);
    const failed = await postJson(linkUrl, workerToken, {
      agentSecret: secret,
      taskId: 'task-1',
      sessionId: 'sess-linked',
      note: 'private note',
    });
    expect(failed.status).toBe(500);
    expectNoTempFiles(dataDir);

    const after = await getAgent(server.url, workerToken, 'agent-alice');
    expect(after.links).toEqual(before.links);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.lastSeenAt).toBe(before.lastSeenAt);

    fixPersist(dataDir);
    const retry = await postJson(linkUrl, workerToken, {
      agentSecret: secret,
      taskId: 'task-1',
      sessionId: 'sess-linked',
      note: 'private note',
    });
    expect(retry.status).toBe(200);
    expect(retry.data.link).toMatchObject({
      taskId: 'task-1',
      sessionId: 'sess-linked',
      note: 'private note',
    });
    const retried = await getAgent(server.url, workerToken, 'agent-alice');
    expect(retried.links.map((l: Json) => l.taskId)).toEqual(['task-1']);
  });

  it('rolls back a failed sendDm: no duplicate, seqs restored, waiters not notified', async () => {
    const { server, dataDir, workerToken } = await startTestServer();
    const aliceSecret = await registerAgent(server.url, workerToken, { agentId: 'agent-alice' });
    const bobSecret = await registerAgent(server.url, workerToken, { agentId: 'agent-bob' });
    const dmUrl = `${server.url}/api/lan/projects/intent-means/dm`;
    const bobHeaders = {
      'x-intentmeans-agent': 'agent-bob',
      'x-intentmeans-agent-secret': bobSecret,
    };

    const first = await postJson(dmUrl, workerToken, {
      fromAgentId: 'agent-alice',
      agentSecret: aliceSecret,
      toAgentIds: ['agent-bob'],
      body: 'first',
    });
    expect(first.status).toBe(201);
    expect(first.data.message.seq).toBe(1);
    expect(first.data.message.body).toBe('first');
    expect(first.data.message.threadId).toMatch(/^thr_1_/);

    // Bob long-polls for the next message.
    const wakePromise = getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=1&waitMs=15000`,
      workerToken,
      bobHeaders,
    );
    await sleep(250);

    breakPersist(dataDir);
    const failed = await postJson(dmUrl, workerToken, {
      fromAgentId: 'agent-alice',
      agentSecret: aliceSecret,
      toAgentIds: ['agent-bob'],
      body: 'second',
    });
    expect(failed.status).toBe(500);
    expectNoTempFiles(dataDir);

    // The failed attempt must not wake the waiter...
    const raced = await Promise.race([
      wakePromise.then(() => 'woken' as const),
      sleep(300).then(() => 'timeout' as const),
    ]);
    expect(raced).toBe('timeout');

    // ...and must be invisible in the recipient inbox.
    const emptyInbox = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=1&limit=10`,
      workerToken,
      bobHeaders,
    );
    expect(emptyInbox.status).toBe(200);
    expect(emptyInbox.data.messages).toEqual([]);

    fixPersist(dataDir);
    const retry = await postJson(dmUrl, workerToken, {
      fromAgentId: 'agent-alice',
      agentSecret: aliceSecret,
      toAgentIds: ['agent-bob'],
      body: 'second',
    });
    expect(retry.status).toBe(201);
    // nextDmSeq and nextThreadSeq were restored, so the retry reuses them.
    expect(retry.data.message.seq).toBe(2);
    expect(retry.data.message.body).toBe('second');
    expect(retry.data.message.threadId).toMatch(/^thr_2_/);

    // The successful retry wakes the waiter with exactly one copy.
    const woke = await wakePromise;
    expect(woke.status).toBe(200);
    expect((woke.data.messages as Array<{ body: string }>).map((m) => m.body)).toEqual(['second']);

    const inbox = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0&limit=10`,
      workerToken,
      bobHeaders,
    );
    expect(inbox.status).toBe(200);
    expect((inbox.data.messages as Array<{ body: string }>).map((m) => m.body)).toEqual([
      'first',
      'second',
    ]);
  });
});
