import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

describe('LanTeamServer agent DM (kernel-native)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('serves DM routes, enrichment, privacy, and persistence without attachAgentDm', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'im-kernel-dm-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dataDir = path.join(tmpDir, 'server');
    mkdirSync(dataDir, { recursive: true });

    let server: Awaited<ReturnType<typeof startLanTeamServer>> = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    let closed = false;
    cleanups.push(async () => {
      if (!closed && server) await server.close().catch(() => undefined);
    });

    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });

    // Join a worker node for node-token auth.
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
    const workerToken = joined.token;

    // missing bearer -> 401
    const noAuth = await getJson(`${server.url}/api/lan/projects/intent-means/agents`, 'bad-token');
    expect(noAuth.status).toBe(401);

    // unknown project -> 404
    const badProject = await getJson(`${server.url}/api/lan/projects/nope/agents`, ownerToken);
    expect(badProject.status).toBe(404);

    // register (201 + secret) and resume
    const reg = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-alice',
        displayName: 'Alice',
        sessionId: 'sess-1',
        harness: 'opencode',
        machine: 'm1',
        resumeHint: 'resume-hint-1',
      },
    );
    expect(reg.status).toBe(201);
    expect(reg.data.created).toBe(true);
    expect(reg.data.agent.agentId).toBe('agent-alice');
    expect(typeof reg.data.agentSecret).toBe('string');
    expect(reg.data.agent.secretHash).toBeUndefined();
    expect(reg.data.agent.resumeHint).toBe('resume-hint-1');
    const aliceSecret = reg.data.agentSecret as string;

    const resume = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-alice',
        agentSecret: aliceSecret,
        sessionId: 'sess-2',
        machine: 'm2',
      },
    );
    expect(resume.status).toBe(200);
    expect(resume.data.created).toBe(false);
    expect(resume.data.agent.sessionId).toBe('sess-2');
    expect(resume.data.agent.machine).toBe('m2');

    // wrong/missing secret -> 403
    const wrong = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-alice',
        agentSecret: 'wrong',
      },
    );
    expect(wrong.status).toBe(403);
    const missing = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-alice',
      },
    );
    expect(missing.status).toBe(403);

    // list/get agents and ?taskId filter
    const bob = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-bob',
        sessionId: 'sess-bob',
        harness: 'codex',
      },
    );
    expect(bob.status).toBe(201);
    const bobSecret = bob.data.agentSecret as string;

    const list = await getJson(`${server.url}/api/lan/projects/intent-means/agents`, workerToken);
    expect(list.status).toBe(200);
    expect((list.data.agents as Array<{ agentId: string }>).map((a) => a.agentId).sort()).toEqual([
      'agent-alice',
      'agent-bob',
    ]);

    const getAlice = await getJson(
      `${server.url}/api/lan/projects/intent-means/agents/agent-alice`,
      workerToken,
    );
    expect(getAlice.status).toBe(200);
    expect(getAlice.data.agent.agentId).toBe('agent-alice');

    // link task
    const task = await owner.createTask('intent-means', {
      title: 'DM task',
      description: 'hello',
      priority: 1,
    });
    const link = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/agent-alice/links`,
      workerToken,
      {
        agentSecret: aliceSecret,
        taskId: task.id,
        sessionId: 'sess-alice-linked',
        note: 'private note',
      },
    );
    expect(link.status).toBe(200);
    expect(link.data.link.taskId).toBe(task.id);
    expect(link.data.link.sessionId).toBe('sess-alice-linked');

    const filtered = await getJson(
      `${server.url}/api/lan/projects/intent-means/agents?taskId=${encodeURIComponent(task.id)}`,
      workerToken,
    );
    expect(filtered.status).toBe(200);
    expect((filtered.data.agents as Array<{ agentId: string }>).map((a) => a.agentId)).toEqual([
      'agent-alice',
    ]);

    // DM send
    const dm = await postJson(`${server.url}/api/lan/projects/intent-means/dm`, workerToken, {
      fromAgentId: 'agent-alice',
      agentSecret: aliceSecret,
      toAgentIds: ['agent-bob'],
      body: 'hello bob PRIVATE',
    });
    expect(dm.status).toBe(201);
    expect(dm.data.message.seq).toBe(1);
    expect(dm.data.message.body).toBe('hello bob PRIVATE');

    // inbox reads with since/limit cursors and nextSince/hasMore
    const inbox1 = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0&limit=1`,
      workerToken,
      {
        'x-intentmeans-agent': 'agent-bob',
        'x-intentmeans-agent-secret': bobSecret,
      },
    );
    expect(inbox1.status).toBe(200);
    expect(inbox1.data.messages.length).toBe(1);
    expect(inbox1.data.nextSince).toBe(1);
    expect(inbox1.data.hasMore).toBe(false);

    // boundary not returned
    const inboxAgain = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=1&limit=10`,
      workerToken,
      {
        'x-intentmeans-agent': 'agent-bob',
        'x-intentmeans-agent-secret': bobSecret,
      },
    );
    expect(inboxAgain.status).toBe(200);
    expect(inboxAgain.data.messages.length).toBe(0);

    // long-poll wakes when a DM arrives
    const wakePromise = getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=1&waitMs=5000`,
      workerToken,
      {
        'x-intentmeans-agent': 'agent-bob',
        'x-intentmeans-agent-secret': bobSecret,
      },
    );
    await sleep(100);
    const dm2 = await postJson(`${server.url}/api/lan/projects/intent-means/dm`, workerToken, {
      fromAgentId: 'agent-alice',
      agentSecret: aliceSecret,
      toAgentIds: ['agent-bob'],
      body: 'wake up',
    });
    expect(dm2.status).toBe(201);
    const woke = await wakePromise;
    expect(woke.status).toBe(200);
    expect((woke.data.messages as Array<{ body: string }>).some((m) => m.body === 'wake up')).toBe(
      true,
    );

    // long-poll times out otherwise
    const timeout = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=999&waitMs=50`,
      workerToken,
      {
        'x-intentmeans-agent': 'agent-bob',
        'x-intentmeans-agent-secret': bobSecret,
      },
    );
    expect(timeout.status).toBe(200);
    expect(timeout.data.messages).toEqual([]);

    // excludeSelf leaves out what the agent sent, moves the cursor past it, and
    // does not end the agent's own wait when it sends another message
    const aliceInbox = (query: string) =>
      getJson(`${server.url}/api/lan/projects/intent-means/dm/inbox?${query}`, workerToken, {
        'x-intentmeans-agent': 'agent-alice',
        'x-intentmeans-agent-secret': aliceSecret,
      });
    expect((await aliceInbox('since=0')).data.messages).toHaveLength(2);
    expect((await aliceInbox('since=0&limit=1')).data).toMatchObject({
      nextSince: 1,
      hasMore: true,
    });
    const withoutOwn = await aliceInbox('since=0&excludeSelf=1');
    expect(withoutOwn.data).toMatchObject({ messages: [], nextSince: 2, hasMore: false });
    const answerWait = aliceInbox('since=2&waitMs=5000&excludeSelf=1');
    await sleep(100);
    for (const [fromAgentId, agentSecret, to] of [
      ['agent-alice', aliceSecret, 'agent-bob'],
      ['agent-bob', bobSecret, 'agent-alice'],
    ]) {
      await postJson(`${server.url}/api/lan/projects/intent-means/dm`, workerToken, {
        fromAgentId,
        agentSecret,
        toAgentIds: [to],
        body: `from ${fromAgentId}`,
      });
    }
    const answer = await answerWait;
    expect((answer.data.messages as Array<{ body: string }>).map((m) => m.body)).toEqual([
      'from agent-bob',
    ]);

    // thread reads restricted to participants
    const threadId = dm.data.message.threadId;
    const thread = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/threads/${encodeURIComponent(threadId)}`,
      workerToken,
      {
        'x-intentmeans-agent': 'agent-bob',
        'x-intentmeans-agent-secret': bobSecret,
      },
    );
    expect(thread.status).toBe(200);
    expect(thread.data.messages.length).toBeGreaterThan(0);

    // third agent cannot read
    const eve = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-eve',
      },
    );
    const eveSecret = eve.data.agentSecret as string;
    const denied = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/threads/${encodeURIComponent(threadId)}`,
      workerToken,
      {
        'x-intentmeans-agent': 'agent-eve',
        'x-intentmeans-agent-secret': eveSecret,
      },
    );
    expect(denied.status).toBe(404);

    // linkedAgents present in GET task context (lan and v1) and POST handoff (including handoff.linkedAgents)
    // claim the task first so handoff is allowed
    const claimed = await owner.claimTask('intent-means', task.id, { agent: 'agent-alice' });
    expect(claimed.status).toBe('claimed');

    const ctxLan = await getJson(
      `${server.url}/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/context`,
      ownerToken,
    );
    expect(ctxLan.status).toBe(200);
    expect(Array.isArray(ctxLan.data.linkedAgents)).toBe(true);
    const aliceLan = (ctxLan.data.linkedAgents as Array<Record<string, unknown>>).find(
      (a) => a.agentId === 'agent-alice',
    ) as Record<string, unknown>;
    expect(aliceLan).toBeTruthy();
    expect(aliceLan.reasons).toContain('linked');
    expect(aliceLan.dmHandle).toBe('agent-alice');
    // no secrets/resumeHint/note
    expect(aliceLan.secretHash).toBeUndefined();
    expect(aliceLan.resumeHint).toBeUndefined();
    expect(aliceLan.note).toBeUndefined();

    const ctxV1 = await getJson(
      `${server.url}/api/v1/projects/intent-means/tasks/${encodeURIComponent(task.id)}/context`,
      ownerToken,
    );
    expect(ctxV1.status).toBe(200);
    expect(
      (ctxV1.data.linkedAgents as Array<Record<string, unknown>>).find(
        (a) => a.agentId === 'agent-alice',
      ),
    ).toBeTruthy();

    // combined cache token unchanged behavior
    const token = ctxLan.data.cacheToken;
    expect(typeof token).toBe('string');
    const unchanged = await getJson(
      `${server.url}/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/context?cacheToken=${encodeURIComponent(token)}`,
      ownerToken,
    );
    expect(unchanged.status).toBe(200);
    expect(unchanged.data.unchanged).toBe(true);
    expect(unchanged.data.cacheToken).toBe(token);
    expect(Array.isArray(unchanged.data.linkedAgents)).toBe(true);

    const handoff = await postJson(
      `${server.url}/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/handoff`,
      ownerToken,
      {
        summary: 'handoff summary',
        fromAgent: 'agent-alice',
        toAgent: 'agent-bob',
      },
    );
    expect(handoff.status).toBe(200);
    expect(Array.isArray(handoff.data.linkedAgents)).toBe(true);
    expect(Array.isArray(handoff.data.handoff.linkedAgents)).toBe(true);
    expect(
      (
        (handoff.data.handoff as Record<string, unknown>).linkedAgents as Array<
          Record<string, unknown>
        >
      ).find((a) => a.agentId === 'agent-alice'),
    ).toBeTruthy();

    // DM bodies never appear in project poll events, task context, or handoff responses
    const poll = await getJson(
      `${server.url}/api/lan/projects/intent-means/events?sinceSeq=0`,
      ownerToken,
    );
    expect(poll.status).toBe(200);
    const pollText = JSON.stringify(poll.data);
    expect(pollText).not.toContain('hello bob PRIVATE');
    expect(pollText).not.toContain('wake up');

    const ctxText = JSON.stringify(ctxLan.data);
    expect(ctxText).not.toContain('hello bob PRIVATE');
    const handoffText = JSON.stringify(handoff.data);
    expect(handoffText).not.toContain('hello bob PRIVATE');

    // persistence across restart
    await server.close();
    closed = true;
    server = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    closed = false;
    const listAfter = await getJson(
      `${server.url}/api/lan/projects/intent-means/agents`,
      ownerToken,
    );
    expect(listAfter.status).toBe(200);
    expect(
      (listAfter.data.agents as Array<{ agentId: string }>).map((a) => a.agentId).sort(),
    ).toEqual(['agent-alice', 'agent-bob', 'agent-eve']);

    const inboxAfter = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0&limit=10`,
      workerToken,
      {
        'x-intentmeans-agent': 'agent-bob',
        'x-intentmeans-agent-secret': bobSecret,
      },
    );
    expect(inboxAfter.status).toBe(200);
    expect(
      (inboxAfter.data.messages as Array<{ body: string }>).some(
        (m) => m.body === 'hello bob PRIVATE',
      ),
    ).toBe(true);
  });
});
