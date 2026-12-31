import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { LanTeamClient } from '@intentmeans/kernel';
import { expect, it } from 'vitest';
import { startLanTeamServer } from './helpers/lan-server.js';

const scripts = path.resolve(import.meta.dirname, '../../../scripts');

it('gates nested approvals and persists the decision and audit together', async () => {
  const { attachMissionBriefs } = await import(path.join(scripts, 'lan-mission.mjs'));
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mission-approval-'));
  async function start() {
    const server = await startLanTeamServer({ dataDir, port: 0, projects: ['demo'] });
    attachMissionBriefs(server, { dataDir });
    return server;
  }
  let server = await start();
  try {
    const token = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const owner = new LanTeamClient({ baseUrl: server.url, token });
    const call = (route: string, bearer: string, method = 'GET', body?: object, match?: string) =>
      fetch(server.url + route, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/json',
          ...(match ? { 'if-match': match } : {}),
        },
        body: JSON.stringify(body),
      });
    const pair = (await (await call('/api/lan/pair', token, 'POST', {})).json()) as {
      code: string;
    };
    const worker = (await (
      await call('/api/lan/pair/exchange', token, 'POST', {
        code: pair.code,
        nodeName: 'worker',
        hostname: 'test',
        agents: [],
      })
    ).json()) as { token: string };
    const node = '/api/lan/intents/nodes/TEST';
    const approve = `${node}/approve`;
    const hierarchy = '/api/lan/projects/demo/intents/hierarchy';
    const stored = () => readFileSync(path.join(dataDir, 'intent-hierarchy.json'), 'utf8');
    const proposal = {
      title: 'Example',
      level: 'nested',
      projects: ['demo'],
      approvedBy: 'fake',
      approvedAt: 'fake',
      status: 'approved',
    };
    const proposed = await (await call(node, worker.token, 'PUT', proposal)).json();
    expect(proposed).toMatchObject({ node: { status: 'proposed' } });
    expect(proposed).not.toHaveProperty('node.approvedBy');
    expect((await fetch(`${server.url}/admin/intents`)).status).toBe(200);
    expect(await (await call(hierarchy, worker.token)).json()).toMatchObject({ canApprove: false });
    const before = stored();
    expect((await fetch(server.url + approve, { method: 'POST' })).status).toBe(401);
    expect((await call(approve, worker.token, 'POST', proposal)).status).toBe(403);
    expect((await call(approve, token, 'POST', {}, '"stale"')).status).toBe(412);
    expect(stored()).toBe(before);
    const config = path.join(dataDir, 'owner.json');
    writeFileSync(config, JSON.stringify({ serverUrl: server.url, token }), { mode: 0o600 });
    const { stdout } = await promisify(execFile)(process.execPath, [
      path.join(scripts, 'lan-mission-cli.mjs'),
      '--config',
      config,
      'approve-node',
      '--id',
      'TEST',
    ]);
    const approved = JSON.parse(stdout).node;
    expect(approved).toMatchObject({
      status: 'approved',
      approvedBy: 'owner',
      approvedAt: expect.any(String),
    });
    const task = await owner.createTask('demo', { title: 'Demo', intentId: 'TEST' });
    await server.close();
    server = await start();
    expect(
      (await call(node, worker.token, 'PUT', { ...proposal, title: 'Replacement' })).status,
    ).toBe(409);
    expect((await call(approve, token, 'POST')).status).toBe(409);
    const loaded = await (await call(hierarchy, token)).json();
    expect(loaded).toMatchObject({ canApprove: true, nodes: { TEST: approved } });
    const brief = await (await call(`/api/lan/projects/demo/tasks/${task.id}/brief`, token)).json();
    expect(brief).toMatchObject({ chain: [{ id: 'TEST', status: 'approved' }] });
    expect(JSON.parse(stored()).approvals).toEqual([
      {
        nodeId: 'TEST',
        previousStatus: 'proposed',
        newStatus: 'approved',
        approvedBy: 'owner',
        approvedAt: approved.approvedAt,
      },
    ]);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
