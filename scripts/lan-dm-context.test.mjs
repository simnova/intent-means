import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { attachAgentDm } from './lan-agent-dm.mjs';
import { runCoordCli } from './lan-coord.mjs';
import { main as runDmCli } from './lan-dm.mjs';
import { attachMissionBriefs } from './lan-mission.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

async function capture(fn) {
  const out = [];
  const err = [];
  const io = {
    out: (s) => out.push(String(s)),
    err: (s) => err.push(String(s)),
  };
  const code = await fn(io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function mustJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${label} was not JSON: ${err}\n---\n${text}\n---`);
  }
}

describe('lan dm linked identities in task context/handoffs', () => {
  let tmpDir;
  let server;
  let ownerToken;
  let owner;
  let configPath;
  let configDir;
  let nodeId;
  let nodeToken;
  let dataDir;

  before(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'im-dm-context-'));
    dataDir = path.join(tmpDir, 'server');
    server = await startLanTeamServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      projects: ['intent-means'],
    });
    // Mirror production: attach DM (inner) then mission briefs (outer).
    attachAgentDm(server, { dataDir });
    attachMissionBriefs(server, { dataDir });

    ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });

    const pair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pair.code,
        nodeName: 'dm-context-node',
        hostname: 'test-host',
        agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
      },
    });
    nodeId = joined.nodeId;
    nodeToken = joined.token;
    configDir = path.join(tmpDir, 'config');
    mkdirSync(configDir, { recursive: true });
    configPath = path.join(configDir, 'lan-node.json');
    writeFileSync(
      configPath,
      JSON.stringify({ serverUrl: server.url, token: nodeToken, nodeId }, null, 2),
    );
  });

  after(async () => {
    await server?.close().catch(() => undefined);
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('surfaces linked agents in context, coord CLI, and handoff; preserves missionBrief; no DM leaks', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'Context DM identity test',
      description: 'GOAL: surface agent identity\nSUCCESS: follow-up can DM',
      priority: 1,
    });

    // Register two agents and link to task.
    const regA = await capture((io) =>
      runDmCli(
        [
          'register',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--agent',
          'agent-alice',
          '--display-name',
          'Alice',
          '--harness',
          'opencode',
          '--machine',
          'devbox-a',
          '--session-id',
          'sess-alice-1',
          '--task-ids',
          task.id,
          '--json',
        ],
        io,
      ),
    );
    assert.equal(regA.code, 0, regA.err + regA.out);
    const regAJson = mustJson(regA.out, 'register alice');
    assert.equal(regAJson.created, true);
    assert.equal(regAJson.agent.agentId, 'agent-alice');

    const regB = await capture((io) =>
      runDmCli(
        [
          'register',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--agent',
          'agent-bob',
          '--display-name',
          'Bob',
          '--harness',
          'codex',
          '--machine',
          'devbox-b',
          '--session-id',
          'sess-bob-1',
          '--task-ids',
          task.id,
          '--json',
        ],
        io,
      ),
    );
    assert.equal(regB.code, 0, regB.err + regB.out);

    // Send a DM with a distinctive secret body to ensure it never leaks.
    const secretBody = 'SUPER_SECRET_DM_BODY_9f3a_should_not_leak';
    const send = await capture((io) =>
      runDmCli(
        [
          'send',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--agent',
          'agent-alice',
          '--to',
          'agent-bob',
          '--body',
          secretBody,
          '--json',
        ],
        io,
      ),
    );
    assert.equal(send.code, 0, send.err + send.out);

    // Context via server API (full, no cache token).
    const ctx = await owner.getTaskContext('intent-means', task.id, { full: true });
    assert.equal(ctx.projectId, 'intent-means');
    assert.equal(ctx.taskId, task.id);
    assert.equal(ctx.unchanged, false);
    assert.ok(Array.isArray(ctx.linkedAgents), 'linkedAgents present');
    assert.deepEqual(
      ctx.linkedAgents.map((a) => a.agentId),
      ['agent-alice', 'agent-bob'],
    );
    const alice = ctx.linkedAgents.find((a) => a.agentId === 'agent-alice');
    assert.equal(alice.displayName, 'Alice');
    assert.equal(alice.harness, 'opencode');
    assert.equal(alice.machine, 'devbox-a');
    assert.equal(alice.nodeId, nodeId);
    assert.equal(alice.sessionId, 'sess-alice-1');
    assert.equal(alice.dmHandle, 'agent-alice');
    assert.ok(typeof alice.lastSeenAt === 'string' && alice.lastSeenAt.length > 0);
    assert.ok(alice.reasons.includes('linked'));
    assert.match(alice.dmHint, /--to agent-alice/);
    assert.match(alice.dmHint, /--project intent-means/);
    // No secrets / no DM content in context
    assert.equal(alice.secretHash, undefined);
    assert.equal(alice.resumeHint, undefined);
    assert.equal(alice.agentSecret, undefined);
    assert.equal(JSON.stringify(ctx).includes(secretBody), false);
    assert.equal(JSON.stringify(ctx).includes('secretHash'), false);
    // missionBrief preserved (outer wrapper)
    assert.ok(ctx.missionBrief && typeof ctx.missionBrief === 'object', 'missionBrief preserved');

    // lan-coord context --json
    const coord = await capture((io) =>
      runCoordCli(
        [
          'context',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--task',
          task.id,
          '--full',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(coord.code, 0, coord.err + coord.out);
    const coordJson = mustJson(coord.out, 'coord context');
    assert.deepEqual(
      coordJson.linkedAgents.map((a) => a.agentId),
      ['agent-alice', 'agent-bob'],
    );
    assert.ok(coordJson.missionBrief, 'missionBrief present via coord');

    // Handoff via coord CLI should include linkedAgents (top level and inside handoff)
    const nodeClient = new LanTeamClient({ baseUrl: server.url, token: nodeToken });
    await nodeClient.claimTask('intent-means', task.id, { agent: 'agent-alice', leaseMs: 60000 });
    const handoff = await capture((io) =>
      runCoordCli(
        [
          'handoff',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--task',
          task.id,
          '--agent',
          'agent-alice',
          '--target-agent',
          'agent-bob',
          '--summary',
          'did work',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(handoff.code, 0, handoff.err + handoff.out);
    const handoffJson = mustJson(handoff.out, 'handoff');
    assert.ok(Array.isArray(handoffJson.linkedAgents));
    assert.deepEqual(
      handoffJson.linkedAgents.map((a) => a.agentId),
      ['agent-alice', 'agent-bob'],
    );
    assert.ok(Array.isArray(handoffJson.handoff?.linkedAgents));
    assert.deepEqual(
      handoffJson.handoff.linkedAgents.map((a) => a.agentId),
      ['agent-alice', 'agent-bob'],
    );
    assert.equal(JSON.stringify(handoffJson).includes(secretBody), false);
    assert.equal(JSON.stringify(handoffJson).includes('secretHash'), false);

    // Events poll must not leak DM content/metadata.
    const events = await owner.request(
      `/api/lan/projects/${encodeURIComponent('intent-means')}/events?since=0&limit=500`,
      { method: 'GET' },
    );
    const eventsText = JSON.stringify(events);
    assert.equal(eventsText.includes(secretBody), false);
    assert.equal(eventsText.includes('secretHash'), false);
    assert.equal(eventsText.includes('agentSecret'), false);
  });

  it('includes worked (unlinked) registered agent, supports cache token with link invalidation', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'Cache/invalidation test',
      description: 'GOAL: cache\nSUCCESS: invalidates on link',
      priority: 2,
    });

    // Register but do NOT link.
    const reg = await capture((io) =>
      runDmCli(
        [
          'register',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--agent',
          'agent-worker',
          '--harness',
          'claude',
          '--machine',
          'devbox-c',
          '--session-id',
          'sess-worker-1',
          '--json',
        ],
        io,
      ),
    );
    assert.equal(reg.code, 0, reg.err + reg.out);

    // Claim/progress with registered agent id (no explicit link).
    await owner.claimTask('intent-means', task.id, { agent: 'agent-worker', leaseMs: 60000 });
    await owner.request(
      `/api/lan/projects/${encodeURIComponent('intent-means')}/tasks/${encodeURIComponent(task.id)}/progress`,
      { method: 'POST', body: { agent: 'agent-worker', message: 'working on it' } },
    );

    // First read (full) shows worked agent.
    const ctx1 = await owner.getTaskContext('intent-means', task.id, { full: true });
    const worker = ctx1.linkedAgents.find((a) => a.agentId === 'agent-worker');
    assert.ok(worker, 'worked agent included');
    assert.ok(worker.reasons.includes('worked'));
    assert.equal(worker.dmHandle, 'agent-worker');

    // Now use coord context to exercise cache token flow.
    const statePath = path.join(tmpDir, 'cursor-state.json');
    const r1 = await capture((io) =>
      runCoordCli(
        [
          'context',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--task',
          task.id,
          '--cursor-state',
          statePath,
          '--json',
        ],
        io,
      ),
    );
    assert.equal(r1.code, 0, r1.err + r1.out);
    const j1 = mustJson(r1.out, 'coord context r1');
    assert.equal(j1.unchanged, false);
    assert.ok(j1.linkedAgents.some((a) => a.agentId === 'agent-worker'));
    assert.ok(j1.missionBrief);

    // Second read with saved token returns unchanged:true but still includes linkedAgents.
    const r2 = await capture((io) =>
      runCoordCli(
        [
          'context',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--task',
          task.id,
          '--cursor-state',
          statePath,
          '--json',
        ],
        io,
      ),
    );
    assert.equal(r2.code, 0, r2.err + r2.out);
    const j2 = mustJson(r2.out, 'coord context r2');
    assert.equal(j2.unchanged, true);
    assert.ok(Array.isArray(j2.linkedAgents), 'linkedAgents present on unchanged');
    assert.ok(j2.linkedAgents.some((a) => a.agentId === 'agent-worker'));
    // mission wrapper may add missionBrief on unchanged too
    assert.ok(j2.missionBrief, 'missionBrief present on unchanged response');

    // Link a new agent; next read with old token must return full context (not unchanged).
    const reg2 = await capture((io) =>
      runDmCli(
        [
          'register',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--agent',
          'agent-helper',
          '--harness',
          'opencode',
          '--machine',
          'devbox-d',
          '--session-id',
          'sess-helper-1',
          '--task-ids',
          task.id,
          '--json',
        ],
        io,
      ),
    );
    assert.equal(reg2.code, 0, reg2.err + reg2.out);

    const r3 = await capture((io) =>
      runCoordCli(
        [
          'context',
          '--config',
          configPath,
          '--project',
          'intent-means',
          '--task',
          task.id,
          '--cursor-state',
          statePath,
          '--json',
        ],
        io,
      ),
    );
    assert.equal(r3.code, 0, r3.err + r3.out);
    const j3 = mustJson(r3.out, 'coord context r3');
    assert.equal(j3.unchanged, false);
    assert.deepEqual(
      j3.linkedAgents.map((a) => a.agentId),
      ['agent-helper', 'agent-worker'],
    );
    const helper = j3.linkedAgents.find((a) => a.agentId === 'agent-helper');
    assert.ok(helper.reasons.includes('linked'));
  });

  it('returns empty linkedAgents for task with no registered agents and keeps 401 unauthorized', async () => {
    const task = await owner.createTask('intent-means', {
      title: 'No agents task',
      description: 'GOAL: compat\nSUCCESS: empty array',
      priority: 3,
    });

    const ctx = await owner.getTaskContext('intent-means', task.id, { full: true });
    assert.ok(Array.isArray(ctx.linkedAgents));
    assert.equal(ctx.linkedAgents.length, 0);
    // pre-existing fields still present
    assert.equal(ctx.taskId, task.id);
    assert.equal(ctx.projectId, 'intent-means');
    assert.ok(ctx.task && typeof ctx.task === 'object');
    assert.ok('handoffs' in ctx);
    assert.ok('pendingHandoff' in ctx);
    assert.ok(ctx.missionBrief, 'missionBrief preserved');

    // Unauthorized context request still returns 401.
    const res = await fetch(
      `${server.url}/api/lan/projects/${encodeURIComponent('intent-means')}/tasks/${encodeURIComponent(task.id)}/context`,
      { method: 'GET' },
    );
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error, 'UNAUTHORIZED');
  });
});
