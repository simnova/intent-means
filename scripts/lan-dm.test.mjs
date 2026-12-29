import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after as afterAll, before as beforeAll, describe, it } from 'node:test';
import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { attachAgentDm } from './lan-agent-dm.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJson(url, token, body, extraHeaders = {}) {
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
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function getJson(url, token, extraHeaders = {}) {
  const res = await fetch(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, ...extraHeaders },
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

describe('lan agent DM (scripts/lan-agent-dm.mjs)', () => {
  let tmpDir;
  let server;
  let ownerToken;
  let owner;
  let workerToken;
  let _worker;

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'lan-dm-test-'));
    const dataDir = path.join(tmpDir, 'server');
    server = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    // Attach DM module the same way lan-server does.
    attachAgentDm(server, { dataDir });

    ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });

    // Join a worker node to get a non-owner token.
    const pair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pair.code,
        nodeName: 'dm-worker',
        hostname: 'test-host',
        agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
      },
    });
    workerToken = joined.token;
    _worker = new LanTeamClient({ baseUrl: server.url, token: workerToken });
  });

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects unauthenticated and unknown project', async () => {
    const noAuth = await getJson(`${server.url}/api/lan/projects/intent-means/agents`, 'bad-token');
    assert.equal(noAuth.status, 401);

    const badProject = await getJson(`${server.url}/api/lan/projects/nope/agents`, ownerToken);
    assert.equal(badProject.status, 404);
  });

  it('registers new agent, resumes same identity with secret, and rejects wrong/missing secret', async () => {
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
    assert.equal(reg.status, 201);
    assert.equal(reg.data.created, true);
    assert.equal(reg.data.agent.agentId, 'agent-alice');
    assert.equal(reg.data.agent.sessionId, 'sess-1');
    assert.equal(reg.data.agent.machine, 'm1');
    assert.equal(typeof reg.data.agentSecret, 'string');
    assert.ok(reg.data.agentSecret.length > 10);
    // Secret must not be echoed in agent object.
    assert.equal(reg.data.agent.secretHash, undefined);
    assert.equal(reg.data.agent.agentSecret, undefined);

    const secret = reg.data.agentSecret;

    // Resume/update same identity with correct secret.
    const resume = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-alice',
        agentSecret: secret,
        sessionId: 'sess-2',
        resumeHint: 'resume-hint-2',
        harness: 'claude',
      },
    );
    assert.equal(resume.status, 200);
    assert.equal(resume.data.created, false);
    assert.equal(resume.data.agent.sessionId, 'sess-2');
    assert.equal(resume.data.agent.resumeHint, 'resume-hint-2');
    assert.equal(resume.data.agent.harness, 'claude');
    assert.equal(resume.data.agentSecret, undefined);

    // Resume without secret -> 403.
    const noSecret = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-alice',
        sessionId: 'sess-3',
      },
    );
    assert.equal(noSecret.status, 403);

    // Resume with wrong secret -> 403.
    const wrong = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-alice',
        agentSecret: 'wrong-secret',
        sessionId: 'sess-3',
      },
    );
    assert.equal(wrong.status, 403);

    // Identity is listed (no secrets).
    const list = await getJson(`${server.url}/api/lan/projects/intent-means/agents`, workerToken);
    assert.equal(list.status, 200);
    const alice = list.data.agents.find((a) => a.agentId === 'agent-alice');
    assert.ok(alice);
    assert.equal(alice.sessionId, 'sess-2');
    assert.equal(alice.secretHash, undefined);
    assert.equal(alice.agentSecret, undefined);

    // Get by id.
    const got = await getJson(
      `${server.url}/api/lan/projects/intent-means/agents/agent-alice`,
      ownerToken,
    );
    assert.equal(got.status, 200);
    assert.equal(got.data.agent.agentId, 'agent-alice');
    assert.equal(got.data.agent.secretHash, undefined);
  });

  it('links task to exact agent session and finds by ?taskId=', async () => {
    // Register bob
    const regBob = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'agent-bob',
        sessionId: 'sess-bob-1',
        harness: 'codex',
        machine: 'm2',
      },
    );
    assert.equal(regBob.status, 201);
    const bobSecret = regBob.data.agentSecret;

    // Link task
    const link = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/agent-bob/links`,
      workerToken,
      {
        taskId: 'task_123',
        sessionId: 'sess-bob-1',
        note: 'implemented the thing',
      },
      { 'X-IntentMeans-Agent-Secret': bobSecret },
    );
    assert.equal(link.status, 200);
    assert.equal(link.data.link.taskId, 'task_123');
    assert.equal(link.data.link.sessionId, 'sess-bob-1');
    assert.equal(link.data.link.note, 'implemented the thing');

    // Wrong secret cannot link
    const badLink = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/agent-bob/links`,
      workerToken,
      {
        taskId: 'task_999',
      },
      { 'X-IntentMeans-Agent-Secret': 'nope' },
    );
    assert.equal(badLink.status, 403);

    // Filter by taskId
    const byTask = await getJson(
      `${server.url}/api/lan/projects/intent-means/agents?taskId=task_123`,
      ownerToken,
    );
    assert.equal(byTask.status, 200);
    const ids = byTask.data.agents.map((a) => a.agentId);
    assert.ok(ids.includes('agent-bob'));
    assert.ok(!ids.includes('agent-alice')); // alice not linked to task_123

    // Unknown task filter returns empty
    const none = await getJson(
      `${server.url}/api/lan/projects/intent-means/agents?taskId=task_nope`,
      ownerToken,
    );
    assert.equal(none.status, 200);
    assert.equal(none.data.agents.length, 0);
  });

  it('delivers DM to recipients and sender; third agent cannot read it', async () => {
    // Register carol (third agent)
    const regCarol = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      ownerToken,
      {
        agentId: 'agent-carol',
        sessionId: 'sess-carol-1',
        harness: 'grok',
      },
    );
    assert.equal(regCarol.status, 201);
    const _carolSecret = regCarol.data.agentSecret;

    // Get alice/bob secrets by re-registering? No - we don't have them stored in test except alice's.
    // We need alice secret. Let's register a fresh pair for this test.
    const regA = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'dm-a',
        sessionId: 'sess-a',
      },
    );
    const regB = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'dm-b',
        sessionId: 'sess-b',
      },
    );
    const regC = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'dm-c',
        sessionId: 'sess-c',
      },
    );
    assert.equal(regA.status, 201);
    assert.equal(regB.status, 201);
    assert.equal(regC.status, 201);
    const aSec = regA.data.agentSecret;
    const bSec = regB.data.agentSecret;
    const cSec = regC.data.agentSecret;

    // Send DM from A to B
    const send = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      {
        fromAgentId: 'dm-a',
        toAgentIds: ['dm-b'],
        body: 'hello bob-private',
      },
      { 'X-IntentMeans-Agent-Secret': aSec },
    );
    assert.equal(send.status, 201);
    assert.equal(send.data.message.fromAgentId, 'dm-a');
    assert.deepEqual(send.data.message.toAgentIds, ['dm-b']);
    assert.equal(send.data.message.body, 'hello bob-private');
    assert.equal(typeof send.data.message.seq, 'number');
    assert.ok(send.data.message.seq > 0);
    assert.equal(typeof send.data.message.threadId, 'string');
    const msgSeq = send.data.message.seq;
    const threadId = send.data.message.threadId;

    // Recipient B can read via inbox
    const bInbox = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-b',
        'X-IntentMeans-Agent-Secret': bSec,
      },
    );
    assert.equal(bInbox.status, 200);
    assert.ok(bInbox.data.messages.some((m) => m.seq === msgSeq && m.body === 'hello bob-private'));
    assert.equal(bInbox.data.nextSince >= msgSeq, true);

    // Sender A can read via inbox
    const aInbox = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-a',
        'X-IntentMeans-Agent-Secret': aSec,
      },
    );
    assert.equal(aInbox.status, 200);
    assert.ok(aInbox.data.messages.some((m) => m.seq === msgSeq));

    // Third agent C cannot read it (inbox excludes it)
    const cInbox = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-c',
        'X-IntentMeans-Agent-Secret': cSec,
      },
    );
    assert.equal(cInbox.status, 200);
    assert.ok(!cInbox.data.messages.some((m) => m.seq === msgSeq));
    assert.ok(!cInbox.data.messages.some((m) => m.body === 'hello bob-private'));

    // Third agent cannot read thread (404 - not a participant)
    const cThread = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/threads/${encodeURIComponent(threadId)}`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-c',
        'X-IntentMeans-Agent-Secret': cSec,
      },
    );
    assert.equal(cThread.status, 404);

    // Wrong secret on inbox -> 403
    const badSecretInbox = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-b',
        'X-IntentMeans-Agent-Secret': 'wrong',
      },
    );
    assert.equal(badSecretInbox.status, 403);

    // Missing secret on inbox -> 403
    const missingSecretInbox = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-b',
      },
    );
    assert.equal(missingSecretInbox.status, 403);

    // Wrong secret on thread -> 403
    const badThread = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/threads/${encodeURIComponent(threadId)}`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-b',
        'X-IntentMeans-Agent-Secret': 'wrong',
      },
    );
    assert.equal(badThread.status, 403);

    // Participant can read thread
    const bThread = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/threads/${encodeURIComponent(threadId)}`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'dm-b',
        'X-IntentMeans-Agent-Secret': bSec,
      },
    );
    assert.equal(bThread.status, 200);
    assert.equal(bThread.data.threadId, threadId);
    assert.ok(bThread.data.messages.some((m) => m.seq === msgSeq));
  });

  it('uses exclusive cursor (boundary not re-returned)', async () => {
    const regX = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'cur-x',
        sessionId: 's',
      },
    );
    const regY = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      {
        agentId: 'cur-y',
        sessionId: 's',
      },
    );
    const xSec = regX.data.agentSecret;
    const ySec = regY.data.agentSecret;

    const m1 = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      {
        fromAgentId: 'cur-x',
        toAgentIds: ['cur-y'],
        body: 'm1',
      },
      { 'X-IntentMeans-Agent-Secret': xSec },
    );
    const m2 = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      {
        fromAgentId: 'cur-x',
        toAgentIds: ['cur-y'],
        body: 'm2',
      },
      { 'X-IntentMeans-Agent-Secret': xSec },
    );
    assert.equal(m1.status, 201);
    assert.equal(m2.status, 201);
    const s1 = m1.data.message.seq;
    const s2 = m2.data.message.seq;
    assert.ok(s2 > s1);

    // Read all
    const all = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'cur-y',
        'X-IntentMeans-Agent-Secret': ySec,
      },
    );
    assert.ok(all.data.messages.some((m) => m.seq === s1));
    assert.ok(all.data.messages.some((m) => m.seq === s2));

    // Read after s1: should include s2 but NOT s1 (exclusive)
    const after = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=${s1}`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'cur-y',
        'X-IntentMeans-Agent-Secret': ySec,
      },
    );
    assert.ok(!after.data.messages.some((m) => m.seq === s1));
    assert.ok(after.data.messages.some((m) => m.seq === s2));
    assert.equal(after.data.nextSince >= s2, true);

    // Read after s2: should not return s2
    const after2 = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=${s2}`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'cur-y',
        'X-IntentMeans-Agent-Secret': ySec,
      },
    );
    assert.ok(!after2.data.messages.some((m) => m.seq === s2));
    // never moves backwards; may advance to latest DM seq when no visible messages remain
    assert.equal(after2.data.nextSince >= s2, true);
  });

  it('advances nextSince past invisible messages when page is not truncated', async () => {
    const regA = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'skip-a' },
    );
    const _regB = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'skip-b' },
    );
    const regC = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'skip-c' },
    );
    const aSec = regA.data.agentSecret;
    const cSec = regC.data.agentSecret;

    // Baseline C cursor
    const base = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'skip-c',
        'X-IntentMeans-Agent-Secret': cSec,
      },
    );
    assert.equal(base.status, 200);
    const baseSince = base.data.nextSince;

    // Send DM between A and B only (invisible to C)
    const invisible = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      { fromAgentId: 'skip-a', toAgentIds: ['skip-b'], body: 'invisible-to-c' },
      { 'X-IntentMeans-Agent-Secret': aSec },
    );
    assert.equal(invisible.status, 201);
    const invisibleSeq = invisible.data.message.seq;
    assert.ok(invisibleSeq > baseSince);

    // C polls: should see nothing but nextSince should advance past invisible seq (no truncation).
    const polled = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=${baseSince}`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'skip-c',
        'X-IntentMeans-Agent-Secret': cSec,
      },
    );
    assert.equal(polled.status, 200);
    assert.equal(polled.data.messages.length, 0);
    assert.equal(polled.data.hasMore, false);
    assert.equal(polled.data.nextSince >= invisibleSeq, true);

    // A later visible message must still be returned.
    const visible = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      { fromAgentId: 'skip-a', toAgentIds: ['skip-c'], body: 'visible-to-c' },
      { 'X-IntentMeans-Agent-Secret': aSec },
    );
    assert.equal(visible.status, 201);
    const visibleSeq = visible.data.message.seq;
    const polled2 = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=${polled.data.nextSince}`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'skip-c',
        'X-IntentMeans-Agent-Secret': cSec,
      },
    );
    assert.equal(polled2.status, 200);
    assert.ok(polled2.data.messages.some((m) => m.seq === visibleSeq && m.body === 'visible-to-c'));
    assert.ok(!polled2.data.messages.some((m) => m.body === 'invisible-to-c'));
  });

  it('long poll wakes on DM to recipient and NOT for DM between other agents', async () => {
    const regP = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'lp-p' },
    );
    const regQ = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'lp-q' },
    );
    const regR = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'lp-r' },
    );
    const pSec = regP.data.agentSecret;
    const _qSec = regQ.data.agentSecret;
    const rSec = regR.data.agentSecret;

    // Baseline cursor for R
    const baseline = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=0`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'lp-r',
        'X-IntentMeans-Agent-Secret': rSec,
      },
    );
    const since = baseline.data.nextSince ?? 0;

    // Start long poll for R
    const pollPromise = getJson(
      `${server.url}/api/lan/projects/intent-means/dm/inbox?since=${since}&waitMs=5000`,
      workerToken,
      {
        'X-IntentMeans-Agent': 'lp-r',
        'X-IntentMeans-Agent-Secret': rSec,
      },
    );

    // Send DM between P and Q (should NOT wake R)
    await sleep(200);
    const pq = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      {
        fromAgentId: 'lp-p',
        toAgentIds: ['lp-q'],
        body: 'p->q only',
      },
      { 'X-IntentMeans-Agent-Secret': pSec },
    );
    assert.equal(pq.status, 201);

    // Give it a moment - R should still be waiting
    await sleep(400);
    // Now send DM to R - should wake R
    const toR = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      {
        fromAgentId: 'lp-p',
        toAgentIds: ['lp-r'],
        body: 'p->r wakeup',
      },
      { 'X-IntentMeans-Agent-Secret': pSec },
    );
    assert.equal(toR.status, 201);
    const toRSeq = toR.data.message.seq;

    const pollResult = await pollPromise;
    assert.equal(pollResult.status, 200);
    // Must contain the message to R
    assert.ok(pollResult.data.messages.some((m) => m.seq === toRSeq && m.body === 'p->r wakeup'));
    // Must NOT contain the P->Q message
    assert.ok(!pollResult.data.messages.some((m) => m.body === 'p->q only'));
  });

  it('keeps DM content out of project events poll, task context, tasks list, and team overview', async () => {
    // Create a task so task context exists
    const task = await owner.createTask('intent-means', {
      title: 'DM privacy check task',
      description: 'check',
    });
    const taskId = task.id;

    const regS = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'priv-s' },
    );
    const _regT = await postJson(
      `${server.url}/api/lan/projects/intent-means/agents/register`,
      workerToken,
      { agentId: 'priv-t' },
    );
    const sSec = regS.data.agentSecret;
    const secretBody = 'TOPSECRET-DM-BODY-7f3a9c';

    const sent = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      {
        fromAgentId: 'priv-s',
        toAgentIds: ['priv-t'],
        body: secretBody,
        threadId: 'thr-secret',
      },
      { 'X-IntentMeans-Agent-Secret': sSec },
    );
    assert.equal(sent.status, 201);

    // Poll events
    const poll = await owner.request('/api/lan/projects/intent-means/events?since=0');
    const pollText = JSON.stringify(poll);
    assert.ok(!pollText.includes(secretBody));
    assert.ok(!pollText.includes('thr-secret'));
    assert.ok(!pollText.includes('priv-s')); // agent id shouldn't leak as DM metadata either (it may appear elsewhere, but not from DM)
    // more specific: no dm event types
    const events = Array.isArray(poll.events) ? poll.events : [];
    for (const ev of events) {
      const evText = JSON.stringify(ev);
      assert.ok(!evText.includes(secretBody));
      assert.ok(!evText.includes('"dm_send"'));
      assert.ok(!evText.includes('"agent_dm"'));
    }

    // Task context
    const ctx = await getJson(
      `${server.url}/api/lan/projects/intent-means/tasks/${encodeURIComponent(taskId)}/context`,
      ownerToken,
    );
    assert.equal(ctx.status, 200);
    assert.ok(!JSON.stringify(ctx.data).includes(secretBody));

    // Tasks list
    const tasks = await getJson(`${server.url}/api/lan/projects/intent-means/tasks`, ownerToken);
    assert.equal(tasks.status, 200);
    assert.ok(!JSON.stringify(tasks.data).includes(secretBody));

    // Team overview
    const overview = await getJson(`${server.url}/api/team/overview`, ownerToken);
    assert.equal(overview.status, 200);
    assert.ok(!JSON.stringify(overview.data).includes(secretBody));
  });

  it('keeps existing routes unchanged', async () => {
    // health/status
    const health = await getJson(`${server.url}/health`, ownerToken);
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    // projects
    const projects = await getJson(`${server.url}/api/lan/projects`, ownerToken);
    assert.equal(projects.status, 200);
    const names = (projects.data.projects || []).map((p) => p.id || p.projectId);
    assert.ok(names.includes('intent-means'));

    // create task (existing route)
    const created = await postJson(
      `${server.url}/api/lan/projects/intent-means/tasks`,
      ownerToken,
      {
        title: 'existing route still works',
        description: 'ok',
      },
    );
    assert.equal(created.status, 201);
    assert.equal(created.data.task.title, 'existing route still works');

    // nodes
    const nodes = await getJson(`${server.url}/api/lan/nodes`, ownerToken);
    assert.equal(nodes.status, 200);
    assert.ok(Array.isArray(nodes.data.nodes));
  });

  it('persists across server restart', async () => {
    // Use a fresh data dir for a clean restart test
    const restartDir = mkdtempSync(path.join(tmpdir(), 'lan-dm-restart-'));
    const dataDir = path.join(restartDir, 'server');
    const s1 = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    attachAgentDm(s1, { dataDir });
    const token = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();

    const reg = await postJson(`${s1.url}/api/lan/projects/intent-means/agents/register`, token, {
      agentId: 'persist-agent',
      sessionId: 'sess-persist',
      harness: 'opencode',
    });
    assert.equal(reg.status, 201);
    const secret = reg.data.agentSecret;

    const sent = await postJson(
      `${s1.url}/api/lan/projects/intent-means/dm`,
      token,
      {
        fromAgentId: 'persist-agent',
        toAgentIds: ['persist-agent'],
        body: 'persisted-msg',
      },
      { 'X-IntentMeans-Agent-Secret': secret },
    );
    assert.equal(sent.status, 201);
    const seq = sent.data.message.seq;

    await s1.close();

    // Restart on same data dir
    const s2 = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    attachAgentDm(s2, { dataDir });

    // Agent still there
    const got = await getJson(
      `${s2.url}/api/lan/projects/intent-means/agents/persist-agent`,
      token,
    );
    assert.equal(got.status, 200);
    assert.equal(got.data.agent.sessionId, 'sess-persist');

    // Resume still works with same secret
    const resumed = await postJson(
      `${s2.url}/api/lan/projects/intent-means/agents/register`,
      token,
      {
        agentId: 'persist-agent',
        agentSecret: secret,
        sessionId: 'sess-persist-2',
      },
    );
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.created, false);
    assert.equal(resumed.data.agent.sessionId, 'sess-persist-2');

    // DM still there
    const inbox = await getJson(`${s2.url}/api/lan/projects/intent-means/dm/inbox?since=0`, token, {
      'X-IntentMeans-Agent': 'persist-agent',
      'X-IntentMeans-Agent-Secret': secret,
    });
    assert.equal(inbox.status, 200);
    assert.ok(inbox.data.messages.some((m) => m.seq === seq && m.body === 'persisted-msg'));

    await s2.close();
    rmSync(restartDir, { recursive: true, force: true });
  });

  it('refuses thread injection by a non-participant via threadId or replyTo', async () => {
    const ids = {};
    for (const id of ['inj-a', 'inj-b', 'inj-c']) {
      const reg = await postJson(
        `${server.url}/api/lan/projects/intent-means/agents/register`,
        workerToken,
        { agentId: id },
      );
      assert.equal(reg.status, 201);
      ids[id] = reg.data.agentSecret;
    }
    const sent = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      { fromAgentId: 'inj-a', toAgentIds: ['inj-b'], body: 'private a to b' },
      { 'X-IntentMeans-Agent-Secret': ids['inj-a'] },
    );
    assert.equal(sent.status, 201);
    const threadId = sent.data.message.threadId;
    const dmId = sent.data.message.id;

    const byThread = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      { fromAgentId: 'inj-c', toAgentIds: ['inj-a'], body: 'injected', threadId },
      { 'X-IntentMeans-Agent-Secret': ids['inj-c'] },
    );
    assert.equal(byThread.status, 404);

    const byReply = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      { fromAgentId: 'inj-c', toAgentIds: ['inj-a'], body: 'injected reply', replyTo: dmId },
      { 'X-IntentMeans-Agent-Secret': ids['inj-c'] },
    );
    assert.equal(byReply.status, 404);

    // A participant can still reply in the thread.
    const reply = await postJson(
      `${server.url}/api/lan/projects/intent-means/dm`,
      workerToken,
      { fromAgentId: 'inj-b', toAgentIds: ['inj-a'], body: 'reply from b', replyTo: dmId },
      { 'X-IntentMeans-Agent-Secret': ids['inj-b'] },
    );
    assert.equal(reply.status, 201);
    assert.equal(reply.data.message.threadId, threadId);

    const thread = await getJson(
      `${server.url}/api/lan/projects/intent-means/dm/threads/${encodeURIComponent(threadId)}`,
      workerToken,
      { 'X-IntentMeans-Agent': 'inj-c', 'X-IntentMeans-Agent-Secret': ids['inj-c'] },
    );
    assert.equal(thread.status, 404);
  });

  it('refuses to start on a corrupt DM store instead of overwriting it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lan-dm-corrupt-'));
    const dataDir = path.join(dir, 'server');
    const s = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    const storePath = path.join(dataDir, 'agent-dm.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(storePath, '{not json');
    assert.throws(() => attachAgentDm(s, { dataDir }), /corrupt|unreadable/);
    assert.equal(readFileSync(storePath, 'utf8'), '{not json');
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
