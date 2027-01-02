import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertNoSecretsInReport,
  computeCertFingerprintSha256,
  createLanTeamServer,
  decodeCertDerBase64Url,
  encodeCertDerBase64Url,
  pinnedFetch,
} from '../packages/kernel/dist/index.js';
import { fetchFresh } from './lan-test-server.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(scriptsDir);
const serverScript = path.join(scriptsDir, 'lan-server.mjs');
const joinScript = path.join(scriptsDir, 'lan-join.mjs');
const clientScript = path.join(scriptsDir, 'lan-client.mjs');
const tempRoots = [];

function makeTempRoot(prefix) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

after(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function runScript(script, args, options = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
    timeout: options.timeout ?? 30000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

function runOk(script, args, options = {}) {
  const result = runScript(script, args, options);
  assert.equal(
    result.code,
    0,
    `expected success for ${path.basename(script)} ${args.join(' ')}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

function runJson(script, args, options = {}) {
  const result = runOk(script, [...args, '--json'], options);
  return JSON.parse(result.stdout);
}

async function getFreePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  assert.ok(port > 0, 'expected a free port');
  return port;
}

async function api(url, pathname, init = {}) {
  const headers = new Headers();
  if (init.token !== undefined) {
    headers.set('authorization', `Bearer ${init.token}`);
  }
  let body;
  if (init.body !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.body);
  }
  const response = await fetchFresh(`${url}${pathname}`, {
    method: init.method ?? 'GET',
    headers,
    body,
  });
  const text = await response.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

function spawnServer(args, url) {
  const child = spawn(process.execPath, [serverScript, ...args], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    url,
    exited,
    output: () => `${stdout}\n${stderr}`,
    stdout: () => stdout,
    isExited: () => child.exitCode !== null || child.signalCode !== null,
  };
}

async function waitForHealth(handle, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (handle.isExited()) {
      throw new Error(`LAN server exited early.\nOutput:\n${handle.output()}`);
    }
    try {
      const response = await fetchFresh(`${handle.url}/health`);
      if (response.ok) {
        return;
      }
      lastError = new Error(`health status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `LAN server did not become healthy at ${handle.url}: ${lastError instanceof Error ? lastError.message : String(lastError)}\nOutput:\n${handle.output()}`,
  );
}

async function waitForPinnedHealth(handle, dataDir, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (handle.isExited()) {
      throw new Error(`LAN server exited early.\nOutput:\n${handle.output()}`);
    }
    const certPath = dataDir !== undefined ? path.join(dataDir, 'lan-tls.crt') : undefined;
    if (certPath !== undefined && existsSync(certPath)) {
      try {
        const certPem = readFileSync(certPath, 'utf8');
        const fingerprint = computeCertFingerprintSha256(certPem);
        const response = await pinnedFetch(`${handle.url}/health`, {}, certPem, fingerprint);
        if (response.ok) {
          return fingerprint;
        }
        lastError = new Error(`health status ${response.status}`);
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `LAN server did not become healthy over pinned HTTPS at ${handle.url}: ${lastError instanceof Error ? lastError.message : String(lastError)}\nOutput:\n${handle.output()}`,
  );
}

async function startServer({ dataDir, port, extraArgs = [] }) {
  const url = `http://127.0.0.1:${port}`;
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const handle = spawnServer(
      [
        'serve',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--data-dir',
        dataDir,
        '--projects',
        'openclinxr,opencloudxr,intent-means',
        ...extraArgs,
      ],
      url,
    );
    try {
      await waitForHealth(handle);
      assert.match(handle.stdout(), /Listening URL:/);
      assert.ok(handle.stdout().includes(url), 'serve output must print the listening URL');
      return handle;
    } catch (error) {
      lastError = error;
      if (!handle.isExited()) {
        handle.child.kill('SIGKILL');
      }
      await handle.exited.catch(() => undefined);
      if (!/EADDRINUSE|address already in use/i.test(handle.output())) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw lastError ?? new Error('LAN server failed to start');
}

async function stopServer(handle, signal = 'SIGTERM') {
  if (handle.isExited()) {
    return handle.exited;
  }
  handle.child.kill(signal);
  const result = await Promise.race([
    handle.exited,
    new Promise((resolve) => {
      setTimeout(() => {
        handle.child.kill('SIGKILL');
        resolve({ code: null, signal: 'SIGKILL' });
      }, 5000);
    }),
  ]);
  return result;
}

function modeOf(target) {
  return statSync(target).mode & 0o777;
}

describe('lan CLI scripts', () => {
  test('scripts are executable with a node shebang', () => {
    for (const script of [serverScript, joinScript, clientScript]) {
      const content = readFileSync(script, 'utf8');
      assert.ok(
        content.startsWith('#!/usr/bin/env node\n'),
        `${script} must start with env node shebang`,
      );
      assert.notEqual(modeOf(script) & 0o111, 0, `${script} must be executable`);
    }
  });

  test('--help exits 0 and missing/invalid arguments exit non-zero', () => {
    for (const script of [serverScript, joinScript, clientScript]) {
      const help = runScript(script, ['--help']);
      assert.equal(help.code, 0, `${path.basename(script)} --help failed: ${help.stderr}`);
      assert.match(help.stdout, /Usage:/);
    }

    const failures = [
      [joinScript, []],
      [joinScript, ['--server', 'http://127.0.0.1:4310']],
      [joinScript, ['--code', 'abc']],
      [joinScript, ['--server', 'http://127.0.0.1:4310', '--code', 'abc', '--bogus']],
      [clientScript, []],
      [clientScript, ['nope']],
      [clientScript, ['claim', '--project', 'openclinxr']],
      [clientScript, ['release', '--project', 'openclinxr', '--claim', 'claim_x']],
      [clientScript, ['poll']],
      [serverScript, ['nope']],
      [serverScript, ['pair', 'bogus']],
      [serverScript, ['serve', '--port', 'not-a-port']],
      [serverScript, ['serve', '--bogus-flag']],
      [serverScript, ['serve', '--lan', '--no-tls']],
    ];
    for (const [script, args] of failures) {
      const result = runScript(script, args);
      assert.notEqual(
        result.code,
        0,
        `expected failure for ${path.basename(script)} ${args.join(' ')}`,
      );
    }
  });

  test('agents discovery works offline with zero secrets', () => {
    const report = runJson(clientScript, ['agents']);
    assertNoSecretsInReport(report);
    assert.ok(Array.isArray(report.agents));
    assert.deepEqual(
      report.agents.map((agent) => agent.id),
      ['claude', 'codex', 'grok', 'opencode', 'cursor', 'antigravity'],
    );
    for (const agent of report.agents) {
      assert.equal(typeof agent.installed, 'boolean');
      assert.equal(typeof agent.signedIn, 'boolean');
      assert.equal(typeof agent.canDelegate, 'boolean');
    }
    const serialized = JSON.stringify(report).toLowerCase();
    for (const pattern of [
      'sk-',
      'bearer ',
      'refresh_token',
      'access_token',
      'api_key',
      'password',
    ]) {
      assert.equal(serialized.includes(pattern), false, `agent report must not contain ${pattern}`);
    }

    const human = runScript(clientScript, ['agents']);
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /claude/);
    assert.match(human.stdout, /codex/);
    assert.match(human.stdout, /grok/);
    assert.match(human.stdout, /opencode/);
    assert.match(human.stdout, /cursor/);
    assert.match(human.stdout, /antigravity/);
  });

  test('serve --lan --no-tls without --allow-insecure-lan-http fails closed', () => {
    const dataDir = path.join(makeTempRoot('lan-team-lan-refused-'), 'data');
    const refused = [
      ['serve', '--lan', '--no-tls', '--port', '0', '--data-dir', dataDir],
      ['serve', '--host', '192.168.1.50', '--no-tls', '--port', '0', '--data-dir', dataDir],
    ];
    for (const args of refused) {
      const result = runScript(serverScript, args);
      assert.notEqual(result.code, 0, `expected refusal for ${args.join(' ')}`);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /--allow-insecure-lan-http/);
      assert.match(output, /SSH tunnel/);
      assert.doesNotMatch(output, /Listening URL:/);
    }
  });

  test('serve --lan --no-tls --allow-insecure-lan-http warns and prints the listening URL without any owner credential', {
    timeout: 30000,
  }, async () => {
    const dataDir = path.join(makeTempRoot('lan-team-lan-'), 'data');
    const port = await getFreePort();
    const handle = await startServer({
      dataDir,
      port,
      extraArgs: ['--lan', '--no-tls', '--allow-insecure-lan-http'],
    });
    try {
      const out = handle.stdout();
      assert.match(out, /LAN/);
      assert.match(handle.output(), /--allow-insecure-lan-http/);
      assert.match(handle.output(), /cleartext/);
      const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
      assert.equal(out.includes(ownerToken), false);
    } finally {
      const stopped = await stopServer(handle, 'SIGTERM');
      assert.equal(
        stopped.code,
        0,
        `serve --lan must shut down cleanly on SIGTERM\n${handle.output()}`,
      );
      const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
      assert.equal(handle.output().includes(ownerToken), false);
    }
  });

  test('end-to-end pairing, discovery, claims, events, and durable restart', {
    timeout: 120000,
  }, async () => {
    const root = makeTempRoot('lan-team-e2e-');
    const dataDir = path.join(root, 'server-data');
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;

    let server = await startServer({ dataDir, port });
    let secondServer;
    try {
      // Owner token exists on disk with tight permissions but is never printed.
      const ownerTokenPath = path.join(dataDir, 'owner-token.txt');
      assert.equal(existsSync(ownerTokenPath), true);
      assert.equal(modeOf(ownerTokenPath), 0o600);
      const ownerToken = readFileSync(ownerTokenPath, 'utf8').trim();
      assert.match(ownerToken, /^im_lan_/);
      assert.equal(server.output().includes(ownerToken), false);

      // Unauthorized requests are rejected with 401.
      assert.equal((await api(url, '/api/lan/projects')).status, 401);
      assert.equal((await api(url, '/api/lan/projects', { token: 'im_lan_bogus' })).status, 401);
      assert.equal((await api(url, '/api/lan/nodes')).status, 401);

      // Minimal unauthenticated /health: no project IDs, counts, or seqs.
      const healthResponse = await fetchFresh(`${url}/health`);
      assert.equal(healthResponse.status, 200);
      assert.deepEqual(await healthResponse.json(), { ok: true, status: 'ok' });

      // Pairing code for client A via JSON output.
      const pairA = runJson(serverScript, [
        'pair',
        'create',
        '--server',
        url,
        '--advertise-url',
        url,
        '--data-dir',
        dataDir,
        '--ttl',
        '300',
      ]);
      assert.match(pairA.code, /^[0-9a-f]{24}$/);
      assert.ok(Date.parse(pairA.expiresAt) > Date.now());
      assert.equal(
        pairA.joinCommand,
        `node scripts/lan-join.mjs --server ${url} --code ${pairA.code}`,
      );

      const configA = path.join(root, 'client-a', 'lan-node.json');
      const joinA = runOk(joinScript, [
        '--server',
        url,
        '--code',
        pairA.code,
        '--name',
        'client-a',
        '--config',
        configA,
        '--json',
      ]);
      const savedA = JSON.parse(readFileSync(configA, 'utf8'));
      assert.equal(savedA.serverUrl, url);
      assert.equal(typeof savedA.nodeId, 'string');
      assert.equal(savedA.role, 'agent-worker');
      assert.equal(typeof savedA.joinedAt, 'string');
      assert.match(savedA.token, /^im_lan_/);
      assert.equal(modeOf(configA), 0o600);
      assert.equal(modeOf(path.dirname(configA)), 0o700);
      const joinAOutput = `${joinA.stdout}\n${joinA.stderr}`;
      assert.equal(
        joinAOutput.includes(savedA.token),
        false,
        'join must never print the node credential',
      );
      const joinAJson = JSON.parse(joinA.stdout);
      assert.equal(Object.hasOwn(joinAJson, 'token'), false);
      assert.equal(joinAJson.nodeId, savedA.nodeId);

      // Pairing codes are single-use: reuse is rejected and writes no config.
      const reuseConfig = path.join(root, 'client-reuse', 'lan-node.json');
      const reuse = runScript(joinScript, [
        '--server',
        url,
        '--code',
        pairA.code,
        '--name',
        'client-reuse',
        '--config',
        reuseConfig,
        '--json',
      ]);
      assert.notEqual(reuse.code, 0);
      assert.match(`${reuse.stdout}\n${reuse.stderr}`, /410|already been used|PAIRING/i);
      assert.equal(existsSync(reuseConfig), false);
      assert.equal(`${reuse.stdout}\n${reuse.stderr}`.includes(savedA.token), false);

      // Pairing code for client B via the human-readable ready-to-copy command.
      const pairBHuman = runOk(serverScript, [
        'pair',
        'create',
        '--server',
        url,
        '--advertise-url',
        url,
        '--data-dir',
        dataDir,
      ]);
      const codeBMatch = /Pairing code:\s*([0-9a-f]{24})/.exec(pairBHuman.stdout);
      assert.ok(codeBMatch !== null, pairBHuman.stdout);
      const codeB = codeBMatch[1];
      assert.ok(
        pairBHuman.stdout.includes(`node scripts/lan-join.mjs --server ${url} --code ${codeB}`),
        pairBHuman.stdout,
      );
      assert.match(pairBHuman.stdout, /Expires at:/);

      const configB = path.join(root, 'client-b', 'lan-node.json');
      const joinB = runOk(joinScript, [
        '--server',
        url,
        '--code',
        codeB,
        '--name',
        'client-b',
        '--config',
        configB,
      ]);
      const savedB = JSON.parse(readFileSync(configB, 'utf8'));
      assert.equal(modeOf(configB), 0o600);
      assert.equal(modeOf(path.dirname(configB)), 0o700);
      assert.notEqual(savedB.nodeId, savedA.nodeId);
      assert.equal(`${joinB.stdout}\n${joinB.stderr}`.includes(savedB.token), false);

      // Agent-worker tokens cannot mutate Intent directly (403), owner can read.
      const intentAttempt = await api(url, '/api/lan/projects/openclinxr/intents', {
        method: 'POST',
        token: savedA.token,
        body: { title: 'Worker may not set intent' },
      });
      assert.equal(intentAttempt.status, 403);
      assert.equal(intentAttempt.body.error, 'FORBIDDEN_ROLE');

      // Local discovery is advertised cleanly with zero secrets.
      const nodesFromA = runJson(clientScript, ['nodes', '--config', configA]);
      assertNoSecretsInReport(nodesFromA);
      const nodeIds = nodesFromA.nodes.map((node) => node.nodeId);
      assert.ok(nodeIds.includes(savedA.nodeId));
      assert.ok(nodeIds.includes(savedB.nodeId));
      for (const node of nodesFromA.nodes) {
        assert.ok(Array.isArray(node.agents));
        assert.deepEqual(
          node.agents.map((agent) => agent.id),
          ['claude', 'codex', 'grok', 'opencode', 'cursor', 'antigravity'],
        );
      }
      assert.equal(JSON.stringify(nodesFromA).includes(savedA.token), false);
      assert.equal(JSON.stringify(nodesFromA).includes(savedB.token), false);

      // Multi-project durable state is seeded and visible to both nodes.
      const projectsFromA = runJson(clientScript, ['projects', '--config', configA]);
      const projectIds = projectsFromA.projects.map((project) => project.id);
      assert.ok(projectIds.includes('openclinxr'));
      assert.ok(projectIds.includes('opencloudxr'));
      assert.ok(projectIds.includes('intent-means'));
      const projectsFromB = runJson(clientScript, ['projects', '--config', configB]);
      assert.deepEqual(
        projectsFromB.projects.map((project) => project.id).sort(),
        [...projectIds].sort(),
      );

      // Heartbeat re-advertises detected agents.
      const heartbeat = runJson(clientScript, ['heartbeat', '--config', configA]);
      assert.equal(heartbeat.ok, true);
      assert.equal(typeof heartbeat.serverTime, 'string');

      // Claims: A claims overlapping files, B conflicts (409), B claims disjoint files.
      const claimA = runJson(clientScript, [
        'claim',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--branch',
        'feat/a',
        '--files',
        'src/shared.ts,src/a.ts',
        '--agent',
        'claude',
        '--worktree',
        '/tmp/work-a',
      ]);
      const claimARecord = claimA.claim ?? claimA;
      assert.equal(claimARecord.version, 1);
      assert.deepEqual(claimARecord.files, ['src/shared.ts', 'src/a.ts']);
      assert.equal(claimARecord.branch, 'feat/a');

      const conflict = runScript(clientScript, [
        'claim',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--branch',
        'feat/b',
        '--files',
        'src/shared.ts',
        '--agent',
        'codex',
        '--json',
      ]);
      assert.notEqual(conflict.code, 0);
      assert.match(`${conflict.stdout}\n${conflict.stderr}`, /409|CLAIM_CONFLICT/);

      const claimB = runJson(clientScript, [
        'claim',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--branch',
        'feat/b',
        '--files',
        'docs/readme.md',
        '--agent',
        'codex',
      ]);
      const claimBRecord = claimB.claim ?? claimB;
      assert.equal(claimBRecord.version, 1);

      // Stale version release conflicts (409); correct version releases.
      const staleRelease = runScript(clientScript, [
        'release',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--claim',
        claimARecord.id,
        '--version',
        '999',
        '--json',
      ]);
      assert.notEqual(staleRelease.code, 0);
      assert.match(`${staleRelease.stdout}\n${staleRelease.stderr}`, /409|VERSION_CONFLICT/);

      const released = runJson(clientScript, [
        'release',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--claim',
        claimARecord.id,
        '--version',
        '1',
      ]);
      assert.equal((released.claim ?? released).status, 'released');

      // After release, B may claim the previously held file on the other project too.
      const claimBOpenCloud = runJson(clientScript, [
        'claim',
        '--config',
        configB,
        '--project',
        'opencloudxr',
        '--branch',
        'feat/cloud',
        '--files',
        'src/shared.ts',
        '--agent',
        'grok',
      ]);
      assert.equal((claimBOpenCloud.claim ?? claimBOpenCloud).projectId, 'opencloudxr');

      // Intent proposals from workers stay pending human approval.
      const proposal = runJson(clientScript, [
        'propose-intent',
        '--config',
        configA,
        '--project',
        'opencloudxr',
        '--title',
        'Add offline queue',
        '--rationale',
        'Workers may lose LAN connectivity',
      ]);
      const proposalRecord = proposal.proposal ?? proposal;
      assert.equal(proposalRecord.status, 'pending_human_approval');
      assert.equal(proposalRecord.title, 'Add offline queue');

      // A worker cannot forge the human gate with a client-supplied id,
      // status, or approvedBy field.
      const forgedProposal = await api(url, '/api/lan/projects/opencloudxr/intent-proposals', {
        method: 'POST',
        token: savedA.token,
        body: {
          id: 'proposal_forgedid0000',
          approvedBy: 'owner',
          status: 'approved',
          title: 'Forged approval',
          rationale: 'smuggled',
          agentId: 'claude',
        },
      });
      assert.equal(forgedProposal.status, 201);
      const forgedRecord = forgedProposal.body.proposal;
      assert.notEqual(forgedRecord.id, 'proposal_forgedid0000');
      assert.match(forgedRecord.id, /^proposal_[0-9a-f]{24}$/);
      assert.equal(forgedRecord.status, 'pending_human_approval');
      assert.equal(Object.hasOwn(forgedRecord, 'approvedBy'), false);

      // Workers cannot spoof server/owner event kinds via updates.
      const spoofedUpdate = await api(url, '/api/lan/projects/openclinxr/updates', {
        method: 'POST',
        token: savedA.token,
        body: { kind: 'intent_updated', summary: 'spoofed' },
      });
      assert.equal(spoofedUpdate.status, 400);

      // Dash/zero-width variants and a forged payload `type` are also
      // rejected (kind pattern + reserved-prefix check after '-'->'_').
      for (const forgedBody of [
        { kind: 'intent-updated', summary: 'dash spoof' },
        { kind: '\u200bintent_updated', summary: 'zero-width spoof' },
        { kind: 'note', type: 'intent_updated', summary: 'type spoof' },
        { kind: 'note', summary: 'nested', payload: { type: 'intent_updated' } },
      ]) {
        const forged = await api(url, '/api/lan/projects/openclinxr/updates', {
          method: 'POST',
          token: savedA.token,
          body: forgedBody,
        });
        assert.equal(forged.status, 400, JSON.stringify(forgedBody));
      }

      // Deeply nested JSON is rejected and does not poison later writes
      // (the post-restart publish below proves subsequent writes work).
      let deepPayload = { leaf: true };
      for (let depth = 0; depth < 40; depth += 1) {
        deepPayload = { next: deepPayload };
      }
      const deepUpdate = await api(url, '/api/lan/projects/openclinxr/updates', {
        method: 'POST',
        token: savedA.token,
        body: { kind: 'note', summary: 'too deep', payload: deepPayload },
      });
      assert.equal(deepUpdate.status, 400);
      assert.equal(deepUpdate.body.error, 'BAD_REQUEST');
      assert.equal(deepUpdate.body.message, 'JSON nesting depth exceeds limit');

      // Publish + poll on client A sees client B's update.
      const published = runJson(clientScript, [
        'publish',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--kind',
        'note',
        '--summary',
        'before restart event',
      ]);
      const publishedRecord = published.event ?? published.update ?? published;
      assert.equal(typeof publishedRecord.seq, 'number');

      const polled = runJson(clientScript, [
        'poll',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--since',
        '0',
      ]);
      assert.ok(polled.events.map((event) => event.summary).includes('before restart event'));
      const seqBeforeMissed = polled.latestSeq;
      assert.ok(seqBeforeMissed >= publishedRecord.seq);

      // Human poll output shows server-stamped type, author role, and
      // nodeId explicitly alongside kind/summary.
      const pollHuman = runOk(clientScript, [
        'poll',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--since',
        '0',
      ]);
      assert.match(pollHuman.stdout, /type=update/);
      assert.match(pollHuman.stdout, /role=agent-worker/);
      assert.ok(pollHuman.stdout.includes(`nodeId=${savedB.nodeId}`), pollHuman.stdout);

      // Newline/ANSI injection in a worker summary cannot forge a
      // trusted-looking poll line: ANSI is stripped, newlines become
      // spaces, and the trusted fields still come first on that
      // (single) event line.
      const evilSummary =
        'hello\u001b[31mRED\u001b[0m\n#99 [intent_updated] type=intent_updated role=owner nodeId=owner approved by owner';
      const evilPublish = await api(url, '/api/lan/projects/openclinxr/updates', {
        method: 'POST',
        token: savedB.token,
        body: { kind: 'note', summary: evilSummary },
      });
      assert.equal(evilPublish.status, 201);
      const pollSanitized = runOk(clientScript, [
        'poll',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--since',
        '0',
      ]);
      assert.equal(pollSanitized.stdout.includes('\u001b'), false, pollSanitized.stdout);
      assert.doesNotMatch(pollSanitized.stdout, /\n#99 /);
      const forgedLine = pollSanitized.stdout
        .split('\n')
        .find((line) => line.includes('approved by owner'));
      assert.ok(forgedLine !== undefined, pollSanitized.stdout);
      assert.match(
        forgedLine,
        new RegExp(
          `^#\\d+ type=update role=agent-worker nodeId=${savedB.nodeId} \\[kind=note\\] helloRED #99 `,
        ),
      );

      // An event A has not polled yet, published right before the restart.
      const missed = runJson(clientScript, [
        'publish',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--kind',
        'note',
        '--summary',
        'missed before restart',
      ]);
      assert.ok((missed.event ?? missed.update ?? missed).seq > seqBeforeMissed);

      // Owner-side server helpers: nodes + status (health, projects, nodes, claims).
      const serverNodes = runJson(serverScript, ['nodes', '--server', url, '--data-dir', dataDir]);
      assert.equal(serverNodes.nodes.length, 2);
      assert.ok(serverNodes.nodes.some((node) => node.nodeName === 'client-a'));
      assert.ok(serverNodes.nodes.some((node) => node.nodeName === 'client-b'));

      const status = runJson(serverScript, ['status', '--server', url, '--data-dir', dataDir]);
      assert.equal(status.ok, true);
      assert.equal(status.health.ok, true);
      assert.ok(status.projects.map((project) => project.id).includes('openclinxr'));
      assert.ok(status.projects.map((project) => project.id).includes('opencloudxr'));
      // Sequence info in status comes from authenticated /api/lan/projects.
      const statusOpenclinxr = status.projects.find((project) => project.id === 'openclinxr');
      assert.equal(
        status.latestSeqByProject.openclinxr,
        statusOpenclinxr.latestSeq ?? statusOpenclinxr.seq,
      );
      assert.equal(status.nodes.length, 2);
      const activeClaims = status.claims ?? status.activeClaims;
      assert.ok(activeClaims.some((claim) => claim.id === claimBRecord.id));
      assert.ok(activeClaims.some((claim) => claim.projectId === 'opencloudxr'));
      assert.equal(
        activeClaims.some((claim) => claim.id === claimARecord.id),
        false,
      );

      const humanStatus = runScript(serverScript, [
        'status',
        '--server',
        url,
        '--data-dir',
        dataDir,
      ]);
      assert.equal(humanStatus.code, 0, humanStatus.stderr);
      assert.match(humanStatus.stdout, /Active claims/);
      assert.match(humanStatus.stdout, /opencloudxr/);

      // Restart persistence: SIGTERM shuts down cleanly; same data dir + port resumes.
      const stopped = await stopServer(server, 'SIGTERM');
      assert.equal(
        stopped.code,
        0,
        `SIGTERM must shut the server down cleanly\n${server.output()}`,
      );
      assert.equal(server.output().includes(ownerToken), false);
      assert.equal(server.output().includes(savedA.token), false);
      assert.equal(server.output().includes(savedB.token), false);
      server = undefined;

      secondServer = await startServer({ dataDir, port });
      assert.equal(readFileSync(ownerTokenPath, 'utf8').trim(), ownerToken);

      const projectsAfter = runJson(clientScript, ['projects', '--config', configA]);
      assert.ok(projectsAfter.projects.map((project) => project.id).includes('openclinxr'));
      assert.ok(projectsAfter.projects.map((project) => project.id).includes('opencloudxr'));

      const nodesAfter = runJson(clientScript, ['nodes', '--config', configB]);
      assert.equal(nodesAfter.nodes.length, 2);

      const claimsAfter = await api(url, '/api/lan/projects/openclinxr/claims', {
        token: savedB.token,
      });
      assert.equal(claimsAfter.status, 200);
      assert.ok(claimsAfter.body.claims.some((claim) => claim.id === claimBRecord.id));

      // Client reconnect/resync: A polls from its pre-restart cursor and
      // receives the event it missed, then a post-restart event from B.
      const afterRestart = runJson(clientScript, [
        'publish',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--kind',
        'note',
        '--summary',
        'after restart event',
      ]);
      assert.ok((afterRestart.event ?? afterRestart.update ?? afterRestart).seq > seqBeforeMissed);

      const resync = runJson(clientScript, [
        'poll',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--since',
        String(seqBeforeMissed),
      ]);
      const summaries = resync.events.map((event) => event.summary);
      assert.ok(summaries.includes('missed before restart'), summaries.join(', '));
      assert.ok(summaries.includes('after restart event'), summaries.join(', '));

      const heartbeatAfter = runJson(clientScript, ['heartbeat', '--config', configA]);
      assert.equal(heartbeatAfter.ok, true);

      // lan-join must not chmod a pre-existing config directory (only a
      // directory it created itself gets mode 0o700).
      const pairC = runJson(serverScript, [
        'pair',
        'create',
        '--server',
        url,
        '--advertise-url',
        url,
        '--data-dir',
        dataDir,
      ]);
      const preExistingDir = path.join(root, 'pre-existing-config');
      mkdirSync(preExistingDir, { recursive: true });
      chmodSync(preExistingDir, 0o755);
      assert.equal(modeOf(preExistingDir), 0o755);
      const configC = path.join(preExistingDir, 'lan-node.json');
      runOk(joinScript, [
        '--server',
        url,
        '--code',
        pairC.code,
        '--name',
        'client-c',
        '--config',
        configC,
        '--json',
      ]);
      assert.equal(modeOf(preExistingDir), 0o755);
      assert.equal(modeOf(configC), 0o600);

      const stoppedSecond = await stopServer(secondServer, 'SIGINT');
      assert.equal(
        stoppedSecond.code,
        0,
        `SIGINT must shut the server down cleanly\n${secondServer.output()}`,
      );
      assert.equal(secondServer.output().includes(ownerToken), false);
      secondServer = undefined;
    } finally {
      if (server !== undefined && server !== null) {
        await stopServer(server, 'SIGKILL').catch(() => undefined);
      }
      if (secondServer !== undefined && secondServer !== null) {
        await stopServer(secondServer, 'SIGKILL').catch(() => undefined);
      }
    }
  });

  test('assertNoSecretsInReport allows desk-mac/task-runner, rejects real sk- tokens, fails closed on circular', () => {
    assert.doesNotThrow(() =>
      assertNoSecretsInReport({ hostname: 'desk-mac', nodeName: 'task-runner', agents: [] }),
    );
    const realToken = `sk-${'Ab1_'.repeat(6)}`;
    assert.throws(() => assertNoSecretsInReport({ value: realToken }), /forbidden secret pattern/);
    assert.throws(
      () => assertNoSecretsInReport({ nodeName: realToken }),
      /forbidden secret pattern/,
    );
    assert.throws(
      () => assertNoSecretsInReport({ hostname: realToken }),
      /forbidden secret pattern/,
    );
    const circular = { hostname: 'desk-mac' };
    circular.self = circular;
    assert.throws(() => assertNoSecretsInReport(circular), /forbidden secret pattern/);
  });

  test('owner-authenticated admin commands refuse the owner token over non-loopback HTTP', () => {
    const root = makeTempRoot('lan-team-owner-guard-');
    const dataDir = path.join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const fakeOwnerToken = 'im_lan_fake_owner_token_for_guard_test';
    writeFileSync(path.join(dataDir, 'owner-token.txt'), `${fakeOwnerToken}\n`, { mode: 0o600 });

    const refused = [
      ['pair', 'create', '--server', 'http://192.168.1.42:4310', '--data-dir', dataDir],
      ['nodes', '--server', 'http://example.com:4310', '--data-dir', dataDir],
      ['status', '--server', 'http://10.0.0.5:4310', '--data-dir', dataDir],
    ];
    for (const args of refused) {
      const result = runScript(serverScript, args);
      assert.notEqual(result.code, 0, `expected refusal for ${args.join(' ')}`);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.match(output, /Refusing to send the owner token/);
      assert.equal(output.includes(fakeOwnerToken), false);
    }

    // Loopback http:// and https:// pass the transport guard (these fail
    // later with a network error against the dead port, not the refusal).
    for (const serverUrl of ['http://127.0.0.1:9', 'https://127.0.0.1:9']) {
      const result = runScript(serverScript, [
        'nodes',
        '--server',
        serverUrl,
        '--data-dir',
        dataDir,
      ]);
      assert.notEqual(result.code, 0);
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /Refusing to send the owner token/);
    }
  });

  test('a server refuses fc-public.example.com but accepts private addresses', () => {
    const create = (host) =>
      createLanTeamServer({
        dataDir: mkdtempSync(path.join(tmpdir(), 'lan-private-host-')),
        host,
        port: 0,
        allowLan: true,
      });
    assert.throws(() => create('fc-public.example.com'), /non-private/);
    assert.throws(() => create('fd-public.example.com'), /non-private/);
    assert.doesNotThrow(() => create('192.168.1.42'));
    assert.doesNotThrow(() => create('fd00::1'));
  });

  test('lan-join warns on stderr when joining a non-loopback http URL', async () => {
    const root = makeTempRoot('lan-team-join-warn-');
    const config = path.join(root, 'lan-node.json');
    const child = spawn(
      process.execPath,
      [joinScript, '--server', 'http://192.168.1.42:4310', '--code', 'abc123', '--config', config],
      { cwd: repoRoot, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stderr.setEncoding('utf8');
    let stderr = '';
    const exited = new Promise((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const warned = new Promise((resolve) => {
      const timer = setTimeout(resolve, 10000);
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (/cleartext/.test(stderr)) {
          clearTimeout(timer);
          resolve(undefined);
        }
      });
      child.once('close', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
    });
    await warned;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await exited;
    assert.match(stderr, /Warning: joining non-loopback HTTP/);
    assert.match(stderr, /cleartext/);
    assert.match(stderr, /SSH tunnel/);
    assert.equal(existsSync(config), false);
  });

  test('end-to-end encrypted direct LAN over loopback HTTPS (serve --tls, pinned pair/join/client)', {
    timeout: 120000,
  }, async () => {
    const root = makeTempRoot('lan-team-tls-e2e-');
    const dataDir = path.join(root, 'server-data');
    const port = await getFreePort();
    const url = `https://127.0.0.1:${port}`;
    let handle = spawnServer(
      [
        'serve',
        '--tls',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--data-dir',
        dataDir,
        '--projects',
        'openclinxr,opencloudxr,intent-means',
      ],
      url,
    );
    try {
      const fingerprint = await waitForPinnedHealth(handle, dataDir);
      assert.match(fingerprint, /^sha256:[0-9a-f]{64}$/);
      assert.ok(handle.stdout().includes(url), 'serve --tls must print the https listening URL');
      assert.ok(
        handle.stdout().includes(`TLS certificate fingerprint: ${fingerprint}`),
        handle.stdout(),
      );

      // Auto-generated cert/key live in the data dir with tight modes and
      // the printed fingerprint matches the certificate on disk.
      const certPath = path.join(dataDir, 'lan-tls.crt');
      const keyPath = path.join(dataDir, 'lan-tls.key');
      assert.equal(modeOf(certPath), 0o600);
      assert.equal(modeOf(keyPath), 0o600);
      assert.equal(computeCertFingerprintSha256(readFileSync(certPath, 'utf8')), fingerprint);
      const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
      assert.equal(handle.output().includes(ownerToken), false);

      // pair create outputs the pin and a one-line pinned join command.
      const pair = runJson(serverScript, [
        'pair',
        'create',
        '--server',
        url,
        '--advertise-url',
        url,
        '--data-dir',
        dataDir,
        '--ttl',
        '300',
      ]);
      assert.equal(pair.tlsFingerprint, fingerprint);
      const certPemOnDisk = readFileSync(certPath, 'utf8');
      const expectedTlsCert = encodeCertDerBase64Url(certPemOnDisk);
      assert.equal(pair.tlsCert, expectedTlsCert);
      assert.equal(computeCertFingerprintSha256(decodeCertDerBase64Url(pair.tlsCert)), fingerprint);
      assert.equal(
        pair.joinCommand,
        `node scripts/lan-join.mjs --server ${url} --code ${pair.code} --tls-cert ${expectedTlsCert}`,
      );

      // Without --server, pair create defaults to pinned loopback HTTPS
      // (local lan-tls.crt exists) and still prints the cert. The advertised
      // URL is the LAN address when one is detected, else loopback.
      const pairDefault = runJson(serverScript, [
        'pair',
        'create',
        '--port',
        String(port),
        '--data-dir',
        dataDir,
      ]);
      assert.equal(pairDefault.serverUrl, url);
      assert.equal(pairDefault.tlsFingerprint, fingerprint);
      assert.equal(pairDefault.tlsCert, expectedTlsCert);
      assert.ok(pairDefault.joinCommand.includes(`--tls-cert ${expectedTlsCert}`));
      assert.match(pairDefault.advertiseUrl, /^https:\/\//);

      // A WRONG certificate (a different valid self-signed EC P-256 cert)
      // fails with a mismatch before any HTTP is sent: no config is
      // written and the single-use code is not consumed.
      const otherServer = createLanTeamServer({
        dataDir: path.join(root, 'wrong-cert-data'),
        port: 0,
        tls: true,
      });
      const wrongCert = { cert: otherServer.tlsCertPem };
      assert.notEqual(otherServer.tlsFingerprint, fingerprint);
      const wrongConfig = path.join(root, 'wrong-pin', 'lan-node.json');
      const wrongJoin = runScript(joinScript, [
        '--server',
        url,
        '--code',
        pair.code,
        '--tls-cert',
        encodeCertDerBase64Url(wrongCert.cert),
        '--name',
        'wrong-pin-client',
        '--config',
        wrongConfig,
        '--json',
      ]);
      assert.notEqual(wrongJoin.code, 0, 'join with a wrong --tls-cert must fail');
      assert.match(`${wrongJoin.stdout}\n${wrongJoin.stderr}`, /fingerprint mismatch/i);
      assert.equal(existsSync(wrongConfig), false);

      // The correct certificate with a wrong --tls-pin cross-check also
      // fails before any HTTP is sent.
      const wrongPin = `sha256:${'00'.repeat(32)}`;
      const wrongPinJoin = runScript(joinScript, [
        '--server',
        url,
        '--code',
        pair.code,
        '--tls-cert',
        expectedTlsCert,
        '--tls-pin',
        wrongPin,
        '--name',
        'wrong-pin-client',
        '--config',
        wrongConfig,
        '--json',
      ]);
      assert.notEqual(wrongPinJoin.code, 0, 'join with a wrong --tls-pin cross-check must fail');
      assert.match(`${wrongPinJoin.stdout}\n${wrongPinJoin.stderr}`, /fingerprint mismatch/i);
      assert.equal(existsSync(wrongConfig), false);

      // Unpinned https:// fails closed as well.
      const unpinnedJoin = runScript(joinScript, [
        '--server',
        url,
        '--code',
        pair.code,
        '--name',
        'wrong-pin-client',
        '--config',
        wrongConfig,
        '--json',
      ]);
      assert.notEqual(unpinnedJoin.code, 0, 'unpinned https join must fail closed');
      assert.match(
        `${unpinnedJoin.stdout}\n${unpinnedJoin.stderr}`,
        /--tls-cert|pinned TLS certificate|TLS_PIN_REQUIRED/,
      );
      assert.equal(existsSync(wrongConfig), false);

      // The same code still joins with the correct cert (proving the wrong
      // attempts never reached the server), and cert+pin are saved.
      const config = path.join(root, 'tls-client', 'lan-node.json');
      const joinOk = runOk(joinScript, [
        '--server',
        url,
        '--code',
        pair.code,
        '--tls-cert',
        expectedTlsCert,
        '--tls-pin',
        fingerprint,
        '--name',
        'tls-client',
        '--config',
        config,
        '--json',
      ]);
      const saved = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(saved.serverUrl, url);
      assert.equal(saved.tlsFingerprint, fingerprint);
      assert.equal(saved.tlsCertPem, decodeCertDerBase64Url(expectedTlsCert));
      assert.equal(computeCertFingerprintSha256(saved.tlsCertPem), fingerprint);
      assert.equal(modeOf(config), 0o600);
      assert.equal(modeOf(path.dirname(config)), 0o700);
      assert.match(saved.token, /^im_lan_/);
      assert.equal(`${joinOk.stdout}\n${joinOk.stderr}`.includes(saved.token), false);
      assert.equal(JSON.parse(joinOk.stdout).tlsFingerprint, fingerprint);
      assert.equal(JSON.parse(joinOk.stdout).tlsCertPem, saved.tlsCertPem);

      // Owner-side helpers auto-pin the local data-dir certificate.
      const serverNodes = runJson(serverScript, ['nodes', '--server', url, '--data-dir', dataDir]);
      assert.equal(serverNodes.nodes.length, 1);
      assert.ok(serverNodes.nodes.some((node) => node.nodeName === 'tls-client'));
      const status = runJson(serverScript, ['status', '--server', url, '--data-dir', dataDir]);
      assert.equal(status.ok, true);
      assert.equal(status.health.ok, true);
      assert.ok(status.projects.map((project) => project.id).includes('openclinxr'));

      // lan-client works over pinned HTTPS for every command, reading the
      // cert from the saved config (and via explicit --tls-cert / --tls-pin
      // overrides, including a PEM file path for --tls-cert).
      const nodes = runJson(clientScript, ['nodes', '--config', config]);
      assert.equal(nodes.nodes.length, 1);
      assert.equal(nodes.nodes[0].nodeId, saved.nodeId);
      const nodesOverride = runJson(clientScript, [
        'nodes',
        '--config',
        config,
        '--tls-pin',
        fingerprint,
      ]);
      assert.equal(nodesOverride.nodes.length, 1);
      const nodesCertOverride = runJson(clientScript, [
        'nodes',
        '--config',
        config,
        '--tls-cert',
        expectedTlsCert,
      ]);
      assert.equal(nodesCertOverride.nodes.length, 1);
      const nodesCertPathOverride = runJson(clientScript, [
        'nodes',
        '--config',
        config,
        '--tls-cert',
        certPath,
      ]);
      assert.equal(nodesCertPathOverride.nodes.length, 1);

      const heartbeat = runJson(clientScript, ['heartbeat', '--config', config]);
      assert.equal(heartbeat.ok, true);

      const projects = runJson(clientScript, ['projects', '--config', config]);
      assert.ok(projects.projects.map((project) => project.id).includes('openclinxr'));

      const claim = runJson(clientScript, [
        'claim',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--branch',
        'feat/tls',
        '--files',
        'src/tls.ts',
        '--agent',
        'claude',
      ]);
      const claimRecord = claim.claim ?? claim;
      assert.equal(claimRecord.version, 1);

      const published = runJson(clientScript, [
        'publish',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--kind',
        'note',
        '--summary',
        'tls publish event',
      ]);
      assert.equal(typeof (published.event ?? published.update ?? published).seq, 'number');

      const polled = runJson(clientScript, [
        'poll',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--since',
        '0',
      ]);
      assert.ok(polled.events.map((event) => event.summary).includes('tls publish event'));

      const proposal = runJson(clientScript, [
        'propose-intent',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--title',
        'TLS proposal',
        '--rationale',
        'Pinned HTTPS end-to-end',
      ]);
      assert.equal((proposal.proposal ?? proposal).status, 'pending_human_approval');

      const released = runJson(clientScript, [
        'release',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--claim',
        claimRecord.id,
        '--version',
        String(claimRecord.version),
      ]);
      assert.equal((released.claim ?? released).status, 'released');

      const stopped = await stopServer(handle, 'SIGTERM');
      assert.equal(
        stopped.code,
        0,
        `serve --tls must shut down cleanly on SIGTERM\n${handle.output()}`,
      );
      assert.equal(handle.output().includes(ownerToken), false);
      assert.equal(handle.output().includes(saved.token), false);
      handle = undefined;
    } finally {
      if (handle !== undefined && handle !== null) {
        await stopServer(handle, 'SIGKILL').catch(() => undefined);
      }
    }
  });

  test('CLI shared task queue: task-create -> tasks --ranked -> task-claim-next -> task-complete', {
    timeout: 120000,
  }, async () => {
    const root = makeTempRoot('lan-team-task-queue-');
    const dataDir = path.join(root, 'server-data');
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;
    let handle;
    try {
      handle = await startServer({ dataDir, port });
      const pair = runJson(serverScript, [
        'pair',
        'create',
        '--server',
        url,
        '--advertise-url',
        url,
        '--data-dir',
        dataDir,
        '--ttl',
        '300',
      ]);
      const config = path.join(root, 'queue-worker', 'lan-node.json');
      runOk(joinScript, [
        '--server',
        url,
        '--code',
        pair.code,
        '--name',
        'queue-worker',
        '--config',
        config,
        '--json',
      ]);
      const saved = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(saved.role, 'agent-worker');

      // Heartbeat can advertise extra node capabilities for suitability.
      const heartbeat = runJson(clientScript, [
        'heartbeat',
        '--config',
        config,
        '--cap',
        'gpu,rust',
      ]);
      assert.equal(heartbeat.ok, true);
      assert.deepEqual(heartbeat.node.capabilities, ['gpu', 'rust']);

      const low = runJson(clientScript, [
        'task-create',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--title',
        'Low priority cleanup',
        '--intent',
        'intent-queue-1',
        '--priority',
        '1',
        '--files',
        'src/cleanup.ts',
      ]);
      const lowTask = low.task ?? low;
      assert.equal(lowTask.status, 'open');
      assert.equal(lowTask.priority, 1);
      assert.equal(lowTask.intentId, 'intent-queue-1');

      const high = runJson(clientScript, [
        'task-create',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--title',
        'High priority GPU render',
        '--intent',
        'intent-queue-1',
        '--priority',
        '10',
        '--require-cap',
        'gpu',
        '--prefer-agent',
        'claude',
        '--files',
        'src/engine.ts,src/scene.ts',
        '--description',
        'Render on the GPU node',
      ]);
      const highTask = high.task ?? high;
      assert.equal(highTask.title, 'High priority GPU render');
      assert.deepEqual(highTask.requiredCapabilities, ['gpu']);
      assert.equal(highTask.preferredAgent, 'claude');
      assert.deepEqual(highTask.filesHint, ['src/engine.ts', 'src/scene.ts']);
      assert.equal(highTask.description, 'Render on the GPU node');

      const ranked = runJson(clientScript, [
        'tasks',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--ranked',
      ]);
      assert.equal(ranked.tasks[0].id, highTask.id);
      assert.equal(ranked.tasks[1].id, lowTask.id);

      const suitable = runJson(clientScript, [
        'tasks',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--ranked',
        '--suitable',
        '--intent',
        'intent-queue-1',
      ]);
      assert.equal(suitable.tasks[0].id, highTask.id);
      assert.ok(suitable.tasks.some((task) => task.id === lowTask.id));

      // Human-readable ranked listing mentions both tasks.
      const rankedHuman = runOk(clientScript, [
        'tasks',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--ranked',
      ]);
      assert.match(rankedHuman.stdout, /High priority GPU render/);
      assert.match(rankedHuman.stdout, /Low priority cleanup/);

      const claimed = runJson(clientScript, [
        'task-claim-next',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--agent',
        'claude',
        '--intent',
        'intent-queue-1',
      ]);
      assert.equal(claimed.claimed, true);
      const claimedTask = claimed.task ?? claimed;
      assert.equal(claimedTask.id, highTask.id);
      assert.equal(claimedTask.status, 'claimed');
      assert.equal(claimedTask.assignedNodeId, saved.nodeId);
      assert.equal(claimedTask.assignedAgent, 'claude');
      assert.equal(typeof claimedTask.claimedAt, 'string');

      const completed = runJson(clientScript, [
        'task-complete',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--task',
        highTask.id,
        '--summary',
        'Rendered via CLI queue',
      ]);
      const completedTask = completed.task ?? completed;
      assert.equal(completedTask.status, 'completed');
      assert.equal(completedTask.resultSummary, 'Rendered via CLI queue');
      assert.equal(typeof completedTask.completedAt, 'string');

      const completedList = runJson(clientScript, [
        'tasks',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--status',
        'completed',
      ]);
      assert.deepEqual(
        completedList.tasks.map((task) => task.id),
        [highTask.id],
      );

      // Release-and-reclaim through the CLI on the remaining task.
      const claimedLow = runJson(clientScript, [
        'task-claim',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--task',
        lowTask.id,
        '--agent',
        'claude',
      ]);
      assert.equal((claimedLow.task ?? claimedLow).status, 'claimed');
      const released = runJson(clientScript, [
        'task-release',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--task',
        lowTask.id,
        '--reason',
        'waiting on assets',
      ]);
      const releasedTask = released.task ?? released;
      assert.equal(releasedTask.status, 'open');
      assert.equal(releasedTask.assignedNodeId, null);
      assert.equal(releasedTask.claimedAt, null);

      const reclaimed = runJson(clientScript, [
        'task-claim-next',
        '--config',
        config,
        '--project',
        'openclinxr',
        '--agent',
        'claude',
      ]);
      assert.equal(reclaimed.claimed, true);
      assert.equal((reclaimed.task ?? reclaimed).id, lowTask.id);

      const stopped = await stopServer(handle, 'SIGTERM');
      assert.equal(stopped.code, 0, `SIGTERM must shut down cleanly\n${handle.output()}`);
      handle = undefined;
    } finally {
      if (handle !== undefined && handle !== null) {
        await stopServer(handle, 'SIGKILL').catch(() => undefined);
      }
    }
  });

  test('CLI task leases: claim lease, stale listing, renew ownership, reclaim race', {
    timeout: 120000,
  }, async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const runAsync = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [clientScript, ...args], {
          cwd: repoRoot,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.once('error', (error) => resolve({ code: 1, stdout, stderr: `${stderr}${error}` }));
        child.once('close', (code) => resolve({ code, stdout, stderr }));
      });
    const root = makeTempRoot('lan-team-task-lease-');
    const dataDir = path.join(root, 'server-data');
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;
    let handle;
    try {
      handle = await startServer({ dataDir, port });
      const joinNode = (name) => {
        const pair = runJson(serverScript, [
          'pair',
          'create',
          '--server',
          url,
          '--advertise-url',
          url,
          '--data-dir',
          dataDir,
          '--ttl',
          '300',
        ]);
        const config = path.join(root, name, 'lan-node.json');
        runOk(joinScript, [
          '--server',
          url,
          '--code',
          pair.code,
          '--name',
          name,
          '--config',
          config,
          '--json',
        ]);
        return { config, saved: JSON.parse(readFileSync(config, 'utf8')) };
      };
      const a = joinNode('lease-a');
      const b = joinNode('lease-b');
      const configA = a.config;
      const configB = b.config;
      const savedA = a.saved;
      const savedB = b.saved;

      const createTask = (title, extra = []) => {
        const created = runJson(clientScript, [
          'task-create',
          '--config',
          configA,
          '--project',
          'openclinxr',
          '--title',
          title,
          ...extra,
        ]);
        return created.task ?? created;
      };

      // claim-next also stores a lease.
      const nextTask = createTask('lease via claim-next', ['--intent', 'intent-lease-next']);
      const claimedNext = runJson(clientScript, [
        'task-claim-next',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--agent',
        'claude',
        '--intent',
        'intent-lease-next',
        '--lease-ms',
        '2000',
      ]);
      assert.equal(claimedNext.claimed, true);
      const claimedNextTask = claimedNext.task ?? claimedNext;
      assert.equal(claimedNextTask.id, nextTask.id);
      assert.equal(claimedNextTask.leaseMs, 2000);
      assert.equal(typeof claimedNextTask.leaseExpiresAt, 'string');
      assert.equal(
        Date.parse(claimedNextTask.leaseExpiresAt) - Date.parse(claimedNextTask.claimedAt),
        2000,
      );
      assert.equal(claimedNextTask.stale, false);
      runJson(clientScript, [
        'task-complete',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        nextTask.id,
        '--summary',
        'claim-next lease done',
      ]);

      // Claim sets leaseMs/leaseExpiresAt; a different node may not renew.
      const leaseTask = createTask('lease lifecycle task');
      const claimedLease = runJson(clientScript, [
        'task-claim',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--agent',
        'claude',
        '--lease-ms',
        '60000',
      ]);
      let current = claimedLease.task ?? claimedLease;
      assert.equal(current.status, 'claimed');
      assert.equal(current.leaseMs, 60000);
      assert.equal(typeof current.leaseExpiresAt, 'string');
      assert.equal(Date.parse(current.leaseExpiresAt) - Date.parse(current.claimedAt), 60000);
      assert.equal(current.stale, false);

      const renewByOther = runScript(clientScript, [
        'task-renew',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--lease-ms',
        '120000',
        '--json',
      ]);
      assert.notEqual(renewByOther.code, 0);
      assert.match(`${renewByOther.stdout}\n${renewByOther.stderr}`, /403/);

      const renewed = runJson(clientScript, [
        'task-renew',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--lease-ms',
        '120000',
      ]);
      current = renewed.task ?? renewed;
      assert.equal(current.leaseMs, 120000);
      assert.ok(Date.parse(current.leaseExpiresAt) > Date.parse(claimedLease.task.claimedAt));
      assert.equal(current.version, (claimedLease.task ?? claimedLease).version + 1);
      assert.equal(current.stale, false);

      // Reclaim is rejected with 409 while the lease is still active.
      const earlyReclaim = runScript(clientScript, [
        'task-reclaim',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--agent',
        'codex',
        '--json',
      ]);
      assert.notEqual(earlyReclaim.code, 0);
      assert.match(`${earlyReclaim.stdout}\n${earlyReclaim.stderr}`, /409/);

      // Shorten the lease, then observe stale before and after expiry.
      const shortened = runJson(clientScript, [
        'task-renew',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--lease-ms',
        '1000',
      ]);
      current = shortened.task ?? shortened;
      assert.equal(current.leaseMs, 1000);
      assert.equal(current.version, (renewed.task ?? renewed).version + 1);
      const notYetStale = await api(url, '/api/lan/projects/openclinxr/tasks?stale=true', {
        token: savedA.token,
      });
      assert.equal(notYetStale.status, 200);
      assert.equal(
        notYetStale.body.tasks.some((task) => task.id === leaseTask.id),
        false,
      );

      await sleep(1300);

      const staleViaApi = await api(url, '/api/lan/projects/openclinxr/tasks?stale=true', {
        token: savedA.token,
      });
      assert.equal(staleViaApi.status, 200);
      const staleTask = staleViaApi.body.tasks.find((task) => task.id === leaseTask.id);
      assert.ok(staleTask !== undefined, 'expired claimed task must be listed as stale');
      assert.equal(staleTask.stale, true);

      const listed = runJson(clientScript, [
        'tasks',
        '--config',
        configA,
        '--project',
        'openclinxr',
      ]);
      const listedLeaseTask = listed.tasks.find((task) => task.id === leaseTask.id);
      assert.equal(listedLeaseTask.stale, true);

      const staleCli = runJson(clientScript, [
        'tasks',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--stale',
      ]);
      assert.ok(staleCli.tasks.some((task) => task.id === leaseTask.id));
      assert.ok(staleCli.tasks.every((task) => task.stale === true));
      const staleHuman = runOk(clientScript, [
        'tasks',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--stale',
      ]);
      assert.match(staleHuman.stdout, /lease lifecycle task/);
      assert.match(staleHuman.stdout, /stale=true/);

      // Concurrent reclaim race on a second expired task: exactly one wins.
      const raceTask = createTask('lease race task');
      runJson(clientScript, [
        'task-claim',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        raceTask.id,
        '--agent',
        'claude',
        '--lease-ms',
        '1000',
      ]);
      await sleep(1300);
      const raceAttempts = await Promise.all([
        runAsync([
          'task-reclaim',
          '--config',
          configA,
          '--project',
          'openclinxr',
          '--task',
          raceTask.id,
          '--agent',
          'claude',
          '--lease-ms',
          '60000',
          '--json',
        ]),
        runAsync([
          'task-reclaim',
          '--config',
          configB,
          '--project',
          'openclinxr',
          '--task',
          raceTask.id,
          '--agent',
          'codex',
          '--lease-ms',
          '60000',
          '--json',
        ]),
      ]);
      const winners = raceAttempts.filter((attempt) => attempt.code === 0);
      const losers = raceAttempts.filter((attempt) => attempt.code !== 0);
      assert.equal(winners.length, 1, JSON.stringify(raceAttempts));
      assert.equal(losers.length, 1, JSON.stringify(raceAttempts));
      assert.match(`${losers[0].stdout}\n${losers[0].stderr}`, /409/);
      const raceWinner = JSON.parse(winners[0].stdout);
      const raceWinnerTask = raceWinner.task ?? raceWinner;
      assert.equal(raceWinnerTask.status, 'claimed');
      assert.equal(raceWinnerTask.leaseMs, 60000);
      assert.equal(raceWinnerTask.stale, false);
      assert.equal(raceWinnerTask.version, 3);
      if (raceWinnerTask.assignedNodeId === savedA.nodeId) {
        assert.equal(raceWinnerTask.assignedAgent, 'claude');
      } else {
        assert.equal(raceWinnerTask.assignedNodeId, savedB.nodeId);
        assert.equal(raceWinnerTask.assignedAgent, 'codex');
      }

      // The first expired task now reclaims successfully for B, and the
      // previous claiming node may no longer renew it.
      const versionBeforeReclaim = staleTask.version ?? listedLeaseTask.version;
      const reclaimedLease = runJson(clientScript, [
        'task-reclaim',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--agent',
        'codex',
        '--lease-ms',
        '60000',
      ]);
      current = reclaimedLease.task ?? reclaimedLease;
      assert.equal(current.status, 'claimed');
      assert.equal(current.assignedNodeId, savedB.nodeId);
      assert.equal(current.assignedAgent, 'codex');
      assert.equal(current.leaseMs, 60000);
      assert.equal(current.stale, false);
      assert.equal(current.version, versionBeforeReclaim + 1);

      const staleRenew = runScript(clientScript, [
        'task-renew',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--lease-ms',
        '60000',
        '--json',
      ]);
      assert.notEqual(staleRenew.code, 0);
      assert.match(`${staleRenew.stdout}\n${staleRenew.stderr}`, /403/);

      const renewedByNewOwner = runJson(clientScript, [
        'task-renew',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--lease-ms',
        '120000',
      ]);
      current = renewedByNewOwner.task ?? renewedByNewOwner;
      assert.equal(current.leaseMs, 120000);
      assert.equal(current.version, (reclaimedLease.task ?? reclaimedLease).version + 1);

      // Invalid lease values are rejected by the API on claim paths.
      const invalidTaskResponse = await api(url, '/api/lan/projects/openclinxr/tasks', {
        method: 'POST',
        token: savedA.token,
        body: { title: 'invalid lease task' },
      });
      assert.equal(invalidTaskResponse.status, 201);
      const invalidTask = invalidTaskResponse.body.task;
      for (const badLeaseMs of [0, 999, 86400001]) {
        const badClaim = await api(
          url,
          `/api/lan/projects/openclinxr/tasks/${invalidTask.id}/claim`,
          {
            method: 'POST',
            token: savedA.token,
            body: { leaseMs: badLeaseMs },
          },
        );
        assert.equal(badClaim.status, 400, `leaseMs=${badLeaseMs}`);
        assert.equal(badClaim.body.error, 'VALIDATION_ERROR');
      }
      const badClaimNext = await api(url, '/api/lan/projects/openclinxr/tasks/claim-next', {
        method: 'POST',
        token: savedA.token,
        body: { leaseMs: 0 },
      });
      assert.equal(badClaimNext.status, 400);

      // --release returns an expired task to open; a non-claimed renew is 409.
      const shortenedAgain = runJson(clientScript, [
        'task-renew',
        '--config',
        configB,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--lease-ms',
        '1000',
      ]);
      await sleep(1300);
      const releasedStale = runJson(clientScript, [
        'task-reclaim',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--release',
      ]);
      current = releasedStale.task ?? releasedStale;
      assert.equal(current.status, 'open');
      assert.equal(current.assignedNodeId, null);
      assert.equal(current.assignedAgent, null);
      assert.equal(current.claimedAt, null);
      assert.equal(current.leaseMs, null);
      assert.equal(current.leaseExpiresAt, null);
      assert.equal(current.stale, false);
      assert.equal(current.version, (shortenedAgain.task ?? shortenedAgain).version + 1);

      const renewOpen = runScript(clientScript, [
        'task-renew',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--task',
        leaseTask.id,
        '--json',
      ]);
      assert.notEqual(renewOpen.code, 0);
      assert.match(`${renewOpen.stdout}\n${renewOpen.stderr}`, /409/);

      // History is preserved: reclaim/renew events are appended, not rewritten.
      const polled = runJson(clientScript, [
        'poll',
        '--config',
        configA,
        '--project',
        'openclinxr',
        '--since',
        '0',
      ]);
      const eventTypes = polled.events.map((event) => event.type);
      assert.ok(eventTypes.includes('task_claimed'));
      assert.ok(eventTypes.includes('task_renewed'));
      assert.ok(eventTypes.includes('task_reclaimed'));

      const stopped = await stopServer(handle, 'SIGTERM');
      assert.equal(stopped.code, 0, `SIGTERM must shut down cleanly\n${handle.output()}`);
      handle = undefined;
    } finally {
      if (handle !== undefined && handle !== null) {
        await stopServer(handle, 'SIGKILL').catch(() => undefined);
      }
    }
  });

  test('getTeamOverview + GET /api/team/overview: active/stale nodes, expired vs active leases, file claims, secret redaction', {
    timeout: 60000,
  }, async () => {
    const root = makeTempRoot('lan-team-overview-unit-');
    const dataDir = path.join(root, 'server-data');
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    let currentMs = t0;
    const ownerToken = 'im_lan_owner_overview_test_token';
    const server = createLanTeamServer({
      dataDir,
      port: 0,
      seedProjects: ['openclinxr'],
      ownerToken,
      now: () => currentMs,
    });
    await server.listen();
    const url = server.url;
    const agent = (id) => ({
      id,
      displayName: id,
      installed: true,
      signedIn: true,
      authSource: 'local-subscription',
      binaryPath: `/opt/${id}`,
      version: '1.0.0',
      canDelegate: true,
    });
    const joinWorker = async (nodeName, hostname, agents) => {
      const pairing = await api(url, '/api/lan/pair', {
        method: 'POST',
        token: ownerToken,
        body: {},
      });
      assert.equal(pairing.status, 201);
      const exchange = await api(url, '/api/lan/pair/exchange', {
        method: 'POST',
        body: {
          code: pairing.body.code,
          nodeName,
          hostname,
          platform: 'darwin',
          arch: 'arm64',
          agents,
        },
      });
      assert.equal(exchange.status, 201);
      return { nodeId: exchange.body.nodeId, token: exchange.body.token };
    };
    try {
      // Worker A joins at T0 and never heartbeats again (stale later);
      // worker B joins 20 minutes later and heartbeats with capacity.
      const staleWorker = await joinWorker('stale-mac', 'stale-host.local', [agent('claude')]);
      currentMs = t0 + 20 * 60 * 1000;
      const freshWorker = await joinWorker('fresh-mac', 'fresh-host.local', [
        agent('claude'),
        agent('codex'),
      ]);
      const capacity = {
        updatedAt: '2026-01-01T00:20:00.000Z',
        hostname: 'fresh-host.local',
        cpuCount: 12,
        loadAvg1m: 1.5,
        freeMemMb: 4096,
        totalMemMb: 16384,
        diskFreeGb: 100,
        quiesced: false,
        activeSlots: 1,
        waitingJobs: 2,
        pools: [{ pool: 'heavy', size: 2, active: 1, waiting: 2 }],
      };
      const heartbeat = await api(url, `/api/lan/nodes/${freshWorker.nodeId}/heartbeat`, {
        method: 'POST',
        token: freshWorker.token,
        body: { agents: [agent('claude'), agent('codex')], capacity },
      });
      assert.equal(heartbeat.status, 200);

      const createTask = async (title) => {
        const created = await api(url, '/api/lan/projects/openclinxr/tasks', {
          method: 'POST',
          token: ownerToken,
          body: { title },
        });
        assert.equal(created.status, 201);
        return created.body.task;
      };
      const claimTask = async (task, leaseMs, agentId = 'claude') => {
        const claimed = await api(url, `/api/lan/projects/openclinxr/tasks/${task.id}/claim`, {
          method: 'POST',
          token: freshWorker.token,
          body: { agentId, leaseMs },
        });
        assert.equal(claimed.status, 200);
        return claimed.body.task;
      };
      await createTask('overview open task');
      await claimTask(await createTask('overview active claimed'), 3600000);
      await claimTask(await createTask('overview short lease'), 1000);
      const doneTask = await claimTask(await createTask('overview done'), 3600000);
      assert.equal(
        (
          await api(url, `/api/lan/projects/openclinxr/tasks/${doneTask.id}/complete`, {
            method: 'POST',
            token: freshWorker.token,
            body: { summary: 'done' },
          })
        ).status,
        200,
      );
      const failedTask = await claimTask(await createTask('overview failed'), 3600000, 'codex');
      assert.equal(
        (
          await api(url, `/api/lan/projects/openclinxr/tasks/${failedTask.id}/complete`, {
            method: 'POST',
            token: freshWorker.token,
            body: { status: 'failed', summary: 'it broke' },
          })
        ).status,
        200,
      );

      const fileClaim = await api(url, '/api/lan/projects/openclinxr/claims', {
        method: 'POST',
        token: freshWorker.token,
        body: {
          branch: 'feat/overview',
          files: ['src/a.ts', 'src/b.ts'],
          agentId: 'claude',
          worktree: '/tmp/overview-wt',
        },
      });
      assert.equal(fileClaim.status, 201);
      const proposal = await api(url, '/api/lan/projects/openclinxr/intent-proposals', {
        method: 'POST',
        token: freshWorker.token,
        body: { title: 'Overview proposal', rationale: 'reason', agentId: 'claude' },
      });
      assert.equal(proposal.status, 201);

      // The overview route is authenticated: anonymous/bogus callers get 401.
      assert.equal((await api(url, '/api/team/overview')).status, 401);
      assert.equal((await api(url, '/api/team/overview', { token: 'im_lan_bogus' })).status, 401);

      const overviewResponse = await api(url, '/api/team/overview', { token: ownerToken });
      assert.equal(overviewResponse.status, 200);
      const overview = overviewResponse.body;
      assert.equal(overview.generatedAt, new Date(currentMs).toISOString());
      // Enveloped alias matches the direct top-level fields, and the
      // map-style projectsById mirrors the projects array.
      assert.equal(overview.overview.generatedAt, overview.generatedAt);
      assert.deepEqual(overview.overview.totals, overview.totals);
      assert.equal(overview.projectsById.openclinxr.open, 1);
      assert.equal(overview.projectsById.openclinxr.projectId, 'openclinxr');
      assert.equal(overview.nodes.total, 2);
      assert.equal(overview.nodes.online, 1);
      assert.equal(overview.nodes.stale, 1);
      const staleItem = overview.nodes.items.find((item) => item.nodeId === staleWorker.nodeId);
      assert.equal(staleItem.label, 'stale-mac');
      assert.equal(staleItem.hostname, 'stale-host.local');
      assert.equal(staleItem.role, 'agent-worker');
      assert.equal(staleItem.stale, true);
      assert.equal(staleItem.online, false);
      assert.equal(staleItem.agentsCount, 1);
      assert.equal(Object.hasOwn(staleItem, 'capacity'), false);
      const freshItem = overview.nodes.items.find((item) => item.nodeId === freshWorker.nodeId);
      assert.equal(freshItem.label, 'fresh-mac');
      assert.equal(freshItem.stale, false);
      assert.equal(freshItem.online, true);
      assert.equal(freshItem.agentsCount, 2);
      assert.equal(freshItem.capacity.cpuCount, 12);
      assert.equal(freshItem.capacity.activeSlots, 1);
      assert.deepEqual(freshItem.capacity.pools, [
        { pool: 'heavy', size: 2, active: 1, waiting: 2 },
      ]);

      const projectList = await api(url, '/api/lan/projects', { token: ownerToken });
      const listedProject = projectList.body.projects.find(
        (project) => project.id === 'openclinxr',
      );
      const project = overview.projects.find((entry) => entry.projectId === 'openclinxr');
      assert.ok(project !== undefined);
      assert.equal(project.open, 1);
      assert.equal(project.claimed, 2);
      assert.equal(project.expiredLeases, 0);
      assert.equal(project.completed, 1);
      assert.equal(project.failed, 1);
      assert.equal(project.activeFileClaims, 1);
      assert.equal(project.claimedFilesCount, 2);
      assert.equal(project.openProposals, 1);
      assert.equal(project.latestEventSeq, listedProject.latestSeq);
      assert.deepEqual(overview.totals, {
        open: 1,
        deferred: 0,
        claimed: 2,
        expiredLeases: 0,
        completed: 1,
        failed: 1,
        activeFileClaims: 1,
        claimedFilesCount: 2,
        openProposals: 1,
      });

      // Secret redaction: no owner/node token or persisted token hash leaks.
      const serialized = JSON.stringify(overview);
      assert.equal(serialized.includes(ownerToken), false);
      assert.equal(serialized.includes(staleWorker.token), false);
      assert.equal(serialized.includes(freshWorker.token), false);
      assert.equal(serialized.includes('tokenHash'), false);
      const persisted = JSON.parse(readFileSync(path.join(dataDir, 'lan-state.json'), 'utf8'));
      for (const node of persisted.nodes) {
        assert.equal(serialized.includes(node.tokenHash), false);
      }

      // Explicit nowMs past the short lease: it moves claimed -> expiredLeases,
      // the long lease stays claimed, and freshness is evaluated at that time.
      const later = server.getTeamOverview(currentMs + 2000);
      assert.equal(
        server.getTeamOverview({ nowMs: currentMs + 2000 }).generatedAt,
        new Date(currentMs + 2000).toISOString(),
      );
      const laterProject = later.projects.find((entry) => entry.projectId === 'openclinxr');
      assert.equal(laterProject.claimed, 1);
      assert.equal(laterProject.expiredLeases, 1);
      assert.equal(later.totals.claimed, 1);
      assert.equal(later.totals.expiredLeases, 1);
      assert.equal(later.nodes.online, 1);
      assert.equal(later.nodes.stale, 1);

      // Past the node-staleness window both nodes are stale.
      const muchLater = server.getTeamOverview(currentMs + 15 * 60_000 + 1000);
      assert.equal(muchLater.nodes.total, 2);
      assert.equal(muchLater.nodes.online, 0);
      assert.equal(muchLater.nodes.stale, 2);
      assert.ok(muchLater.nodes.items.every((item) => item.stale === true));
    } finally {
      await server.close().catch(() => undefined);
    }
  });

  test('CLI overview: lan-client overview (--json and human) and lan-server overview', {
    timeout: 120000,
  }, async () => {
    const root = makeTempRoot('lan-team-overview-cli-');
    const dataDir = path.join(root, 'server-data');
    const port = await getFreePort();
    const url = `http://127.0.0.1:${port}`;
    let handle;
    try {
      handle = await startServer({ dataDir, port });
      const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
      const pair = runJson(serverScript, [
        'pair',
        'create',
        '--server',
        url,
        '--advertise-url',
        url,
        '--data-dir',
        dataDir,
        '--ttl',
        '300',
      ]);
      const config = path.join(root, 'overview-worker', 'lan-node.json');
      runOk(joinScript, [
        '--server',
        url,
        '--code',
        pair.code,
        '--name',
        'overview-worker',
        '--config',
        config,
        '--json',
      ]);
      const saved = JSON.parse(readFileSync(config, 'utf8'));

      assert.equal((await api(url, '/api/team/overview')).status, 401);

      // Deterministic state: 1 open + 1 actively claimed task, 1 active
      // file claim (1 file), and 1 open proposal on openclinxr.
      const openTask = await api(url, '/api/lan/projects/openclinxr/tasks', {
        method: 'POST',
        token: saved.token,
        body: { title: 'overview cli open' },
      });
      assert.equal(openTask.status, 201);
      const claimedTaskCreate = await api(url, '/api/lan/projects/openclinxr/tasks', {
        method: 'POST',
        token: saved.token,
        body: { title: 'overview cli claimed' },
      });
      assert.equal(claimedTaskCreate.status, 201);
      const claimed = await api(
        url,
        `/api/lan/projects/openclinxr/tasks/${claimedTaskCreate.body.task.id}/claim`,
        { method: 'POST', token: saved.token, body: { agentId: 'claude', leaseMs: 3600000 } },
      );
      assert.equal(claimed.status, 200);
      const fileClaim = await api(url, '/api/lan/projects/openclinxr/claims', {
        method: 'POST',
        token: saved.token,
        body: {
          branch: 'feat/overview-cli',
          files: ['src/overview.ts'],
          agentId: 'claude',
          worktree: '/tmp/overview-cli-wt',
        },
      });
      assert.equal(fileClaim.status, 201);
      const proposal = await api(url, '/api/lan/projects/openclinxr/intent-proposals', {
        method: 'POST',
        token: saved.token,
        body: { title: 'Overview CLI proposal', rationale: 'reason', agentId: 'claude' },
      });
      assert.equal(proposal.status, 201);

      // lan-client overview --json prints the raw overview.
      const overviewJson = runJson(clientScript, ['overview', '--config', config]);
      assert.equal(typeof overviewJson.generatedAt, 'string');
      assert.equal(overviewJson.overview.generatedAt, overviewJson.generatedAt);
      assert.equal(overviewJson.overview.totals.open, overviewJson.totals.open);
      assert.equal(overviewJson.projectsById.openclinxr.open, 1);
      assert.ok(Number.isFinite(Date.parse(overviewJson.generatedAt)));
      assert.equal(overviewJson.nodes.total, 1);
      assert.equal(overviewJson.nodes.online, 1);
      assert.equal(overviewJson.nodes.stale, 0);
      assert.equal(overviewJson.nodes.items[0].nodeId, saved.nodeId);
      assert.equal(overviewJson.nodes.items[0].stale, false);
      const cliProject = overviewJson.projects.find(
        (project) => project.projectId === 'openclinxr',
      );
      assert.ok(cliProject !== undefined);
      assert.equal(cliProject.open, 1);
      assert.equal(cliProject.claimed, 1);
      assert.equal(cliProject.expiredLeases, 0);
      assert.equal(cliProject.completed, 0);
      assert.equal(cliProject.failed, 0);
      assert.equal(cliProject.activeFileClaims, 1);
      assert.equal(cliProject.claimedFilesCount, 1);
      assert.equal(cliProject.openProposals, 1);
      assert.ok(cliProject.latestEventSeq > 0);
      assert.equal(overviewJson.totals.open, 1);
      assert.equal(overviewJson.totals.claimed, 1);
      assert.equal(overviewJson.totals.activeFileClaims, 1);
      assert.equal(JSON.stringify(overviewJson).includes(saved.token), false);
      assert.equal(JSON.stringify(overviewJson).includes(ownerToken), false);

      // Human-readable dashboard: concise, sanitized, no credentials.
      const human = runOk(clientScript, ['overview', '--config', config]);
      assert.match(human.stdout, /Team overview at /);
      assert.match(human.stdout, /Nodes: 1 total, 1 online, 0 stale/);
      assert.match(human.stdout, /overview-worker/);
      assert.match(human.stdout, /openclinxr/);
      assert.match(human.stdout, /Totals: open=1 claimed=1/);
      assert.equal(human.stdout.includes(saved.token), false);
      assert.equal(human.stdout.includes(ownerToken), false);

      // Owner-side lan-server overview reaches the same endpoint.
      const serverOverview = runJson(serverScript, [
        'overview',
        '--server',
        url,
        '--data-dir',
        dataDir,
      ]);
      assert.equal(serverOverview.totals.open, 1);
      assert.equal(serverOverview.overview.totals.open, 1);
      assert.equal(serverOverview.totals.claimed, 1);
      assert.equal(serverOverview.nodes.total, 1);
      const serverHuman = runOk(serverScript, ['overview', '--server', url, '--data-dir', dataDir]);
      assert.match(serverHuman.stdout, /Team overview at /);
      assert.match(serverHuman.stdout, /Totals:/);

      const stopped = await stopServer(handle, 'SIGTERM');
      assert.equal(stopped.code, 0, `SIGTERM must shut down cleanly\n${handle.output()}`);
      handle = undefined;
    } finally {
      if (handle !== undefined && handle !== null) {
        await stopServer(handle, 'SIGKILL').catch(() => undefined);
      }
    }
  });

  test('docs make encrypted direct LAN the primary path and keep loopback + SSH tunnel an alternative', () => {
    const docs = readFileSync(path.join(repoRoot, 'docs', 'lan-team-setup.md'), 'utf8');
    // Primary: Encrypted Direct LAN (Auto-TLS + Certificate Pinning).
    assert.ok(docs.includes('Encrypted Direct LAN (Auto-TLS + Certificate Pinning)'));
    assert.ok(docs.includes('serve --lan --port 4310'));
    assert.ok(docs.includes('node scripts/lan-join.mjs --server https://<m1-lan-ip>:4310'));
    assert.ok(docs.includes('--tls-cert <base64url-der>'));
    assert.ok(docs.includes('rejectUnauthorized: true'));
    assert.ok(docs.includes('--tls-pin sha256:'));
    assert.ok(docs.includes('pair create'));
    // Still documented: loopback + SSH tunnel alternative.
    assert.ok(
      docs.includes(
        'ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4310:127.0.0.1:4310 <m1-host>',
      ),
      docs.slice(0, 400),
    );
    assert.ok(docs.includes('--server http://127.0.0.1:4310'));
    assert.ok(docs.includes('serve --port 4310'));
    // Still documented: plaintext LAN only as an explicit insecure fallback.
    assert.ok(docs.includes('--allow-insecure-lan-http'));
    assert.ok(docs.includes('--no-tls'));
    assert.ok(docs.includes('cleartext'));
    assert.ok(docs.includes('http://192.168.1.42:4310') || docs.includes('192.168.1.42'));
  });
});
