import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LanTeamClient } from '../packages/kernel/dist/index.js';
import { attachMissionBriefs } from './lan-mission.mjs';
import { startLanTeamServer } from './lan-test-server.mjs';

function seedHierarchy(dataDir) {
  const hierarchy = {
    version: 1,
    nodes: {
      'intent:prj_intentmeans': {
        id: 'intent:prj_intentmeans',
        level: 'project',
        title: 'IntentMeans',
        purpose: 'Keep humans in control of what software is for.',
        endState: 'Teams can express intent and verify outcomes.',
        constraints: ['forbidden: no silent intent drift'],
        successCriteria: ['OUT-A: proof A'],
        parentId: null,
        projects: ['intent-means'],
        sources: [{ kind: 'test', ref: 'seed', note: 'seeded project intent' }],
        status: 'recorded',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      'OUT-A': {
        id: 'OUT-A',
        level: 'nested',
        title: 'Outcome A',
        purpose: 'Observable outcome A',
        endState: '',
        constraints: ['A must remain auditable'],
        successCriteria: ['Proof A'],
        parentId: 'intent:prj_intentmeans',
        projects: ['intent-means'],
        sources: [],
        status: 'recorded',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      'OUT-B': {
        id: 'OUT-B',
        level: 'nested',
        title: 'Outcome B',
        purpose: 'Observable outcome B',
        endState: '',
        constraints: ['B must be reversible'],
        successCriteria: ['Proof B'],
        parentId: 'OUT-A',
        projects: ['intent-means'],
        sources: [],
        status: 'recorded',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    },
    taskLinks: {},
    snapshots: {},
  };
  writeFileSync(path.join(dataDir, 'intent-hierarchy.json'), JSON.stringify(hierarchy, null, 2));
}

describe('lan-mission mission briefs', () => {
  let tmpDir;
  let server;
  let owner;
  let _worker;
  let workerConfig;

  before(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'lan-mission-test-'));
    const dataDir = path.join(tmpDir, 'server');
    server = await startLanTeamServer({
      dataDir,
      port: 0,
      projects: ['intent-means'],
    });
    // Attach wrapper after server creation (server is already listening, but wrapper works on the http server).
    attachMissionBriefs(server, { dataDir });

    seedHierarchy(dataDir);

    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    owner = new LanTeamClient({ baseUrl: server.url, token: ownerToken });

    const pair = await owner.request('/api/lan/pair', { method: 'POST', body: {} });
    const joined = await owner.request('/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pair.code,
        nodeName: 'mission-worker',
        hostname: 'test-host',
        agents: [{ id: 'opencode', installed: true, signedIn: true, version: '1.0.0' }],
      },
    });
    _worker = new LanTeamClient({
      baseUrl: server.url,
      token: joined.token,
      nodeId: joined.nodeId,
    });
    workerConfig = { token: joined.token, nodeId: joined.nodeId };
  });

  after(async () => {
    await server?.close().catch(() => undefined);
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  // A legacy-label task predates the seeded hierarchy: it was created while
  // the project had no intent graph, so its intentId is a free-form label the
  // seeded graph does not know. Simulate that history by creating the task
  // with the hierarchy file temporarily removed, letting the post-create
  // default-link hook settle against the absent graph, then restoring it.
  async function createLegacyLabelTask(title) {
    const hierarchyPath = path.join(tmpDir, 'server', 'intent-hierarchy.json');
    const saved = readFileSync(hierarchyPath, 'utf8');
    rmSync(hierarchyPath, { force: true });
    try {
      const task = await owner.createTask('intent-means', {
        title,
        intentId: 'INT-OCL-PROGRESSIVE-LOD',
      });
      await new Promise((r) => setTimeout(r, 150));
      return task;
    } finally {
      writeFileSync(hierarchyPath, saved);
    }
  }

  it('brief resolves to project intent by default', async () => {
    const task = await owner.createTask('intent-means', { title: 'Default task' });
    const brief = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/brief`,
    );
    assert.equal(brief.projectId, 'intent-means');
    assert.equal(brief.taskId, task.id);
    assert.equal(brief.resolution.resolved, true);
    assert.equal(brief.resolution.via, 'project-default');
    assert.equal(brief.resolution.intentId, 'intent:prj_intentmeans');
    assert.ok(Array.isArray(brief.chain));
    assert.equal(brief.chain[0].id, 'intent:prj_intentmeans');
    assert.match(brief.briefText, /Mission brief:/);
    assert.match(brief.briefText, /Decision rights:/);
  });

  it('outcome link resolves to outcome and chain walks outcome -> parent outcome -> project intent', async () => {
    const task = await owner.createTask('intent-means', { title: 'Outcome task' });
    // Link outcome OUT-B via model-links.json (server model-link endpoint validates against model DB).
    const dataDir = path.join(tmpDir, 'server');
    const linksPath = path.join(dataDir, 'model-links.json');
    const linksFile = existsSync(linksPath)
      ? JSON.parse(readFileSync(linksPath, 'utf8'))
      : { version: 1, links: {} };
    linksFile.links = linksFile.links ?? {};
    linksFile.links[`intent-means::${task.id}`] = {
      projectId: 'intent-means',
      taskId: task.id,
      outcomeIds: ['OUT-B'],
      decisionIds: [],
      meansKeys: [],
      evidenceIds: [],
      pullRequests: [],
      codePaths: [],
      intentLabel: null,
    };
    writeFileSync(linksPath, JSON.stringify(linksFile, null, 2));
    const brief = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/brief`,
    );
    assert.equal(brief.resolution.resolved, true);
    assert.equal(brief.resolution.via, 'outcome-link');
    assert.equal(brief.resolution.intentId, 'OUT-B');
    const chainIds = brief.chain.map((n) => n.id);
    assert.deepEqual(chainIds, ['OUT-B', 'OUT-A', 'intent:prj_intentmeans']);
    // constraints include inherited ones
    assert.ok(brief.constraints.some((c) => c.includes('B must be reversible')));
    assert.ok(brief.constraints.some((c) => c.includes('A must remain auditable')));
  });

  it('legacy label reported unresolved but falls back', async () => {
    const task = await createLegacyLabelTask('Legacy task');
    const brief = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/brief`,
    );
    assert.equal(brief.resolution.resolved, true);
    assert.equal(brief.resolution.via, 'project-default');
    assert.equal(brief.legacyLabel, 'INT-OCL-PROGRESSIVE-LOD');
    assert.equal(brief.resolution.legacyLabel, 'INT-OCL-PROGRESSIVE-LOD');
  });

  it('explicit link overrides and resolves', async () => {
    const task = await createLegacyLabelTask('Explicit link task');
    const linked = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/intent`,
      {
        method: 'PUT',
        body: { intentId: 'OUT-A', reason: 'explicitly chosen' },
      },
    );
    assert.equal(linked.ok, true);
    const brief = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/brief`,
    );
    assert.equal(brief.resolution.via, 'explicit');
    assert.equal(brief.resolution.intentId, 'OUT-A');
  });

  it('cycle rejected', async () => {
    // Create node C1 parent OUT-A, then try to make OUT-A's parent C1 via stored overlay? No - OUT-A is derived/stored in our seed and is not derived by model.
    // Use stored nodes: create C1 then try to create C2 with parent C1 then set C1 parent to C2.
    await owner.request('/api/lan/intents/nodes/C1', {
      method: 'PUT',
      body: { id: 'C1', level: 'nested', title: 'C1', purpose: 'c1', parentId: 'OUT-A' },
    });
    await owner.request('/api/lan/intents/nodes/C2', {
      method: 'PUT',
      body: { id: 'C2', level: 'nested', title: 'C2', purpose: 'c2', parentId: 'C1' },
    });
    await assert.rejects(
      () =>
        owner.request('/api/lan/intents/nodes/C1', {
          method: 'PUT',
          body: { id: 'C1', level: 'nested', title: 'C1', purpose: 'c1', parentId: 'C2' },
        }),
      (err) => {
        assert.equal(err.status, 409);
        assert.match(String(err.body?.message ?? err.message), /cycle/i);
        return true;
      },
    );
    // self-parent
    await assert.rejects(
      () =>
        owner.request('/api/lan/intents/nodes/C1', {
          method: 'PUT',
          body: { id: 'C1', level: 'nested', title: 'C1', purpose: 'c1', parentId: 'C1' },
        }),
      (err) => {
        assert.equal(err.status, 409);
        return true;
      },
    );
  });

  it('task-context includes missionBrief and original fields unchanged', async () => {
    const task = await owner.createTask('intent-means', { title: 'Context task' });
    const ctx = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(task.id)}/context`,
    );
    assert.equal(ctx.taskId, task.id);
    assert.equal(ctx.projectId, 'intent-means');
    assert.ok(ctx.task);
    assert.equal(ctx.task.id, task.id);
    // original fields still present
    assert.ok('intentLabel' in ctx);
    assert.ok('outcomes' in ctx);
    assert.ok('links' in ctx);
    // mission brief injected
    assert.ok(ctx.missionBrief);
    assert.equal(ctx.missionBrief.taskId, task.id);
    assert.equal(ctx.missionBrief.projectId, 'intent-means');
    assert.equal(ctx.missionBrief.resolution.resolved, true);
    assert.ok(typeof ctx.missionBrief.briefText === 'string');
  });

  it('new task without intent gets default link', async () => {
    const task = await owner.createTask('intent-means', { title: 'Needs default link' });
    // give the async post-create hook a moment
    await new Promise((r) => setTimeout(r, 150));
    const dataDir = path.join(tmpDir, 'server');
    const hierarchy = JSON.parse(readFileSync(path.join(dataDir, 'intent-hierarchy.json'), 'utf8'));
    const key = `intent-means::${task.id}`;
    assert.ok(hierarchy.taskLinks[key], 'expected explicit default link');
    assert.equal(hierarchy.taskLinks[key].intentId, 'intent:prj_intentmeans');
    assert.equal(hierarchy.taskLinks[key].linkedBy, 'mission-briefs-default');
  });

  it('notify-changes notifies only affected active tasks', async () => {
    // Create an active task and a completed task, both explicitly linked to OUT-A.
    const activeTask = await owner.createTask('intent-means', { title: 'Active task' });
    const doneTask = await owner.createTask('intent-means', { title: 'Done task' });
    // Wait past the async default-linker window, then set explicit links.
    await new Promise((r) => setTimeout(r, 120));
    await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(activeTask.id)}/intent`,
      {
        method: 'PUT',
        body: { intentId: 'OUT-A', reason: 'test' },
      },
    );
    await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(doneTask.id)}/intent`,
      {
        method: 'PUT',
        body: { intentId: 'OUT-A', reason: 'test' },
      },
    );
    // Complete doneTask (need to claim then complete)
    await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(doneTask.id)}/claim`,
      {
        method: 'POST',
        body: { nodeId: workerConfig.nodeId, agentId: 'opencode' },
      },
    );
    await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(doneTask.id)}/complete`,
      {
        method: 'POST',
        body: { summary: 'done' },
      },
    );

    // First run records snapshots
    const first = await owner.request('/api/lan/projects/intent-means/intents/notify-changes', {
      method: 'POST',
      body: {},
    });
    assert.equal(first.ok, true);
    assert.equal(first.firstRun, true);
    assert.deepEqual(first.notifiedTaskIds, []);

    // Change OUT-A's purpose in hierarchy (simulates intent chain change)
    const dataDir = path.join(tmpDir, 'server');
    const hierarchy = JSON.parse(readFileSync(path.join(dataDir, 'intent-hierarchy.json'), 'utf8'));
    hierarchy.nodes['OUT-A'].purpose = 'Observable outcome A (changed)';
    hierarchy.nodes['OUT-A'].updatedAt = '2026-01-02T00:00:00.000Z';
    writeFileSync(path.join(dataDir, 'intent-hierarchy.json'), JSON.stringify(hierarchy, null, 2));

    const second = await owner.request('/api/lan/projects/intent-means/intents/notify-changes', {
      method: 'POST',
      body: {},
    });
    assert.equal(second.ok, true);
    assert.equal(second.firstRun, false);
    assert.ok(second.notifiedTaskIds.includes(activeTask.id), 'active task should be notified');
    assert.ok(
      !second.notifiedTaskIds.includes(doneTask.id),
      'completed task should not be notified',
    );

    // Verify directive was issued on active task only
    const directives = await owner.request(
      `/api/lan/projects/intent-means/tasks/${encodeURIComponent(activeTask.id)}/directives`,
    );
    const items = directives.directives ?? directives.items ?? [];
    assert.ok(items.some((d) => String(d.summary ?? '').includes('Mission brief update')));
  });

  it('audit marks deferred/hold status as deferred even without defer text', async () => {
    const deferredTask = await owner.createTask('intent-means', {
      title: 'Paused work item',
      description: 'No keyword here.',
    });
    const holdTask = await owner.createTask('intent-means', {
      title: 'On hold work item',
      description: 'Also no keyword here.',
    });
    const textTask = await owner.createTask('intent-means', {
      title: 'Text mention task',
      description: 'This should be deferred until later.',
    });

    // Give async default-linker a moment so state writes settle.
    await new Promise((r) => setTimeout(r, 150));

    const dataDir = path.join(tmpDir, 'server');
    const state = JSON.parse(readFileSync(path.join(dataDir, 'lan-state.json'), 'utf8'));
    const project = state.projects.find((p) => p.id === 'intent-means');
    for (const t of project.tasks) {
      if (t.id === deferredTask.id) t.status = 'deferred';
      if (t.id === holdTask.id) t.status = 'hold';
    }
    writeFileSync(path.join(dataDir, 'lan-state.json'), JSON.stringify(state, null, 2));

    const audit = await owner.request('/api/lan/projects/intent-means/intents/audit');
    assert.equal(audit.projectId, 'intent-means');
    assert.ok(Array.isArray(audit.tasks));

    const byId = new Map(audit.tasks.map((item) => [item.taskId, item]));
    assert.equal(byId.get(deferredTask.id)?.deferred, true, 'deferred status should flag deferred');
    assert.equal(byId.get(deferredTask.id)?.status, 'deferred');
    assert.equal(byId.get(holdTask.id)?.deferred, true, 'hold status should flag deferred');
    assert.equal(byId.get(holdTask.id)?.status, 'hold');
    assert.equal(byId.get(textTask.id)?.deferred, true, 'text mention should still flag deferred');
  });

  it('auth required', async () => {
    const res = await fetch(`${server.url}/api/lan/projects/intent-means/intents/hierarchy`);
    const body = await res.json();
    assert.equal(res.status, 401);
    assert.equal(body.error, 'UNAUTHORIZED');
  });
});
