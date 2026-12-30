import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.mjs');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, predicate, timeoutMs = 20_000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      if (predicate()) {
        return;
      }
    } catch (error) {
      // A stdout chunk may split a line; keep polling until it is whole.
      lastError = error;
    }
    await delay(10);
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`timed out waiting for ${label}${detail}`);
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

function rpcResult(id, result = { ok: true }) {
  return { jsonrpc: '2.0', id, result };
}

async function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('error', () => {});
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      const entry = { method: req.method, url: req.url, headers: req.headers, raw, body };
      requests.push(entry);
      try {
        handler(req, res, entry, requests.length);
      } catch {
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end();
      }
    });
  });
  server.on('clientError', (_error, socket) => {
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    server,
    requests,
    url: `http://127.0.0.1:${port}/api/mcp`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function closedPortUrl() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/api/mcp`;
}

function spawnBridge(url, { token } = {}) {
  const env = { ...process.env, INTENTMEANS_MCP_URL: url };
  if (token === undefined) {
    delete env.INTENTMEANS_TOKEN;
  } else {
    env.INTENTMEANS_TOKEN = token;
  }
  const proc = spawn(process.execPath, [scriptPath], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = { proc, stdout: '', stderr: '' };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    state.stdout += chunk;
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    state.stderr += chunk;
  });
  state.exit = new Promise((resolve) => {
    proc.once('exit', (code, signal) => resolve({ code, signal }));
  });
  state.lines = () => state.stdout.split('\n').filter((line) => line.trim().length > 0);
  state.parsedLines = () => state.lines().map((line) => JSON.parse(line));
  state.writeLine = (value) => {
    proc.stdin.write(typeof value === 'string' ? `${value}\n` : `${JSON.stringify(value)}\n`);
  };
  return state;
}

async function stopBridge(state) {
  if (state.proc.exitCode === null) {
    state.proc.stdin.end();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, 20_000);
    });
    await Promise.race([state.exit, timeout]);
    clearTimeout(timer);
    if (state.proc.exitCode === null) {
      state.proc.kill('SIGKILL');
    }
  }
  return state.exit;
}

async function waitForLines(state, count) {
  await waitFor(`${count} stdout line(s)`, () => state.parsedLines().length >= count);
}

describe('scripts/mcp-stdio.mjs', () => {
  test('fetch failure replies with the request id and keeps serving', async () => {
    const url = await closedPortUrl();
    const state = spawnBridge(url);
    try {
      // A notification to a dead server must produce nothing on stdout.
      state.writeLine({ jsonrpc: '2.0', method: 'notifications/initialized' });
      state.writeLine({ jsonrpc: '2.0', id: 1, method: 'ping' });
      await waitForLines(state, 1);
      state.writeLine({ jsonrpc: '2.0', id: 'req-2', method: 'ping' });
      await waitForLines(state, 2);

      const [first, second] = state.parsedLines();
      assert.equal(first.jsonrpc, '2.0');
      assert.equal(first.id, 1);
      assert.equal(typeof first.error.code, 'number');
      assert.match(first.error.message, /unreachable|fetch/i);
      assert.equal(second.id, 'req-2');
      assert.equal(second.error.code, first.error.code);
      assert.equal(state.proc.exitCode, null, 'bridge must still be running');
      assert.ok(!state.stdout.includes('\n\n'), 'no blank lines on stdout');
      assert.ok(state.stdout.endsWith('\n'));
    } finally {
      const { code } = await stopBridge(state);
      assert.equal(code, 0);
      assert.equal(state.parsedLines().length, 2);
    }
  });

  test('recovers after a failed request and serves the next one', async () => {
    const server = await startServer((req, res, entry, count) => {
      if (count === 1) {
        req.socket.destroy();
        return;
      }
      sendJson(res, 200, rpcResult(entry.body?.id ?? null));
    });
    const state = spawnBridge(server.url);
    try {
      state.writeLine({ jsonrpc: '2.0', id: 1, method: 'ping' });
      await waitForLines(state, 1);
      const [first] = state.parsedLines();
      assert.equal(first.id, 1);
      assert.match(first.error.message, /unreachable|fetch/i);
      assert.equal(state.proc.exitCode, null);

      state.writeLine({ jsonrpc: '2.0', id: 2, method: 'ping' });
      await waitForLines(state, 2);
      assert.deepEqual(state.parsedLines()[1], rpcResult(2));
    } finally {
      await stopBridge(state);
      await server.close();
    }
  });

  test('valid JSON-RPC bodies pass through as one line, even on non-2xx', async () => {
    const server = await startServer((_req, res, entry) => {
      const id = entry.body?.id ?? null;
      if (entry.body?.method === 'explode') {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: 'boom', data: { x: 1 } },
        });
        return;
      }
      if (entry.body?.method === 'pretty') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rpcResult(id, { pretty: true }), null, 2));
        return;
      }
      sendJson(res, 200, rpcResult(id));
    });
    const state = spawnBridge(server.url, { token: 'test-token-123' });
    try {
      state.writeLine({ jsonrpc: '2.0', id: 'a', method: 'ping' });
      await waitForLines(state, 1);
      state.writeLine({ jsonrpc: '2.0', id: 'b', method: 'explode' });
      await waitForLines(state, 2);
      state.writeLine({ jsonrpc: '2.0', id: 'c', method: 'pretty' });
      await waitForLines(state, 3);

      const lines = state.parsedLines();
      assert.deepEqual(lines[0], rpcResult('a'));
      assert.deepEqual(lines[1], {
        jsonrpc: '2.0',
        id: 'b',
        error: { code: -32000, message: 'boom', data: { x: 1 } },
      });
      assert.deepEqual(lines[2], rpcResult('c', { pretty: true }));
      assert.equal(state.lines().length, 3, 'pretty upstream body must become one line');
      assert.equal(server.requests[0].headers.authorization, 'Bearer test-token-123');
    } finally {
      await stopBridge(state);
      await server.close();
    }
  });

  test('non-JSON-RPC responses become JSON-RPC errors carrying the HTTP status', async () => {
    const server = await startServer((_req, res, entry) => {
      if (entry.body?.method === 'apiDown') {
        sendJson(res, 503, { error: 'UNAVAILABLE', message: 'runtime unavailable' });
        return;
      }
      if (entry.body?.method === 'htmlDown') {
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end('<html><body>bad gateway</body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('not json at all');
    });
    const state = spawnBridge(server.url);
    try {
      state.writeLine({ jsonrpc: '2.0', id: 7, method: 'apiDown' });
      await waitForLines(state, 1);
      state.writeLine({ jsonrpc: '2.0', id: 'html-1', method: 'htmlDown' });
      await waitForLines(state, 2);
      state.writeLine({ jsonrpc: '2.0', id: 9, method: 'plainOk' });
      await waitForLines(state, 3);

      const lines = state.parsedLines();
      assert.equal(lines[0].id, 7);
      assert.match(lines[0].error.message, /503/);
      assert.match(lines[0].error.message, /runtime unavailable/);
      assert.equal(lines[1].id, 'html-1');
      assert.match(lines[1].error.message, /502/);
      assert.equal(lines[2].id, 9);
      assert.match(lines[2].error.message, /200/);
      for (const line of lines) {
        assert.equal(line.jsonrpc, '2.0');
        assert.equal(line.error.code, -32603);
      }
    } finally {
      await stopBridge(state);
      await server.close();
    }
  });

  test('notifications and empty bodies write nothing to stdout', async () => {
    const server = await startServer((_req, res, entry) => {
      if (entry.body?.method === 'notifications/empty') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (entry.body?.method === 'notifications/withBody') {
        sendJson(res, 200, rpcResult(null));
        return;
      }
      if (entry.body?.method === 'emptyPing') {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, rpcResult(entry.body?.id ?? null));
    });
    const state = spawnBridge(server.url);
    try {
      state.writeLine({ jsonrpc: '2.0', method: 'notifications/empty' });
      state.writeLine({ jsonrpc: '2.0', method: 'notifications/withBody' });
      state.writeLine({ jsonrpc: '2.0', id: 5, method: 'emptyPing' });
      await waitFor('3 server requests', () => server.requests.length >= 3);
      await delay(200);
      assert.equal(state.stdout, '', 'notifications and empty bodies must stay silent');
      assert.equal(state.proc.exitCode, null);

      state.writeLine({ jsonrpc: '2.0', id: 6, method: 'ping' });
      await waitForLines(state, 1);
      assert.deepEqual(state.parsedLines(), [rpcResult(6)]);
      assert.equal(state.stdout, `${JSON.stringify(rpcResult(6))}\n`);
    } finally {
      await stopBridge(state);
      await server.close();
    }
  });

  test('unparseable input gets -32700 with id null without calling the server', async () => {
    const server = await startServer((_req, res, entry) => {
      sendJson(res, 200, rpcResult(entry.body?.id ?? null));
    });
    const state = spawnBridge(server.url);
    try {
      state.proc.stdin.write('this is not json\n');
      await waitForLines(state, 1);
      const [first] = state.parsedLines();
      assert.equal(first.jsonrpc, '2.0');
      assert.equal(first.id, null);
      assert.equal(first.error.code, -32700);
      assert.equal(server.requests.length, 0, 'server must not be called');

      state.writeLine({ jsonrpc: '2.0', id: 'after', method: 'ping' });
      await waitForLines(state, 2);
      assert.deepEqual(state.parsedLines()[1], rpcResult('after'));
      assert.equal(server.requests.length, 1);
    } finally {
      await stopBridge(state);
      await server.close();
    }
  });

  test('final unterminated line is processed and pending replies flush before exit', async () => {
    const server = await startServer((_req, res, entry) => {
      setTimeout(() => {
        if (!res.destroyed) {
          sendJson(res, 200, rpcResult(entry.body?.id ?? null));
        }
      }, 200);
    });
    const state = spawnBridge(server.url);
    try {
      state.writeLine({ jsonrpc: '2.0', id: 1, method: 'ping' });
      // No trailing newline on the final line, and stdin closes immediately
      // while the first reply is still in flight.
      state.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }));
      state.proc.stdin.end();
      const { code } = await state.exit;
      assert.equal(code, 0);
      await waitForLines(state, 2);
      const ids = state
        .parsedLines()
        .map((line) => line.id)
        .sort();
      assert.deepEqual(ids, [1, 2]);
      for (const line of state.parsedLines()) {
        assert.deepEqual(line.result, { ok: true });
      }
    } finally {
      await stopBridge(state);
      await server.close();
    }
  });

  test('diagnostics go to stderr only and never include the bearer token', async () => {
    const token = 'super-secret-token-98765';
    const server = await startServer((req, res, _entry, count) => {
      if (count === 1) {
        req.socket.destroy();
        return;
      }
      sendJson(res, 503, { error: 'UNAVAILABLE', message: 'runtime unavailable' });
    });
    const state = spawnBridge(server.url, { token });
    try {
      state.writeLine({ jsonrpc: '2.0', id: 1, method: 'ping' });
      await waitForLines(state, 1);
      state.writeLine({ jsonrpc: '2.0', id: 2, method: 'ping' });
      await waitForLines(state, 2);

      assert.equal(server.requests[0].headers.authorization, `Bearer ${token}`);
      assert.match(state.stderr, /mcp-stdio:/);
      assert.ok(!state.stderr.includes(token), 'stderr must not contain the token');
      assert.ok(!state.stdout.includes(token), 'stdout must not contain the token');
      const lines = state.parsedLines();
      assert.match(lines[0].error.message, /unreachable|fetch/i);
      assert.match(lines[1].error.message, /503/);
    } finally {
      await stopBridge(state);
      await server.close();
    }
  });
});
