import { createHash, X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type AgentDiscoveryReport, assertNoSecretsInReport } from './agent-discovery.js';
import {
  computeCertFingerprintSha256,
  createLanServer,
  createLanTeamServer,
  createPinnedFetch,
  createPinnedHttpsAgent,
  decodeCertDerBase64Url,
  encodeCertDerBase64Url,
  ensureLanTlsCertificate,
  isLoopbackHost,
  isPrivateLanHost,
  LanTeamClient,
  LanTeamError,
  type LanTeamServer,
  type LanTeamServerOptions,
  normalizeCertFingerprintSha256,
  pinnedFetch,
  pinnedHttpsRequest,
  startLanServer,
  startLanTeamServer,
} from './lan-team.js';
import type { MachineCapacitySnapshot } from './machine-coordinator.js';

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
  const dir = mkdtempSync(path.join(tmpdir(), 'lan-team-test-'));
  tmpRoots.push(dir);
  return dir;
}

async function startTestServer(
  options: LanTeamServerOptions = {},
): Promise<{ server: LanTeamServer; dataDir: string; url: string; ownerToken: string }> {
  const dataDir = options.dataDir ?? makeDataDir();
  const server = await startLanTeamServer({ ...options, dataDir, port: 0 });
  servers.push(server);
  const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
  return { server, dataDir, url: server.url, ownerToken };
}

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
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
  return { status: response.status, body: parsed, headers: response.headers };
}

async function pinnedApi(
  url: string,
  pathname: string,
  certPemOrDerBase64Url: string,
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
  const response = await pinnedFetch(
    `${url}${pathname}`,
    {
      method: init.method ?? 'GET',
      headers,
      body,
    },
    certPemOrDerBase64Url,
  );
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
  return { status: response.status, body: parsed, headers: response.headers };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface HeldResponse {
  status: number;
  text: string;
}

// Opens a request, sends headers plus a partial body, and holds it open
// until complete() sends the final chunk. This reproduces a request that
// is in flight (awaiting its body) while other requests commit meanwhile.
function openHeldRequest(
  url: string,
  pathname: string,
  headers: Record<string, string>,
  initialBody: string,
): { complete: (finalBody: string) => Promise<HeldResponse> } {
  const parsed = new URL(`${url}${pathname}`);
  let resolveResponse: (value: HeldResponse) => void = () => undefined;
  const responsePromise = new Promise<HeldResponse>((resolve) => {
    resolveResponse = resolve;
  });
  const req = httpRequest(
    {
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers,
    },
    (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      });
      res.on('end', () => {
        resolveResponse({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    },
  );
  req.on('error', () => {
    resolveResponse({ status: 0, text: '' });
  });
  req.flushHeaders();
  req.write(initialBody);
  let finished = false;
  return {
    complete: (finalBody: string) => {
      if (!finished) {
        finished = true;
        req.end(finalBody);
      }
      return responsePromise;
    },
  };
}

async function createPairing(url: string, ownerToken: string, body: Record<string, unknown> = {}) {
  const result = await api(url, '/api/lan/pair', { method: 'POST', token: ownerToken, body });
  expect(result.status).toBe(201);
  return result.body;
}

async function joinWorker(
  url: string,
  ownerToken: string,
  nodeName = 'worker-mac',
): Promise<{ nodeId: string; token: string; pairing: Record<string, unknown> }> {
  const pairing = await createPairing(url, ownerToken);
  const exchange = await api(url, '/api/lan/pair/exchange', {
    method: 'POST',
    body: {
      code: pairing.code,
      nodeName,
      hostname: 'worker-host',
      platform: 'darwin',
      arch: 'arm64',
      agents: [
        {
          id: 'claude',
          displayName: 'Claude',
          installed: true,
          signedIn: true,
          authSource: 'local-subscription',
          binaryPath: '/opt/claude',
          version: '1.0.0',
          canDelegate: true,
        },
      ],
    },
  });
  expect(exchange.status).toBe(201);
  return {
    nodeId: exchange.body.nodeId as string,
    token: exchange.body.token as string,
    pairing,
  };
}

describe('host helpers and bind policy', () => {
  it('classifies loopback hosts', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
  });

  it('classifies private LAN hosts', () => {
    expect(isPrivateLanHost('127.0.0.1')).toBe(true);
    expect(isPrivateLanHost('0.0.0.0')).toBe(true);
    expect(isPrivateLanHost('::')).toBe(true);
    expect(isPrivateLanHost('10.0.0.5')).toBe(true);
    expect(isPrivateLanHost('172.16.0.1')).toBe(true);
    expect(isPrivateLanHost('172.31.255.1')).toBe(true);
    expect(isPrivateLanHost('172.32.0.1')).toBe(false);
    expect(isPrivateLanHost('192.168.1.20')).toBe(true);
    expect(isPrivateLanHost('169.254.1.1')).toBe(true);
    expect(isPrivateLanHost('fd00::1')).toBe(true);
    expect(isPrivateLanHost('fc12::1')).toBe(true);
    expect(isPrivateLanHost('fe80::1')).toBe(true);
    expect(isPrivateLanHost('8.8.8.8')).toBe(false);
    expect(isPrivateLanHost('example.com')).toBe(false);
    // Hostnames that merely start with fc/fd/fe80 must not be treated as
    // private IP literals.
    expect(isPrivateLanHost('fc-public.example.com')).toBe(false);
    expect(isPrivateLanHost('fd-public.example.com')).toBe(false);
    expect(isPrivateLanHost('fe80host.example.com')).toBe(false);
    expect(isPrivateLanHost('')).toBe(false);
  });

  it('refuses non-loopback bind without allowLan', () => {
    const dataDir = makeDataDir();
    expect(() => createLanTeamServer({ dataDir, host: '192.168.1.50', port: 0 })).toThrow(
      /allowLan/,
    );
  });

  it('refuses public bind addresses even with allowLan', () => {
    const dataDir = makeDataDir();
    expect(() =>
      createLanTeamServer({ dataDir, host: '8.8.8.8', port: 0, allowLan: true }),
    ).toThrow(/non-private/);
    expect(() =>
      createLanTeamServer({ dataDir, host: '203.0.113.9', port: 0, allowLan: true }),
    ).toThrow(/non-private/);
  });

  it('refuses non-loopback cleartext HTTP without TLS or explicit opt-in', () => {
    const dataDir = makeDataDir();
    expect(() =>
      createLanTeamServer({ dataDir, host: '192.168.1.50', port: 0, allowLan: true }),
    ).toThrow(/cleartext HTTP/);
    expect(() =>
      createLanTeamServer({
        dataDir,
        host: '0.0.0.0',
        port: 0,
        allowLan: true,
        tls: false,
      }),
    ).toThrow(/cleartext HTTP/);
  });

  it('allows private LAN bind with allowLan and generates a 0o600 owner token file', () => {
    const dataDir = makeDataDir();
    const server = createLanTeamServer({
      dataDir,
      host: '192.168.1.50',
      port: 0,
      allowLan: true,
      tls: true,
    });
    servers.push(server);
    const tokenPath = path.join(dataDir, 'owner-token.txt');
    const token = readFileSync(tokenPath, 'utf8').trim();
    expect(token).toMatch(/^im_lan_[0-9a-f]{64}$/);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    const stateText = readFileSync(path.join(dataDir, 'lan-state.json'), 'utf8');
    expect(stateText).not.toContain(token);
    expect(stateText).toContain(createHash('sha256').update(token).digest('hex'));
  });
});

describe('authentication and pairing', () => {
  it('serves unauthenticated /health without CORS wildcard', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    const health = await api(url, '/health');
    expect(health.status).toBe(200);
    // Minimal probe only: no project IDs, node counts, or seq numbers.
    expect(health.body).toEqual({ ok: true, status: 'ok' });
    expect(JSON.stringify(health.body)).not.toContain('openclinxr');
    expect(health.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects missing and invalid tokens with 401', async () => {
    const { url } = await startTestServer();
    expect((await api(url, '/api/lan/projects')).status).toBe(401);
    expect((await api(url, '/api/lan/projects', { token: 'im_lan_deadbeef' })).status).toBe(401);
    expect((await api(url, '/api/lan/nodes', { token: 'nope' })).status).toBe(401);
  });

  it('clamps pairing TTL between 30s and 900s and returns a 24-hex-char code', async () => {
    const { url, ownerToken } = await startTestServer();
    const low = await createPairing(url, ownerToken, { ttlSeconds: 1 });
    expect(low.code).toMatch(/^[0-9a-f]{24}$/);
    expect(low.role).toBe('agent-worker');
    const lowMs = Date.parse(low.expiresAt as string) - Date.now();
    expect(lowMs).toBeGreaterThan(20_000);
    expect(lowMs).toBeLessThanOrEqual(35_000);

    const high = await createPairing(url, ownerToken, { ttlSeconds: 99999 });
    const highMs = Date.parse(high.expiresAt as string) - Date.now();
    expect(highMs).toBeGreaterThan(850_000);
    expect(highMs).toBeLessThanOrEqual(905_000);

    const fallback = await createPairing(url, ownerToken);
    const fallbackMs = Date.parse(fallback.expiresAt as string) - Date.now();
    expect(fallbackMs).toBeGreaterThan(250_000);
    expect(fallbackMs).toBeLessThanOrEqual(305_000);
  });

  it('exchanges a code once, stores only the token hash, and rejects reuse', async () => {
    const { url, ownerToken, dataDir } = await startTestServer();
    const pairing = await createPairing(url, ownerToken);
    const exchange = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pairing.code,
        nodeName: 'macbook',
        hostname: 'mbp',
        platform: 'darwin',
        arch: 'arm64',
        agents: [],
      },
    });
    expect(exchange.status).toBe(201);
    expect(exchange.body.role).toBe('agent-worker');
    expect(exchange.body.token).toMatch(/^im_lan_[0-9a-f]{64}$/);
    expect(Array.isArray(exchange.body.projects)).toBe(true);

    const stateText = readFileSync(path.join(dataDir, 'lan-state.json'), 'utf8');
    expect(stateText).not.toContain(exchange.body.token as string);
    expect(stateText).not.toContain(pairing.code as string);
    expect(stateText).toContain(
      createHash('sha256')
        .update(exchange.body.token as string)
        .digest('hex'),
    );

    const reuse = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pairing.code,
        nodeName: 'macbook',
        hostname: 'mbp',
        platform: 'darwin',
        arch: 'arm64',
        agents: [],
      },
    });
    expect(reuse.status).toBe(410);
  });

  it('rejects invalid pairing codes with 401', async () => {
    const { url } = await startTestServer();
    const result = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: { code: '000000000000000000000000', nodeName: 'x', agents: [] },
    });
    expect(result.status).toBe(401);
  });

  it('rate-limits pairing exchange per client IP (5 per 60s, then 429)', async () => {
    const { url } = await startTestServer();
    const body = { code: '111111111111111111111111', nodeName: 'x', agents: [] };
    for (let i = 0; i < 5; i += 1) {
      const result = await api(url, '/api/lan/pair/exchange', { method: 'POST', body });
      expect(result.status).toBe(401);
    }
    const sixth = await api(url, '/api/lan/pair/exchange', { method: 'POST', body });
    expect(sixth.status).toBe(429);
  });

  it('rejects expired pairing codes with 410', async () => {
    let nowMs = Date.parse('2026-12-27T00:00:00.000Z');
    const { url, ownerToken } = await startTestServer({ now: () => nowMs });
    const pairing = await createPairing(url, ownerToken, { ttlSeconds: 1 });
    nowMs += 31_000;
    const result = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: { code: pairing.code, nodeName: 'slow', agents: [] },
    });
    expect(result.status).toBe(410);
  });

  it('rejects exchange payloads containing secrets without consuming the code', async () => {
    const { url, ownerToken } = await startTestServer();
    const pairing = await createPairing(url, ownerToken);
    const bad = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pairing.code,
        nodeName: 'leaky',
        agents: [{ id: 'claude', api_key: 'sk-abc' }],
      },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('SECRET_DETECTED');
    const good = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: { code: pairing.code, nodeName: 'leaky', agents: [] },
    });
    expect(good.status).toBe(201);
  });

  it('requires owner role to create pairing codes', async () => {
    const { url, ownerToken } = await startTestServer();
    const worker = await joinWorker(url, ownerToken);
    const result = await api(url, '/api/lan/pair', {
      method: 'POST',
      token: worker.token,
      body: {},
    });
    expect(result.status).toBe(403);
  });

  it('lists nodes without token hashes and revocation cuts access', async () => {
    const { url, ownerToken } = await startTestServer();
    const worker = await joinWorker(url, ownerToken);
    const listing = await api(url, '/api/lan/nodes', { token: worker.token });
    expect(listing.status).toBe(200);
    const nodes = listing.body.nodes as Array<Record<string, unknown>>;
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.nodeId).toBe(worker.nodeId);
    expect(JSON.stringify(nodes)).not.toContain('tokenHash');
    expect(JSON.stringify(nodes)).not.toContain(worker.token);

    const revoke = await api(url, `/api/lan/nodes/${worker.nodeId}`, {
      method: 'DELETE',
      token: ownerToken,
    });
    expect(revoke.status).toBe(200);
    expect((await api(url, '/api/lan/projects', { token: worker.token })).status).toBe(401);
  });
});

describe('projects, intents, and proposals', () => {
  it('supports owner-only project creation and authenticated listing', async () => {
    const { url, ownerToken } = await startTestServer();
    const worker = await joinWorker(url, ownerToken);
    const forbidden = await api(url, '/api/lan/projects', {
      method: 'POST',
      token: worker.token,
      body: { id: 'openclinxr', name: 'OpenClinXR' },
    });
    expect(forbidden.status).toBe(403);

    const created = await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr', name: 'OpenClinXR' },
    });
    expect(created.status).toBe(201);
    const project = created.body.project as Record<string, unknown>;
    expect(project.id).toBe('openclinxr');

    const duplicate = await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    expect(duplicate.status).toBe(409);

    const list = await api(url, '/api/lan/projects', { token: worker.token });
    expect(list.status).toBe(200);
    expect((list.body.projects as unknown[]).length).toBe(1);
  });

  it('seeds configured default projects', async () => {
    const { url, ownerToken } = await startTestServer({
      seedProjects: ['openclinxr', 'opencloudxr', 'intent-means'],
    });
    const list = await api(url, '/api/lan/projects', { token: ownerToken });
    const ids = (list.body.projects as Array<Record<string, unknown>>).map((p) => p.id);
    expect(ids).toEqual(['openclinxr', 'opencloudxr', 'intent-means']);
  });

  it('forbids agent-worker intent writes with the exact contract error', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'intent-means', name: 'intent-means' },
    });
    const worker = await joinWorker(url, ownerToken);
    const forbidden = await api(url, '/api/lan/projects/intent-means/intents', {
      method: 'POST',
      token: worker.token,
      body: { title: 'Worker tries to set intent' },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe('FORBIDDEN_ROLE');
    expect(forbidden.body.message).toContain('Intent changes require human owner approval');
    expect(forbidden.body.message).toContain('intent-proposals');
  });

  it('lets the owner create/update intents with optimistic versioning', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    const first = await api(url, '/api/lan/projects/openclinxr/intents', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Ship LAN pairing', content: 'Pair workers over LAN' },
    });
    expect(first.status).toBe(201);
    const intent = first.body.intent as Record<string, unknown>;
    expect(intent.version).toBe(1);
    expect(intent.title).toBe('Ship LAN pairing');

    const stale = await api(url, '/api/lan/projects/openclinxr/intents', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Stale', expectedVersion: 99 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('VERSION_CONFLICT');

    const second = await api(url, '/api/lan/projects/openclinxr/intents', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Ship LAN pairing v2', expectedVersion: 1 },
    });
    expect(second.status).toBe(200);
    expect((second.body.intent as Record<string, unknown>).version).toBe(2);

    const read = await api(url, '/api/lan/projects/openclinxr/intent', {
      token: ownerToken,
    });
    expect(read.status).toBe(200);
    expect((read.body.intent as Record<string, unknown>).title).toBe('Ship LAN pairing v2');
  });

  it('records worker intent proposals as pending_human_approval', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'intent-means' },
    });
    const worker = await joinWorker(url, ownerToken);
    const result = await api(url, '/api/lan/projects/intent-means/intent-proposals', {
      method: 'POST',
      token: worker.token,
      body: { title: 'Add offline queue', agentId: 'codex', content: 'Queue updates locally' },
    });
    expect(result.status).toBe(201);
    const proposal = result.body.proposal as Record<string, unknown>;
    expect(proposal.status).toBe('pending_human_approval');
    expect(proposal.proposedBy).toBe(worker.nodeId);
  });
});

describe('claims', () => {
  async function setupProject(url: string, ownerToken: string) {
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
  }

  it('creates claims and conflicts overlapping files held by others', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice-mac');
    const bob = await joinWorker(url, ownerToken, 'bob-mac');

    const claimA = await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: alice.token,
      body: { agentId: 'claude', worktree: '/wt/a', branch: 'feat/a', files: ['src'] },
    });
    expect(claimA.status).toBe(201);

    const conflict = await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: bob.token,
      body: { agentId: 'codex', worktree: '/wt/b', branch: 'feat/b', files: ['src/engine.ts'] },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe('CLAIM_CONFLICT');
    const conflicts = conflict.body.conflicts as Array<Record<string, unknown>>;
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0]?.nodeId).toBe(alice.nodeId);

    const free = await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: bob.token,
      body: { agentId: 'codex', files: ['docs/readme.md'] },
    });
    expect(free.status).toBe(201);
  });

  it('allows the same node+agent to re-claim overlapping files', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice-mac');
    const body = { agentId: 'claude', files: ['src/a.ts'] };
    expect(
      (
        await api(url, '/api/lan/projects/openclinxr/claims', {
          method: 'POST',
          token: alice.token,
          body,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(url, '/api/lan/projects/openclinxr/claims', {
          method: 'POST',
          token: alice.token,
          body,
        })
      ).status,
    ).toBe(201);
  });

  it('enforces expectedVersion CAS and ownership on patch/release', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice-mac');
    const bob = await joinWorker(url, ownerToken, 'bob-mac');
    const created = await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: alice.token,
      body: { agentId: 'claude', branch: 'feat/a', files: ['src/a.ts'] },
    });
    const claim = created.body.claim as Record<string, unknown>;
    const claimId = claim.id as string;
    expect(claim.version).toBe(1);

    const foreignPatch = await api(url, `/api/lan/projects/openclinxr/claims/${claimId}`, {
      method: 'PATCH',
      token: bob.token,
      body: { expectedVersion: 1, branch: 'feat/hijack' },
    });
    expect(foreignPatch.status).toBe(403);

    const stale = await api(url, `/api/lan/projects/openclinxr/claims/${claimId}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 42, branch: 'feat/a2' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('VERSION_CONFLICT');
    expect(stale.body.currentVersion).toBe(1);
    expect((stale.body.current as Record<string, unknown>).id).toBe(claimId);

    const patched = await api(url, `/api/lan/projects/openclinxr/claims/${claimId}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 1, branch: 'feat/a2' },
    });
    expect(patched.status).toBe(200);
    expect((patched.body.claim as Record<string, unknown>).version).toBe(2);
    expect((patched.body.claim as Record<string, unknown>).branch).toBe('feat/a2');

    const staleRelease = await api(url, `/api/lan/projects/openclinxr/claims/${claimId}`, {
      method: 'DELETE',
      token: alice.token,
      body: { expectedVersion: 1 },
    });
    expect(staleRelease.status).toBe(409);

    const released = await api(url, `/api/lan/projects/openclinxr/claims/${claimId}`, {
      method: 'DELETE',
      token: alice.token,
      body: { expectedVersion: 2 },
    });
    expect(released.status).toBe(200);

    // After release, Bob may claim the same files.
    const bobClaim = await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: bob.token,
      body: { agentId: 'codex', files: ['src/a.ts'] },
    });
    expect(bobClaim.status).toBe(201);
  });

  it('requires expectedVersion for claim mutations', async () => {
    const { url, ownerToken } = await startTestServer();
    await setupProject(url, ownerToken);
    const alice = await joinWorker(url, ownerToken, 'alice-mac');
    const created = await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: alice.token,
      body: { agentId: 'claude', files: ['src/a.ts'] },
    });
    const claimId = (created.body.claim as Record<string, unknown>).id as string;
    const result = await api(url, `/api/lan/projects/openclinxr/claims/${claimId}`, {
      method: 'PATCH',
      token: alice.token,
      body: { branch: 'no-version' },
    });
    expect(result.status).toBe(400);
  });
});

describe('tasks, updates, events, and heartbeat', () => {
  it('creates and patches tasks with optimistic concurrency', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'opencloudxr' },
    });
    const worker = await joinWorker(url, ownerToken);
    const created = await api(url, '/api/lan/projects/opencloudxr/tasks', {
      method: 'POST',
      // Only the owner may pre-assign a task; workers use claim endpoints.
      token: ownerToken,
      body: { title: 'Render pass', preferredAgent: 'claude', assignedNodeId: worker.nodeId },
    });
    expect(created.status).toBe(201);
    const task = created.body.task as Record<string, unknown>;
    expect(task.version).toBe(1);
    expect(task.preferredAgent).toBe('claude');
    const taskId = task.id as string;

    const stale = await api(url, `/api/lan/projects/opencloudxr/tasks/${taskId}`, {
      method: 'PATCH',
      token: worker.token,
      body: { expectedVersion: 7, status: 'done' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('VERSION_CONFLICT');
    expect(stale.body.currentVersion).toBe(1);

    const patched = await api(url, `/api/lan/projects/opencloudxr/tasks/${taskId}`, {
      method: 'PATCH',
      token: worker.token,
      body: {
        expectedVersion: 1,
        status: 'in_progress',
        assignedAgent: 'grok',
        resultSummary: 'Halfway there',
      },
    });
    expect(patched.status).toBe(200);
    const updated = patched.body.task as Record<string, unknown>;
    expect(updated.version).toBe(2);
    expect(updated.assignedAgent).toBe('grok');
    expect(updated.resultSummary).toBe('Halfway there');
  });

  it('appends monotonic updates and serves events since a seq cursor', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'intent-means' },
    });
    const worker = await joinWorker(url, ownerToken);
    const first = await api(url, '/api/lan/projects/intent-means/updates', {
      method: 'POST',
      token: worker.token,
      body: { kind: 'note', summary: 'first' },
    });
    expect(first.status).toBe(201);
    const firstSeq = (first.body.update as Record<string, unknown>).seq as number;
    const second = await api(url, '/api/lan/projects/intent-means/updates', {
      method: 'POST',
      token: worker.token,
      body: { kind: 'note', summary: 'second' },
    });
    const secondSeq = (second.body.update as Record<string, unknown>).seq as number;
    expect(secondSeq).toBeGreaterThan(firstSeq);

    const all = await api(url, '/api/lan/projects/intent-means/events?sinceSeq=0', {
      token: worker.token,
    });
    expect(all.status).toBe(200);
    expect(all.body.latestSeq).toBe(secondSeq);
    const tail = await api(url, `/api/lan/projects/intent-means/events?sinceSeq=${firstSeq}`, {
      token: worker.token,
    });
    const tailEvents = tail.body.events as Array<Record<string, unknown>>;
    expect(tailEvents).toHaveLength(1);
    expect(tailEvents[0]?.seq).toBe(secondSeq);
  });

  it('heartbeats update lastSeenAt/agents and reject secret payloads', async () => {
    const { url, ownerToken } = await startTestServer();
    const worker = await joinWorker(url, ownerToken);
    const beat = await api(url, `/api/lan/nodes/${worker.nodeId}/heartbeat`, {
      method: 'POST',
      token: worker.token,
      body: {
        agents: [
          {
            id: 'grok',
            displayName: 'Grok',
            installed: true,
            signedIn: true,
            authSource: 'local-subscription',
            binaryPath: '/opt/grok',
            version: '2.0.0',
            canDelegate: true,
          },
        ],
      },
    });
    expect(beat.status).toBe(200);
    expect(beat.body.ok).toBe(true);
    expect(typeof beat.body.serverTime).toBe('string');
    expect(beat.body.latestSeqByProject).toEqual({});

    const listing = await api(url, '/api/lan/nodes', { token: ownerToken });
    const nodes = listing.body.nodes as Array<Record<string, unknown>>;
    const firstAgents = (nodes[0]?.agents ?? []) as Array<Record<string, unknown>>;
    expect(firstAgents[0]?.id).toBe('grok');

    const leaky = await api(url, `/api/lan/nodes/${worker.nodeId}/heartbeat`, {
      method: 'POST',
      token: worker.token,
      body: { agents: [{ id: 'claude', password: 'x' }] },
    });
    expect(leaky.status).toBe(400);
    expect(leaky.body.error).toBe('SECRET_DETECTED');
  });

  it('accepts, persists, and returns optional heartbeat capacity, and rejects secret-bearing capacity', async () => {
    const { url, ownerToken } = await startTestServer();
    const worker = await joinWorker(url, ownerToken);
    const capacity: MachineCapacitySnapshot = {
      updatedAt: '2026-12-27T10:00:00.000Z',
      hostname: 'worker-host',
      cpuCount: 12,
      loadAvg1m: 1.25,
      freeMemMb: 4096,
      totalMemMb: 16384,
      diskFreeGb: 123.5,
      quiesced: false,
      activeSlots: 1,
      waitingJobs: 2,
      pools: [{ pool: 'heavy', size: 2, active: 1, waiting: 2 }],
    };

    // Backwards-compatible heartbeat without capacity.
    const plain = await api(url, `/api/lan/nodes/${worker.nodeId}/heartbeat`, {
      method: 'POST',
      token: worker.token,
      body: { agents: [] },
    });
    expect(plain.status).toBe(200);
    const plainNode = plain.body.node as Record<string, unknown>;
    expect('capacity' in plainNode).toBe(false);
    const beforeCapacity = await api(url, '/api/lan/nodes', { token: ownerToken });
    const beforeNodes = beforeCapacity.body.nodes as Array<Record<string, unknown>>;
    expect('capacity' in (beforeNodes[0] ?? {})).toBe(false);

    // Heartbeat with capacity persists it on the node and returns it.
    const withCapacity = await api(url, `/api/lan/nodes/${worker.nodeId}/heartbeat`, {
      method: 'POST',
      token: worker.token,
      body: { agents: [], capacity },
    });
    expect(withCapacity.status).toBe(200);
    expect((withCapacity.body.node as Record<string, unknown>).capacity).toEqual(capacity);

    const listing = await api(url, '/api/lan/nodes', { token: ownerToken });
    const listed = (listing.body.nodes as Array<Record<string, unknown>>)[0];
    expect(listed?.capacity).toEqual(capacity);

    // LanTeamClient.heartbeat supports an optional capacity (options form).
    const client = new LanTeamClient({
      serverUrl: url,
      token: worker.token,
      nodeId: worker.nodeId,
      role: 'agent-worker',
    });
    const viaOptions = await client.heartbeat([], {
      capacity: { ...capacity, cpuCount: 8, activeSlots: 0 },
    });
    expect(viaOptions.node?.capacity?.cpuCount).toBe(8);
    expect(viaOptions.node?.capacity?.activeSlots).toBe(0);

    // The wrapper-input form carries capacity too.
    const viaInput = await client.heartbeat({
      agents: [],
      capacity: { ...capacity, cpuCount: 6, waitingJobs: 5 },
    });
    expect(viaInput.node?.capacity?.cpuCount).toBe(6);
    expect(viaInput.node?.capacity?.waitingJobs).toBe(5);

    // Omitting capacity on a later heartbeat is accepted and keeps the
    // last reported snapshot instead of erasing it.
    const plainAgain = await client.heartbeat([]);
    expect(plainAgain.ok).toBe(true);
    const afterPlain = await api(url, '/api/lan/nodes', { token: ownerToken });
    const retained = (afterPlain.body.nodes as Array<Record<string, unknown>>)[0];
    expect((retained?.capacity as Record<string, unknown> | undefined)?.cpuCount).toBe(6);

    // Secret-bearing strings anywhere in capacity are rejected before
    // any field is persisted, leaving the previous snapshot intact.
    const leaky = await api(url, `/api/lan/nodes/${worker.nodeId}/heartbeat`, {
      method: 'POST',
      token: worker.token,
      body: {
        agents: [],
        capacity: { ...capacity, hostname: 'worker-host password=hunter2' },
      },
    });
    expect(leaky.status).toBe(400);
    expect(leaky.body.error).toBe('SECRET_DETECTED');

    const leakyPool = await api(url, `/api/lan/nodes/${worker.nodeId}/heartbeat`, {
      method: 'POST',
      token: worker.token,
      body: {
        agents: [],
        capacity: {
          ...capacity,
          pools: [{ pool: 'ghp_exampletokenvalue', size: 1, active: 0, waiting: 0 }],
        },
      },
    });
    expect(leakyPool.status).toBe(400);
    expect(leakyPool.body.error).toBe('SECRET_DETECTED');

    const afterLeaky = await api(url, '/api/lan/nodes', { token: ownerToken });
    const unchanged = (afterLeaky.body.nodes as Array<Record<string, unknown>>)[0];
    expect((unchanged?.capacity as Record<string, unknown> | undefined)?.cpuCount).toBe(6);
  });

  it('rejects oversized request bodies with 413', async () => {
    const { url, ownerToken } = await startTestServer({ maxBodyBytes: 128 });
    const result = await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr', name: 'x'.repeat(500) },
    });
    expect(result.status).toBe(413);
  });
});

describe('durable restart', () => {
  it('restores projects, intents, claims, tasks, nodes, events, and seq after restart', async () => {
    const dataDir = makeDataDir();
    const first = await startTestServer({ dataDir });
    const { url, ownerToken } = first;
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr', name: 'OpenClinXR' },
    });
    await api(url, '/api/lan/projects/openclinxr/intents', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Durable intent', content: 'survive restart' },
    });
    const worker = await joinWorker(url, ownerToken, 'durable-mac');
    await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: worker.token,
      body: { agentId: 'claude', branch: 'feat/durable', files: ['src/durable.ts'] },
    });
    const taskResult = await api(url, '/api/lan/projects/openclinxr/tasks', {
      method: 'POST',
      token: worker.token,
      body: { title: 'Durable task', preferredAgent: 'opencode' },
    });
    const update = await api(url, '/api/lan/projects/openclinxr/updates', {
      method: 'POST',
      token: worker.token,
      body: { kind: 'note', summary: 'before restart' },
    });
    const seqBefore = (update.body.update as Record<string, unknown>).seq as number;
    expect((taskResult.body.task as Record<string, unknown>).title).toBe('Durable task');

    await first.server.close();

    const second = await startTestServer({ dataDir });
    const url2 = second.url;
    expect(second.ownerToken).toBe(ownerToken);

    const projects = await api(url2, '/api/lan/projects', { token: ownerToken });
    expect((projects.body.projects as Array<Record<string, unknown>>).map((p) => p.id)).toEqual([
      'openclinxr',
    ]);

    const intent = await api(url2, '/api/lan/projects/openclinxr/intent', { token: ownerToken });
    expect((intent.body.intent as Record<string, unknown>).title).toBe('Durable intent');

    const claims = await api(url2, '/api/lan/projects/openclinxr/claims', { token: worker.token });
    expect(claims.status).toBe(200);
    expect((claims.body.claims as unknown[]).length).toBe(1);

    const tasks = await api(url2, '/api/lan/projects/opencloudxr/tasks', { token: worker.token });
    expect(tasks.status).toBe(404);

    const taskList = await api(url2, '/api/lan/projects/openclinxr/tasks', { token: worker.token });
    expect((taskList.body.tasks as Array<Record<string, unknown>>)[0]?.title).toBe('Durable task');

    const nodes = await api(url2, '/api/lan/nodes', { token: ownerToken });
    expect((nodes.body.nodes as unknown[]).length).toBe(1);

    const events = await api(url2, '/api/lan/projects/openclinxr/events?sinceSeq=0', {
      token: worker.token,
    });
    expect(events.body.latestSeq).toBe(seqBefore);

    const afterUpdate = await api(url2, '/api/lan/projects/openclinxr/updates', {
      method: 'POST',
      token: worker.token,
      body: { kind: 'note', summary: 'after restart' },
    });
    expect((afterUpdate.body.update as Record<string, unknown>).seq).toBeGreaterThan(seqBefore);

    const ndjson = readFileSync(path.join(dataDir, 'lan-events.ndjson'), 'utf8');
    expect(ndjson).toContain('before restart');
    expect(ndjson).toContain('after restart');
  });
});

describe('LanTeamClient', () => {
  it('accepts positional (serverUrl, token, nodeId) construction', () => {
    const client = new LanTeamClient('http://127.0.0.1:4321/', 'im_lan_tok', 'node_1');
    expect(client.serverUrl).toBe('http://127.0.0.1:4321');
    expect(client.token).toBe('im_lan_tok');
    expect(client.nodeId).toBe('node_1');
  });

  it('exposes create/start aliases for the server factories', () => {
    expect(typeof createLanServer).toBe('function');
    expect(typeof startLanServer).toBe('function');
  });

  it('retries network failures with exponential backoff and jitter', async () => {
    const delays: number[] = [];
    let calls = 0;
    const client = new LanTeamClient({
      serverUrl: 'http://127.0.0.1:9',
      token: 'im_lan_test',
      nodeId: 'node_test',
      maxRetries: 3,
      baseDelayMs: 100,
      random: () => 0,
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetchFn: async () => {
        calls += 1;
        if (calls < 3) {
          const error = new Error('connect ECONNREFUSED') as Error & { code?: string };
          error.code = 'ECONNREFUSED';
          throw error;
        }
        return new Response(JSON.stringify({ projects: [{ id: 'p1' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const projects = await client.listProjects();
    expect(projects).toEqual([{ id: 'p1' }]);
    expect(calls).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it('retries 503 responses but not 4xx responses', async () => {
    let calls503 = 0;
    const retrying = new LanTeamClient({
      serverUrl: 'http://127.0.0.1:9',
      token: 't',
      maxRetries: 2,
      baseDelayMs: 1,
      sleep: async () => undefined,
      random: () => 0,
      fetchFn: async () => {
        calls503 += 1;
        if (calls503 === 1) {
          return new Response(JSON.stringify({ error: 'UNAVAILABLE' }), { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    await expect(retrying.request('/health')).resolves.toEqual({ ok: true });
    expect(calls503).toBe(2);

    let calls401 = 0;
    const failing = new LanTeamClient({
      serverUrl: 'http://127.0.0.1:9',
      token: 't',
      maxRetries: 3,
      baseDelayMs: 1,
      sleep: async () => undefined,
      fetchFn: async () => {
        calls401 += 1;
        return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 });
      },
    });
    await expect(failing.listProjects()).rejects.toBeInstanceOf(LanTeamError);
    expect(calls401).toBe(1);
  });

  it('joins via pairing code and then works end-to-end (claims, tasks, updates, poll)', async () => {
    const { url, ownerToken } = await startTestServer();
    const owner = new LanTeamClient({
      serverUrl: url,
      token: ownerToken,
      nodeId: 'owner',
      role: 'owner',
    });
    const project = await owner.createProject({ id: 'openclinxr', name: 'OpenClinXR' });
    expect(project.id).toBe('openclinxr');

    const pairing = await createPairing(url, ownerToken);
    const report: AgentDiscoveryReport = {
      detectedAt: '2026-12-27T00:00:00.000Z',
      hostname: 'worker-host',
      platform: 'darwin',
      arch: 'arm64',
      agents: [
        {
          id: 'claude',
          displayName: 'Claude',
          installed: true,
          signedIn: true,
          authSource: 'local-subscription',
          binaryPath: '/opt/claude',
          version: '1.0.0',
          canDelegate: true,
        },
      ],
    };
    const joined = await LanTeamClient.join({
      serverUrl: url,
      code: pairing.code as string,
      nodeName: 'joined-mac',
      report,
    });
    // Direct-client usage and destructured usage both work.
    expect(joined.nodeId).toBeDefined();
    expect(joined.credentials.token).toMatch(/^im_lan_/);
    expect(joined.client).toBe(joined);
    expect(joined.credentials.nodeId).toBe(joined.nodeId);

    const client = joined.client;
    const claim = await client.claim('openclinxr', {
      agentId: 'claude',
      branch: 'feat/join',
      files: ['src/joined.ts'],
    });
    expect(claim.version).toBe(1);

    await expect(
      client.updateClaim('openclinxr', claim.id, { expectedVersion: 99, branch: 'feat/stale' }),
    ).rejects.toMatchObject({ status: 409 });

    const updated = await client.updateClaim('openclinxr', claim.id, {
      expectedVersion: 1,
      branch: 'feat/join-2',
    });
    expect(updated.version).toBe(2);

    const task = await client.createTask('openclinxr', {
      title: 'Joined task',
      preferredAgent: 'codex',
    });
    const patchedTask = await client.updateTask('openclinxr', task.id, {
      expectedVersion: 1,
      status: 'done',
      resultSummary: 'Finished',
    });
    expect(patchedTask.status).toBe('done');

    const proposal = await client.proposeIntent('openclinxr', {
      title: 'Worker idea',
      agentId: 'claude',
    });
    expect(proposal.status).toBe('pending_human_approval');

    const heartbeat = await client.heartbeat(report.agents);
    expect(heartbeat.ok).toBe(true);
    expect(heartbeat.latestSeqByProject.openclinxr).toBeDefined();

    const nodes = await client.listNodes();
    expect(nodes.map((node) => node.nodeId)).toContain(joined.nodeId);

    const update = await client.publishUpdate('openclinxr', {
      kind: 'note',
      summary: 'client update',
    });
    expect(typeof update.seq).toBe('number');

    const firstPoll = await client.pollEvents('openclinxr');
    expect(firstPoll.events.length).toBeGreaterThan(0);
    expect(firstPoll.latestSeq).toBeGreaterThanOrEqual(update.seq);
    const cursorAfterFirst = client.sinceSeqFor('openclinxr');
    expect(cursorAfterFirst).toBe(firstPoll.latestSeq);

    const secondPoll = await client.pollEvents('openclinxr');
    expect(secondPoll.events).toEqual([]);

    const released = await client.releaseClaim('openclinxr', claim.id, updated.version);
    expect(released.status).toBe('released');

    const projects = await client.listProjects();
    expect(projects.map((entry) => entry.id)).toContain('openclinxr');
  });

  it('resyncs missed events after a server restart via pollEvents cursor', async () => {
    const dataDir = makeDataDir();
    const first = await startTestServer({ dataDir });
    const owner = new LanTeamClient({
      serverUrl: first.url,
      token: first.ownerToken,
      nodeId: 'owner',
      role: 'owner',
    });
    await owner.createProject({ id: 'intent-means' });
    const worker = await joinWorker(first.url, first.ownerToken, 'resync-mac');
    const client = new LanTeamClient({
      serverUrl: first.url,
      token: worker.token,
      nodeId: worker.nodeId,
      role: 'agent-worker',
    });
    await client.publishUpdate('intent-means', { summary: 'before restart' });
    const pollBefore = await client.pollEvents('intent-means');
    expect(pollBefore.events.length).toBeGreaterThan(0);
    const cursorBefore = client.sinceSeqFor('intent-means');

    await first.server.close();
    const second = await startTestServer({ dataDir });

    // Publish while the original client still points at the old URL would
    // fail; point it at the restarted server like a real reconnect would.
    const reconnected = new LanTeamClient({
      serverUrl: second.url,
      token: worker.token,
      nodeId: worker.nodeId,
      role: 'agent-worker',
    });
    reconnected.setCursor('intent-means', cursorBefore);
    const owner2 = new LanTeamClient({
      serverUrl: second.url,
      token: second.ownerToken,
      nodeId: 'owner',
      role: 'owner',
    });
    await owner2.publishUpdate('intent-means', { summary: 'after restart' });

    const pollAfter = await reconnected.pollEvents('intent-means');
    expect(pollAfter.events.map((event) => event.summary)).toContain('after restart');
    expect(pollAfter.events.map((event) => event.seq)).not.toContain(pollBefore.events[0]?.seq);

    // A fresh client with no cursor resyncs the full durable history.
    const fresh = new LanTeamClient({
      serverUrl: second.url,
      token: worker.token,
      nodeId: worker.nodeId,
      role: 'agent-worker',
    });
    const full = await fresh.pollEvents('intent-means');
    const summaries = full.events.map((event) => event.summary ?? '');
    expect(full.events.length).toBeGreaterThan(1);
    expect(summaries.join(' ')).toContain('before restart');
  });
});

describe('security regressions', () => {
  it('rejects deeply nested JSON with 400 and does not poison subsequent writes', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i += 1) {
      deep = { next: deep };
    }
    const rejected = await api(url, '/api/lan/projects/openclinxr/updates', {
      method: 'POST',
      token: ownerToken,
      body: { kind: 'note', summary: 'too deep', payload: deep },
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe('BAD_REQUEST');
    expect(rejected.body.message).toBe('JSON nesting depth exceeds limit');

    const after = await api(url, '/api/lan/projects/openclinxr/updates', {
      method: 'POST',
      token: ownerToken,
      body: { kind: 'note', summary: 'shallow ok' },
    });
    expect(after.status).toBe(201);
  });

  it('keeps a revoked worker token revoked (401) across a full server restart', async () => {
    const dataDir = makeDataDir();
    const first = await startTestServer({ dataDir });
    const worker = await joinWorker(first.url, first.ownerToken, 'revoked-mac');
    const revoke = await api(first.url, `/api/lan/nodes/${worker.nodeId}`, {
      method: 'DELETE',
      token: first.ownerToken,
    });
    expect(revoke.status).toBe(200);
    expect((await api(first.url, '/api/lan/projects', { token: worker.token })).status).toBe(401);

    await first.server.close();
    const second = await startTestServer({ dataDir });
    expect((await api(second.url, '/api/lan/projects', { token: worker.token })).status).toBe(401);
    expect((await api(second.url, '/api/lan/projects', { token: second.ownerToken })).status).toBe(
      200,
    );
    const nodes = await api(second.url, '/api/lan/nodes', { token: second.ownerToken });
    const revoked = (nodes.body.nodes as Array<Record<string, unknown>>).find(
      (node) => node.nodeId === worker.nodeId,
    );
    expect(revoked?.revoked).toBe(true);
  });

  it('worker intent-proposal ignores client-supplied id and approvedBy', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'intent-means' },
    });
    const worker = await joinWorker(url, ownerToken);
    const result = await api(url, '/api/lan/projects/intent-means/intent-proposals', {
      method: 'POST',
      token: worker.token,
      body: {
        id: 'proposal_forgedid0000',
        approvedBy: 'owner',
        status: 'approved',
        proposedBy: 'owner',
        nodeId: 'owner',
        title: 'Forged approval attempt',
        rationale: 'Because reasons',
        agentId: 'claude',
        extraField: 'smuggled',
      },
    });
    expect(result.status).toBe(201);
    const proposal = result.body.proposal as Record<string, unknown>;
    expect(proposal.id).not.toBe('proposal_forgedid0000');
    expect(proposal.id).toMatch(/^proposal_[0-9a-f]{24}$/);
    expect(proposal.status).toBe('pending_human_approval');
    expect(proposal.approvedBy).toBeUndefined();
    expect(proposal.extraField).toBeUndefined();
    expect(proposal.proposedBy).toBe(worker.nodeId);
    expect(proposal.nodeId).toBe(worker.nodeId);
    expect(proposal.title).toBe('Forged approval attempt');
    expect(proposal.rationale).toBe('Because reasons');

    const listing = await api(url, '/api/lan/projects/intent-means/intent-proposals', {
      token: ownerToken,
    });
    const stored = (listing.body.proposals as Array<Record<string, unknown>>)[0] ?? {};
    expect(stored.id).toBe(proposal.id);
    expect(stored.approvedBy).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('proposal_forgedid0000');
  });

  it("worker update with reserved kind 'intent_updated' returns 400", async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    const worker = await joinWorker(url, ownerToken);
    for (const kind of ['intent_updated', 'claim_created', 'task_updated', 'project_created']) {
      const spoof = await api(url, '/api/lan/projects/openclinxr/updates', {
        method: 'POST',
        token: worker.token,
        body: { kind, summary: 'spoofed server event' },
      });
      expect(spoof.status).toBe(400);
    }
    const ok = await api(url, '/api/lan/projects/openclinxr/updates', {
      method: 'POST',
      token: worker.token,
      body: { kind: 'note', summary: 'ordinary update' },
    });
    expect(ok.status).toBe(201);
  });

  it('assertNoSecretsInReport allows desk-mac/task-runner, rejects real sk- tokens, fails closed on circular', () => {
    expect(() =>
      assertNoSecretsInReport({ hostname: 'desk-mac', nodeName: 'task-runner', agents: [] }),
    ).not.toThrow();
    const realToken = `sk-${'Ab1_'.repeat(6)}`;
    expect(() => assertNoSecretsInReport({ value: realToken })).toThrow(/forbidden secret pattern/);
    expect(() => assertNoSecretsInReport({ nodeName: realToken })).toThrow(
      /forbidden secret pattern/,
    );
    expect(() => assertNoSecretsInReport({ hostname: realToken })).toThrow(
      /forbidden secret pattern/,
    );
    expect(() => assertNoSecretsInReport({ platform: realToken })).toThrow(
      /forbidden secret pattern/,
    );
    expect(() => assertNoSecretsInReport({ arch: realToken })).toThrow(/forbidden secret pattern/);
    const circular: Record<string, unknown> = { hostname: 'desk-mac' };
    circular.self = circular;
    expect(() => assertNoSecretsInReport(circular)).toThrow(/forbidden secret pattern/);
  });

  it('rejects patching a released claim with 409 and rechecks claim file conflicts on patch', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    const alice = await joinWorker(url, ownerToken, 'alice-mac');
    const bob = await joinWorker(url, ownerToken, 'bob-mac');
    const claimA = await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: alice.token,
      body: { agentId: 'claude', files: ['src/a.ts'] },
    });
    const claimAId = (claimA.body.claim as Record<string, unknown>).id as string;
    await api(url, '/api/lan/projects/openclinxr/claims', {
      method: 'POST',
      token: bob.token,
      body: { agentId: 'codex', files: ['src/b.ts'] },
    });

    const conflictingPatch = await api(url, `/api/lan/projects/openclinxr/claims/${claimAId}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: 1, files: ['src/b.ts'] },
    });
    expect(conflictingPatch.status).toBe(409);
    expect(conflictingPatch.body.error).toBe('CLAIM_CONFLICT');

    const released = await api(url, `/api/lan/projects/openclinxr/claims/${claimAId}`, {
      method: 'DELETE',
      token: alice.token,
      body: { expectedVersion: 1 },
    });
    expect(released.status).toBe(200);
    const releasedVersion = (released.body.claim as Record<string, unknown>).version as number;
    const patchReleased = await api(url, `/api/lan/projects/openclinxr/claims/${claimAId}`, {
      method: 'PATCH',
      token: alice.token,
      body: { expectedVersion: releasedVersion, branch: 'feat/zombie' },
    });
    expect(patchReleased.status).toBe(409);
  });

  it('enforces the bind guard inside listen(port, host)', async () => {
    const dataDir = makeDataDir();
    const server = createLanTeamServer({ dataDir, host: '127.0.0.1', port: 0 });
    servers.push(server);
    await expect(server.listen(0, '8.8.8.8')).rejects.toThrow(/non-private/);
    await expect(server.listen(0, 'fc-public.example.com')).rejects.toThrow(/non-private/);
    await expect(server.listen(0, '192.168.1.50')).rejects.toThrow(/allowLan/);
    await expect(
      startLanTeamServer({ dataDir: makeDataDir(), host: '8.8.8.8', port: 0, allowLan: true }),
    ).rejects.toThrow(/non-private/);
  });

  it('tightens dataDir/state/events permissions at startup and on write', async () => {
    const dataDir = makeDataDir();
    const first = await startTestServer({ dataDir });
    await api(first.url, '/api/lan/projects', {
      method: 'POST',
      token: first.ownerToken,
      body: { id: 'openclinxr' },
    });
    await first.server.close();
    chmodSync(dataDir, 0o755);
    chmodSync(path.join(dataDir, 'lan-state.json'), 0o644);
    chmodSync(path.join(dataDir, 'lan-events.ndjson'), 0o644);

    const second = await startTestServer({ dataDir });
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dataDir, 'lan-state.json')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(dataDir, 'lan-events.ndjson')).mode & 0o777).toBe(0o600);

    await api(second.url, '/api/lan/projects/openclinxr/updates', {
      method: 'POST',
      token: second.ownerToken,
      body: { kind: 'note', summary: 'mode check' },
    });
    expect(statSync(path.join(dataDir, 'lan-state.json')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(dataDir, 'lan-events.ndjson')).mode & 0o777).toBe(0o600);
  });

  it('rolls back in-memory state and returns a generic 500 when persist fails', async () => {
    const dataDir = makeDataDir();
    const { url, ownerToken } = await startTestServer({ dataDir });
    chmodSync(dataDir, 0o500);
    let failed: ApiResult;
    try {
      failed = await api(url, '/api/lan/projects', {
        method: 'POST',
        token: ownerToken,
        body: { id: 'rollback-proj' },
      });
    } finally {
      chmodSync(dataDir, 0o700);
    }
    expect(failed.status).toBe(500);
    expect(failed.body.message).toBe('Internal server error');
    expect(JSON.stringify(failed.body)).not.toContain(dataDir);

    // The failed mutation was rolled back, so the same create succeeds
    // now instead of colliding with a poisoned in-memory project.
    const retry = await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'rollback-proj' },
    });
    expect(retry.status).toBe(201);
  });

  it('tightens an existing 0644 owner-token.txt to 0600 on startup', async () => {
    const dataDir = makeDataDir();
    const first = await startTestServer({ dataDir });
    await first.server.close();
    const tokenPath = path.join(dataDir, 'owner-token.txt');
    chmodSync(tokenPath, 0o644);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o644);

    await startTestServer({ dataDir });
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
  });

  it('held-open exchange finishing with bad JSON cannot roll back intent, revocation, or pairing redemption', async () => {
    const dataDir = makeDataDir();
    const first = await startTestServer({ dataDir });
    const { url, ownerToken } = first;
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    const worker = await joinWorker(url, ownerToken, 'rollback-mac');
    const secondPairing = await createPairing(url, ownerToken);

    const held = openHeldRequest(
      url,
      '/api/lan/pair/exchange',
      { 'content-type': 'application/json' },
      '{"code":',
    );
    let heldResult: HeldResponse | undefined;
    try {
      // Let the held request reach the server and start awaiting its body.
      await sleepMs(100);

      const intentWrite = await api(url, '/api/lan/projects/openclinxr/intents', {
        method: 'POST',
        token: ownerToken,
        body: { title: 'Preserved intent', content: 'must survive the held request' },
      });
      expect(intentWrite.status).toBe(201);

      const revoke = await api(url, `/api/lan/nodes/${worker.nodeId}`, {
        method: 'DELETE',
        token: ownerToken,
      });
      expect(revoke.status).toBe(200);
      expect((await api(url, '/api/lan/projects', { token: worker.token })).status).toBe(401);

      // Legitimate single-use redemption while the bad request is held open.
      const exchange = await api(url, '/api/lan/pair/exchange', {
        method: 'POST',
        body: {
          code: secondPairing.code,
          nodeName: 'legit-mac',
          hostname: 'legit-host',
          platform: 'darwin',
          arch: 'arm64',
          agents: [],
        },
      });
      expect(exchange.status).toBe(201);
      const legitToken = exchange.body.token as string;

      // Only now does the held (unauthenticated) request finish — with
      // invalid JSON. It must not undo anything committed meanwhile.
      heldResult = await held.complete('this is not json');
      expect(heldResult.status).toBe(400);

      const intent = await api(url, '/api/lan/projects/openclinxr/intent', {
        token: ownerToken,
      });
      expect(intent.status).toBe(200);
      expect((intent.body.intent as Record<string, unknown>).title).toBe('Preserved intent');
      expect((await api(url, '/api/lan/projects', { token: worker.token })).status).toBe(401);
      expect((await api(url, '/api/lan/projects', { token: legitToken })).status).toBe(200);

      const reuse = await api(url, '/api/lan/pair/exchange', {
        method: 'POST',
        body: {
          code: secondPairing.code,
          nodeName: 'legit-mac',
          hostname: 'legit-host',
          platform: 'darwin',
          arch: 'arm64',
          agents: [],
        },
      });
      expect(reuse.status).toBe(410);

      await first.server.close();
      const second = await startTestServer({ dataDir });
      const intentAfter = await api(second.url, '/api/lan/projects/openclinxr/intent', {
        token: second.ownerToken,
      });
      expect((intentAfter.body.intent as Record<string, unknown>).title).toBe('Preserved intent');
      expect((await api(second.url, '/api/lan/projects', { token: worker.token })).status).toBe(
        401,
      );
      expect((await api(second.url, '/api/lan/projects', { token: legitToken })).status).toBe(200);
      const reuseAfter = await api(second.url, '/api/lan/pair/exchange', {
        method: 'POST',
        body: {
          code: secondPairing.code,
          nodeName: 'legit-mac',
          hostname: 'legit-host',
          platform: 'darwin',
          arch: 'arm64',
          agents: [],
        },
      });
      expect(reuseAfter.status).toBe(410);
    } finally {
      if (heldResult === undefined) {
        await held.complete('').catch(() => undefined);
      }
    }
  });

  it('rejects a request whose headers arrive before revocation but whose body completes after it', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    const worker = await joinWorker(url, ownerToken, 'late-mac');

    const held = openHeldRequest(
      url,
      '/api/lan/projects/openclinxr/updates',
      {
        authorization: `Bearer ${worker.token}`,
        'content-type': 'application/json',
      },
      '{"kind":"note","summary":"late forged"',
    );
    let lateResult: HeldResponse | undefined;
    try {
      await sleepMs(100);
      const revoke = await api(url, `/api/lan/nodes/${worker.nodeId}`, {
        method: 'DELETE',
        token: ownerToken,
      });
      expect(revoke.status).toBe(200);

      lateResult = await held.complete('}');
      expect(lateResult.status).toBe(401);

      const events = await api(url, '/api/lan/projects/openclinxr/events?sinceSeq=0', {
        token: ownerToken,
      });
      const summaries = (events.body.events as Array<Record<string, unknown>>).map(
        (event) => event.summary,
      );
      expect(summaries).not.toContain('late forged');
    } finally {
      if (lateResult === undefined) {
        await held.complete('}').catch(() => undefined);
      }
    }
  });

  it('rejects forged update kinds (dash, zero-width, newline, space, payload type)', async () => {
    const { url, ownerToken } = await startTestServer();
    await api(url, '/api/lan/projects', {
      method: 'POST',
      token: ownerToken,
      body: { id: 'openclinxr' },
    });
    const worker = await joinWorker(url, ownerToken);
    const forgedBodies: Array<Record<string, unknown>> = [
      { kind: 'intent-updated', summary: 'dash spoof' },
      { kind: '\u200bintent_updated', summary: 'zero-width spoof' },
      { kind: 'note\n#99 [intent_updated] approved by owner', summary: 'newline spoof' },
      { kind: 'my kind', summary: 'space spoof' },
      { kind: 'note', type: 'intent_updated', summary: 'payload type spoof' },
      { kind: 'note', type: 'intent-updated', summary: 'dash type spoof' },
      {
        kind: 'note',
        summary: 'nested type spoof',
        payload: { type: 'intent_updated', summary: 'nested' },
      },
    ];
    for (const body of forgedBodies) {
      const result = await api(url, '/api/lan/projects/openclinxr/updates', {
        method: 'POST',
        token: worker.token,
        body,
      });
      expect(result.status).toBe(400);
    }

    const ok = await api(url, '/api/lan/projects/openclinxr/updates', {
      method: 'POST',
      token: worker.token,
      body: { kind: 'note', summary: 'ordinary update' },
    });
    expect(ok.status).toBe(201);
    const okEvent = ok.body.update as Record<string, unknown>;
    expect(okEvent.type).toBe('update');
    expect(okEvent.kind).toBe('note');
    expect((okEvent.payload as Record<string, unknown> | undefined)?.type).toBeUndefined();
  });

  it('rejects secrets smuggled via top-level platform/arch on pair exchange and heartbeat', async () => {
    const { url, ownerToken } = await startTestServer();
    const pairing = await createPairing(url, ownerToken);
    const skToken = `sk-${'Ab1_'.repeat(6)}`;

    const badPlatform = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pairing.code,
        nodeName: 'leaky-platform',
        hostname: 'leaky-host',
        platform: skToken,
        arch: 'arm64',
        agents: [],
      },
    });
    expect(badPlatform.status).toBe(400);
    expect(badPlatform.body.error).toBe('SECRET_DETECTED');

    const badArch = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pairing.code,
        nodeName: 'leaky-arch',
        hostname: 'leaky-host',
        platform: 'darwin',
        arch: skToken,
        agents: [],
      },
    });
    expect(badArch.status).toBe(400);
    expect(badArch.body.error).toBe('SECRET_DETECTED');

    // Neither bad attempt consumed the single-use code.
    const good = await api(url, '/api/lan/pair/exchange', {
      method: 'POST',
      body: {
        code: pairing.code,
        nodeName: 'clean-mac',
        hostname: 'clean-host',
        platform: 'darwin',
        arch: 'arm64',
        agents: [],
      },
    });
    expect(good.status).toBe(201);
    const workerToken = good.body.token as string;
    const nodeId = good.body.nodeId as string;

    const badBeatPlatform = await api(url, `/api/lan/nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      token: workerToken,
      body: { agents: [], platform: skToken },
    });
    expect(badBeatPlatform.status).toBe(400);
    expect(badBeatPlatform.body.error).toBe('SECRET_DETECTED');

    const badBeatArch = await api(url, `/api/lan/nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      token: workerToken,
      body: { agents: [], arch: skToken },
    });
    expect(badBeatArch.status).toBe(400);
    expect(badBeatArch.body.error).toBe('SECRET_DETECTED');

    const newlinePlatform = await api(url, `/api/lan/nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      token: workerToken,
      body: { agents: [], platform: 'darwin\nforged' },
    });
    expect(newlinePlatform.status).toBe(400);

    const goodBeat = await api(url, `/api/lan/nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      token: workerToken,
      body: { agents: [], platform: 'darwin', arch: 'arm64' },
    });
    expect(goodBeat.status).toBe(200);
  });
});

describe('auto-generated TLS and certificate pinning', () => {
  it('generates key/cert with 0o600, tightens existing 0644 files on startup, and reuses the fingerprint', async () => {
    const dataDir = makeDataDir();
    const first = await startTestServer({ dataDir, tls: true });
    const keyPath = path.join(dataDir, 'lan-tls.key');
    const certPath = path.join(dataDir, 'lan-tls.crt');
    expect(existsSync(keyPath)).toBe(true);
    expect(existsSync(certPath)).toBe(true);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(certPath).mode & 0o777).toBe(0o600);
    expect(first.server.protocol).toBe('https');
    expect(first.url.startsWith('https://127.0.0.1:')).toBe(true);
    const fingerprint = first.server.tlsFingerprint;
    expect(fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    const certPem = readFileSync(certPath, 'utf8');
    expect(computeCertFingerprintSha256(certPem)).toBe(fingerprint);
    // DER input hashes to the same fingerprint as PEM input.
    expect(computeCertFingerprintSha256(new X509Certificate(certPem).raw)).toBe(fingerprint);
    expect(first.server.tlsCertPem).toBe(certPem);
    // Compact base64url DER round-trips back to a real X.509 PEM carrying
    // the same fingerprint.
    const encoded = encodeCertDerBase64Url(certPem);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encoded.length).toBeGreaterThan(300);
    expect(encoded.length).toBeLessThan(900);
    const decodedPem = decodeCertDerBase64Url(encoded);
    expect(decodedPem).toContain('BEGIN CERTIFICATE');
    expect(computeCertFingerprintSha256(decodedPem)).toBe(fingerprint);
    expect(new X509Certificate(decodedPem).fingerprint256).toBe(
      new X509Certificate(certPem).fingerprint256,
    );
    expect(encodeCertDerBase64Url(decodedPem)).toBe(encoded);
    expect(() => decodeCertDerBase64Url('not-a-certificate')).toThrow(/Invalid TLS certificate/);
    expect(() => encodeCertDerBase64Url('not-a-certificate')).toThrow(/Invalid TLS certificate/);

    // The exported helper tightens loosened files and reuses the cert.
    chmodSync(keyPath, 0o644);
    chmodSync(certPath, 0o644);
    const ensured = ensureLanTlsCertificate(dataDir);
    expect(ensured.fingerprint).toBe(fingerprint);
    expect(ensured.tlsFingerprint).toBe(fingerprint);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(certPath).mode & 0o777).toBe(0o600);

    // A fresh server boot on the same dataDir also tightens 0644 files and
    // reuses the same certificate/fingerprint (no regeneration).
    await first.server.close();
    chmodSync(keyPath, 0o644);
    chmodSync(certPath, 0o644);
    const second = await startTestServer({ dataDir, tls: true });
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(certPath).mode & 0o777).toBe(0o600);
    expect(second.server.tlsFingerprint).toBe(fingerprint);
  });

  it('ensureLanTlsCertificate creates a fresh 0o600 EC cert and sanitizes SAN hosts', () => {
    const dataDir = makeDataDir();
    const generated = ensureLanTlsCertificate(dataDir, [
      '192.168.1.42',
      'bad;rm -rf /',
      'evil/$(touch pwned).example.com',
      'valid-host.example.com',
    ]);
    expect(generated.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(generated.cert).toContain('BEGIN CERTIFICATE');
    expect(generated.key).toContain('BEGIN PRIVATE KEY');
    expect(statSync(generated.keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(generated.certPath).mode & 0o777).toBe(0o600);
    // SAN text must not contain the hostile fragments (they are dropped,
    // and OpenSSL is invoked via argv so nothing was ever shell-interpreted).
    const sanText = new X509Certificate(generated.cert).subjectAltName;
    expect(sanText).toContain('127.0.0.1');
    expect(sanText).not.toContain('rm -rf');
    expect(sanText).not.toContain('pwned');
  });

  it('normalizes fingerprints (sha256: prefix, colons, uppercase) and rejects malformed pins', () => {
    const hex = 'ab'.repeat(32);
    expect(normalizeCertFingerprintSha256(`sha256:${hex}`)).toBe(`sha256:${hex}`);
    expect(normalizeCertFingerprintSha256(hex.toUpperCase())).toBe(`sha256:${hex}`);
    expect(normalizeCertFingerprintSha256(`SHA256:${hex.match(/.{2}/g)?.join(':')}`)).toBe(
      `sha256:${hex}`,
    );
    expect(() => normalizeCertFingerprintSha256('sha256:not-hex')).toThrow(
      /Invalid TLS certificate fingerprint/,
    );
    expect(() => createPinnedHttpsAgent('sha256:1234')).toThrow(
      /Invalid TLS certificate fingerprint/,
    );
    // A fingerprint alone is no longer sufficient to pin a self-signed
    // certificate: the exact certificate must be supplied.
    expect(() => createPinnedHttpsAgent(`sha256:${hex}`)).toThrow(
      /requires the pinned TLS certificate/,
    );
    expect(
      () => new LanTeamClient({ serverUrl: 'https://127.0.0.1:4310', tlsFingerprint: 'nope' }),
    ).toThrow(/Invalid TLS certificate fingerprint/);
    expect(
      () =>
        new LanTeamClient({
          serverUrl: 'https://127.0.0.1:4310',
          tlsCertPem: 'not-a-certificate',
        }),
    ).toThrow(/Invalid TLS certificate/);
  });

  it('pinned HTTPS succeeds for pair exchange, authenticated calls, and owner Intent writes', async () => {
    const { server, url, ownerToken, dataDir } = await startTestServer({
      tls: true,
      seedProjects: ['openclinxr'],
    });
    const fingerprint = server.tlsFingerprint;
    expect(fingerprint).not.toBeNull();
    const pin = fingerprint as string;
    const certPem = readFileSync(path.join(dataDir, 'lan-tls.crt'), 'utf8');
    const certBase64Url = encodeCertDerBase64Url(certPem);
    expect(server.tlsCertPem).toBe(certPem);
    expect(createPinnedHttpsAgent(certPem)).toBeInstanceOf(HttpsAgent);
    expect(createPinnedHttpsAgent(certBase64Url, pin)).toBeInstanceOf(HttpsAgent);
    expect(createPinnedFetch(certPem)).toBeTypeOf('function');

    const owner = new LanTeamClient({
      serverUrl: url,
      token: ownerToken,
      nodeId: 'owner',
      role: 'owner',
      tlsCertPem: certPem,
      tlsFingerprint: pin,
    });
    expect(owner.tlsCertPem).toBe(certPem);
    expect((await owner.listProjects()).map((project) => project.id)).toEqual(['openclinxr']);

    // heartbeat/publish/poll/propose-intent also ride the pinned client.
    await owner.heartbeat([]);
    const published = await owner.publishUpdate('openclinxr', {
      kind: 'note',
      summary: 'pinned publish',
    });
    expect(typeof published.seq).toBe('number');
    const polled = await owner.pollEvents('openclinxr', { sinceSeq: 0 });
    expect(polled.events.map((event) => event.summary)).toContain('pinned publish');
    const proposal = await owner.proposeIntent('openclinxr', { title: 'Pinned proposal' });
    expect(proposal.status).toBe('pending_human_approval');

    const pairing = await pinnedApi(url, '/api/lan/pair', certPem, {
      method: 'POST',
      token: ownerToken,
      body: {},
    });
    expect(pairing.status).toBe(201);

    // Join with the compact base64url form of the pinned certificate.
    const joined = await LanTeamClient.join({
      serverUrl: url,
      code: pairing.body.code as string,
      nodeName: 'pinned-mac',
      tlsCertPem: certBase64Url,
      tlsFingerprint: pin,
    });
    expect(joined.tlsFingerprint).toBe(pin);
    expect(joined.tlsCertPem).toBe(certPem);
    expect(joined.credentials.tlsFingerprint).toBe(pin);
    expect(joined.credentials.tlsCertPem).toBe(certPem);
    const workerToken = joined.credentials.token;

    const claim = await joined.client.claim('openclinxr', {
      agentId: 'claude',
      branch: 'feat/pinned',
      files: ['src/pinned.ts'],
    });
    expect(claim.version).toBe(1);
    // DELETE-with-body (claim release) over pinned HTTPS must work too
    // (pinnedFetch sends Content-Length, not chunked encoding).
    const released = await joined.client.releaseClaim('openclinxr', claim.id, claim.version);
    expect(released.status).toBe('released');

    // Owner Intent write over pinned HTTPS succeeds; worker write is 403.
    const intent = await pinnedApi(url, '/api/lan/projects/openclinxr/intents', certPem, {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Pinned intent', content: 'written over pinned HTTPS' },
    });
    expect(intent.status).toBe(201);
    expect((intent.body.intent as Record<string, unknown>).title).toBe('Pinned intent');

    const workerIntent = await pinnedApi(url, '/api/lan/projects/openclinxr/intents', certPem, {
      method: 'POST',
      token: workerToken,
      body: { title: 'Worker may not set intent' },
    });
    expect(workerIntent.status).toBe(403);

    // Direct pinned helpers work, including with the base64url cert form
    // and an uppercase/colon fingerprint cross-check.
    const health = await pinnedHttpsRequest(`${url}/health`, { method: 'GET' }, certPem, pin);
    expect(health.status).toBe(200);
    expect(health.body).toContain('"ok":true');
    const colonPin = `SHA256:${pin.slice('sha256:'.length).toUpperCase().match(/.{2}/g)?.join(':')}`;
    const healthResponse = await pinnedFetch(`${url}/health`, {}, certBase64Url, colonPin);
    expect(healthResponse.status).toBe(200);
    const fetchViaFactory = createPinnedFetch(certPem, pin);
    const factoryResponse = await fetchViaFactory(`${url}/health`);
    expect(factoryResponse.status).toBe(200);
    expect(workerToken).toMatch(/^im_lan_/);
  });

  it('a WRONG certificate fails before any HTTP is sent, leaving the pairing code redeemable', async () => {
    const { server, url, ownerToken, dataDir } = await startTestServer({
      tls: true,
      seedProjects: ['openclinxr'],
    });
    const pin = server.tlsFingerprint as string;
    const certPem = readFileSync(path.join(dataDir, 'lan-tls.crt'), 'utf8');
    const owner = new LanTeamClient({
      serverUrl: url,
      token: ownerToken,
      nodeId: 'owner',
      role: 'owner',
      tlsCertPem: certPem,
    });
    const pairing = await owner.request<{ code: string }>('/api/lan/pair', {
      method: 'POST',
      body: {},
    });

    // A different, valid self-signed EC P-256 certificate is the wrong pin:
    // strict CA verification against it must reject the real server cert.
    const wrongCert = ensureLanTlsCertificate(makeDataDir());
    expect(wrongCert.fingerprint).not.toBe(pin);
    const wrongCertBase64Url = encodeCertDerBase64Url(wrongCert.cert);

    // Joining with the wrong certificate must fail with a mismatch and must
    // never reach the server: the single-use code below stays redeemable.
    await expect(
      LanTeamClient.join({
        serverUrl: url,
        code: pairing.code,
        nodeName: 'wrong-pin-mac',
        tlsCertPem: wrongCert.cert,
      }),
    ).rejects.toThrow(/fingerprint mismatch/i);
    await expect(
      LanTeamClient.join({
        serverUrl: url,
        code: pairing.code,
        nodeName: 'wrong-pin-mac',
        tlsCertPem: wrongCertBase64Url,
      }),
    ).rejects.toThrow(/fingerprint mismatch/i);

    // Authenticated calls with the wrong certificate likewise send nothing.
    await expect(
      pinnedFetch(
        `${url}/api/lan/projects`,
        { headers: { authorization: `Bearer ${ownerToken}` } },
        wrongCert.cert,
      ),
    ).rejects.toThrow(/fingerprint mismatch/i);
    await expect(
      new LanTeamClient({
        serverUrl: url,
        token: ownerToken,
        tlsCertPem: wrongCert.cert,
      }).listProjects(),
    ).rejects.toThrow(/fingerprint mismatch/i);

    // The correct certificate with a mismatched expected fingerprint is
    // rejected before a socket is even opened.
    const wrongPin = `sha256:${'00'.repeat(32)}`;
    expect(() => createPinnedHttpsAgent(certPem, wrongPin)).toThrow(/fingerprint mismatch/i);
    await expect(
      LanTeamClient.join({
        serverUrl: url,
        code: pairing.code,
        nodeName: 'wrong-pin-mac',
        tlsCertPem: certPem,
        tlsFingerprint: wrongPin,
      }),
    ).rejects.toThrow(/fingerprint mismatch/i);

    // Unpinned https:// fails closed (a fingerprint alone is not enough).
    await expect(
      new LanTeamClient({ serverUrl: url, token: ownerToken }).listProjects(),
    ).rejects.toThrow(/TLS_PIN_REQUIRED|pinned TLS certificate|--tls-cert/);
    await expect(
      new LanTeamClient({ serverUrl: url, token: ownerToken, tlsFingerprint: pin }).listProjects(),
    ).rejects.toThrow(/TLS_PIN_REQUIRED|pinned TLS certificate|--tls-cert/);

    // Proof no HTTP reached the server: the very same code still exchanges
    // exactly once with the correct certificate.
    const joined = await LanTeamClient.join({
      serverUrl: url,
      code: pairing.code,
      nodeName: 'wrong-pin-mac',
      tlsCertPem: certPem,
      tlsFingerprint: pin,
    });
    expect(joined.nodeId).toMatch(/^node_/);
    expect(joined.credentials.token).toMatch(/^im_lan_/);
    expect(joined.tlsCertPem).toBe(certPem);
  });
});
