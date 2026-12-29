import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(scriptsDir);
const joinScript = path.join(scriptsDir, 'lan-join.mjs');
const tempRoots = [];
const STUB_TOKEN = 'im_lan_stub_token_for_join_config_test';
const EXISTING_TOKEN = 'im_lan_existing_token_must_not_print';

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

function modeOf(target) {
  return statSync(target).mode & 0o777;
}

// Async spawn (not spawnSync): the stub server lives in this process, so a
// synchronous wait would block it from answering the pairing exchange.
function runJoin(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [joinScript, ...args], {
      cwd: repoRoot,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 60000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        stderr += '\n<lan-join timed out>';
      }
      resolve({ code, stdout, stderr });
    });
  });
}

// Local stub coordinator: counts every request and answers the pairing
// exchange with a fixed credential, so tests can prove whether (and how
// often) lan-join contacted the server.
async function startStubServer() {
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount += 1;
    req.on('data', () => undefined);
    req.on('end', () => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method === 'POST' && pathname === '/api/lan/pair/exchange') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            credentials: { nodeId: 'node_stub_1', token: STUB_TOKEN, role: 'agent-worker' },
            nodeId: 'node_stub_1',
            token: STUB_TOKEN,
            role: 'agent-worker',
            projects: [],
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'NOT_FOUND', message: 'Route not found' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', 'stub server must have a port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requestCount: () => requestCount,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('lan-join config safety', () => {
  test('--help documents --force', async () => {
    const result = await runJoin(['--help']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /--force/);
    assert.match(result.stdout, /--config <path>/);
  });

  test('refuses to overwrite an existing config before any network request', async () => {
    const stub = await startStubServer();
    try {
      const root = makeTempRoot('lan-join-existing-');
      const configDir = path.join(root, 'node');
      mkdirSync(configDir, { recursive: true });
      const configPath = path.join(configDir, 'lan-node.json');
      const original = `${JSON.stringify(
        {
          serverUrl: 'http://127.0.0.1:4310',
          nodeId: 'node_old',
          token: EXISTING_TOKEN,
          role: 'agent-worker',
        },
        null,
        2,
      )}\n`;
      writeFileSync(configPath, original, { mode: 0o600 });

      const result = await runJoin([
        '--server',
        stub.url,
        '--code',
        'pairing-code-123',
        '--name',
        'worker',
        '--config',
        configPath,
        '--json',
      ]);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.notEqual(result.code, 0, output);
      assert.equal(stub.requestCount(), 0, 'no pairing exchange may be sent');
      assert.equal(readFileSync(configPath, 'utf8'), original);
      assert.ok(output.includes(configPath), output);
      assert.match(output, /--config <other path>/);
      assert.match(output, /--force/);
      assert.equal(output.includes(EXISTING_TOKEN), false);
      assert.equal(output.includes(STUB_TOKEN), false);
    } finally {
      await stub.close();
    }
  });

  test('refuses before any network request when the config parent is a file', async () => {
    const stub = await startStubServer();
    try {
      const root = makeTempRoot('lan-join-blocked-parent-');
      const blocker = path.join(root, 'blocker');
      writeFileSync(blocker, 'not a directory\n');
      const configPath = path.join(blocker, 'lan-node.json');

      const result = await runJoin([
        '--server',
        stub.url,
        '--code',
        'pairing-code-123',
        '--name',
        'worker',
        '--config',
        configPath,
        '--json',
      ]);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.notEqual(result.code, 0, output);
      assert.equal(stub.requestCount(), 0, 'no pairing exchange may be sent');
      assert.ok(output.includes(configPath), output);
      assert.match(output, /has not been redeemed/);
      assert.equal(existsSync(configPath), false);
      assert.equal(readFileSync(blocker, 'utf8'), 'not a directory\n');
      assert.equal(output.includes(STUB_TOKEN), false);
    } finally {
      await stub.close();
    }
  });

  test('refuses before any network request when the config directory is read-only', {
    skip:
      typeof process.getuid === 'function' && process.getuid() === 0
        ? 'root bypasses directory permissions'
        : false,
  }, async () => {
    const stub = await startStubServer();
    const root = makeTempRoot('lan-join-readonly-');
    const configDir = path.join(root, 'node');
    mkdirSync(configDir, { recursive: true });
    chmodSync(configDir, 0o555);
    try {
      const configPath = path.join(configDir, 'lan-node.json');
      const result = await runJoin([
        '--server',
        stub.url,
        '--code',
        'pairing-code-123',
        '--name',
        'worker',
        '--config',
        configPath,
        '--json',
      ]);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.notEqual(result.code, 0, output);
      assert.equal(stub.requestCount(), 0, 'no pairing exchange may be sent');
      assert.ok(output.includes(configPath), output);
      assert.match(output, /has not been redeemed/);
      assert.equal(existsSync(configPath), false);
      assert.deepEqual(readdirSync(configDir), []);
    } finally {
      chmodSync(configDir, 0o755);
      await stub.close();
    }
  });

  test('--force replaces an existing config with mode 0600 and omits the token from --json', async () => {
    const stub = await startStubServer();
    try {
      const root = makeTempRoot('lan-join-force-');
      const configDir = path.join(root, 'node');
      mkdirSync(configDir, { recursive: true });
      chmodSync(configDir, 0o755);
      const configPath = path.join(configDir, 'lan-node.json');
      writeFileSync(
        configPath,
        `${JSON.stringify(
          {
            serverUrl: 'http://127.0.0.1:4310',
            nodeId: 'node_old',
            token: EXISTING_TOKEN,
            role: 'agent-worker',
          },
          null,
          2,
        )}\n`,
        { mode: 0o644 },
      );

      const result = await runJoin([
        '--server',
        stub.url,
        '--code',
        'pairing-code-123',
        '--name',
        'worker',
        '--config',
        configPath,
        '--force',
        '--json',
      ]);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.code, 0, output);
      assert.equal(stub.requestCount(), 1);
      const saved = JSON.parse(readFileSync(configPath, 'utf8'));
      assert.equal(saved.token, STUB_TOKEN);
      assert.equal(saved.nodeId, 'node_stub_1');
      assert.equal(saved.serverUrl, stub.url);
      assert.equal(modeOf(configPath), 0o600);
      // A pre-existing directory is never chmodded, and no temp or probe
      // files are left behind after the atomic write.
      assert.equal(modeOf(configDir), 0o755);
      assert.deepEqual(readdirSync(configDir), ['lan-node.json']);
      const outputJson = JSON.parse(result.stdout);
      assert.equal(Object.hasOwn(outputJson, 'token'), false);
      assert.equal(output.includes(STUB_TOKEN), false);
      assert.equal(output.includes(EXISTING_TOKEN), false);
    } finally {
      await stub.close();
    }
  });

  test('creates a new config directory with mode 0700', async () => {
    const stub = await startStubServer();
    try {
      const root = makeTempRoot('lan-join-new-dir-');
      const configDir = path.join(root, 'fresh', 'node');
      const configPath = path.join(configDir, 'lan-node.json');

      const result = await runJoin([
        '--server',
        stub.url,
        '--code',
        'pairing-code-123',
        '--name',
        'worker',
        '--config',
        configPath,
        '--json',
      ]);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.code, 0, output);
      assert.equal(stub.requestCount(), 1);
      assert.equal(modeOf(configDir), 0o700);
      assert.equal(modeOf(configPath), 0o600);
      assert.deepEqual(readdirSync(configDir), ['lan-node.json']);
      assert.equal(output.includes(STUB_TOKEN), false);
    } finally {
      await stub.close();
    }
  });
});
