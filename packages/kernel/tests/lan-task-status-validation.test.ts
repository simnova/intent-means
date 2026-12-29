import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LanTeamClient } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { type LanTeamServer, startLanTeamServer } from './helpers/lan-server.js';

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
  return await LanTeamClient.join({
    serverUrl,
    code: pair.code,
    nodeName: label,
    agents: [{ id: 'opencode', installed: true, signedIn: true, canDelegate: true }],
  });
}

describe('LAN task status validation', () => {
  it('rejects creating a task with an unknown status', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'im-task-status-'));
    tempDirs.push(dataDir);
    const server = await startLanTeamServer({ dataDir, port: 0, projects: ['demo'] });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const worker = await joinWorker(server.url, ownerToken, 'worker-1');

    const err = await worker.createTask('demo', { title: 'Bad status task', status: 'bogus' }).then(
      () => null,
      (e: unknown) => e as { status?: number; body?: { error?: string; message?: string } },
    );
    expect(err).toMatchObject({
      status: 400,
      body: { error: 'VALIDATION_ERROR' },
    });
    expect((err as { body?: { message?: string } }).body?.message).toContain(
      'status must be one of:',
    );
    expect((err as { body?: { message?: string } }).body?.message).toContain('deferred');

    // Ensure nothing was stored.
    const tasks = await worker.listTasks('demo');
    expect(tasks).toHaveLength(0);
  });

  it('rejects updating a task to an unknown status', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'im-task-status-'));
    tempDirs.push(dataDir);
    const server = await startLanTeamServer({ dataDir, port: 0, projects: ['demo'] });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const worker = await joinWorker(server.url, ownerToken, 'worker-1');

    const task = await worker.createTask('demo', { title: 'Good task', status: 'open' });

    await expect(
      worker.updateTask('demo', task.id, { expectedVersion: task.version, status: 'bogus' }),
    ).rejects.toMatchObject({
      name: 'LanTeamError',
      status: 400,
      body: { error: 'VALIDATION_ERROR' },
    });

    // Status should remain unchanged.
    const tasks = await worker.listTasks('demo');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe('open');
  });

  it('allows creating and updating tasks with deferred and hold statuses', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'im-task-status-'));
    tempDirs.push(dataDir);
    const server = await startLanTeamServer({ dataDir, port: 0, projects: ['demo'] });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const worker = await joinWorker(server.url, ownerToken, 'worker-1');

    const deferred = await worker.createTask('demo', {
      title: 'Deferred task',
      status: 'deferred',
    });
    expect(deferred.status).toBe('deferred');

    const hold = await worker.createTask('demo', { title: 'Hold task', status: 'hold' });
    expect(hold.status).toBe('hold');

    // Update open -> deferred
    const open = await worker.createTask('demo', { title: 'Will be deferred', status: 'open' });
    const updatedToDeferred = await worker.updateTask('demo', open.id, {
      expectedVersion: open.version,
      status: 'deferred',
    });
    expect(updatedToDeferred.status).toBe('deferred');
    expect(updatedToDeferred.assignedNodeId).toBeNull();
    expect(updatedToDeferred.assignedAgent).toBeNull();

    // Update deferred -> hold
    const updatedToHold = await worker.updateTask('demo', updatedToDeferred.id, {
      expectedVersion: updatedToDeferred.version,
      status: 'hold',
    });
    expect(updatedToHold.status).toBe('hold');

    // Update hold -> open (back to active queue)
    const backToOpen = await worker.updateTask('demo', updatedToHold.id, {
      expectedVersion: updatedToHold.version,
      status: 'open',
    });
    expect(backToOpen.status).toBe('open');
  });
});
