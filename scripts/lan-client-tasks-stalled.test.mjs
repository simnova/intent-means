import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const clientScript = path.join(scriptsDir, 'lan-client.mjs');

function runClient(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [clientScript, ...args], {
      cwd: path.dirname(scriptsDir),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`lan-client timed out: ${args.join(' ')}`));
    }, 30000);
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
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe('lan-client tasks stalled/unacked filters', () => {
  it('passes stalled, unacked, noProgressMs and unackedMs query params to the server', async () => {
    const capturedUrls = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/lan/projects/demo/tasks') {
        capturedUrls.push(url);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ tasks: [], projectId: 'demo' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'NOT_FOUND',
          message: `Route not found: ${req.method} ${url.pathname}`,
        }),
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const tmpDir = mkdtempSync(path.join(tmpdir(), 'lan-client-tasks-stalled-'));
    try {
      const port = server.address().port;
      const configPath = path.join(tmpDir, 'lan-node.json');
      writeFileSync(
        configPath,
        JSON.stringify({ serverUrl: `http://127.0.0.1:${port}`, token: 'test-token' }),
      );

      const result = await runClient([
        '--config',
        configPath,
        'tasks',
        '--project',
        'demo',
        '--stalled',
        '--unacked',
        '--no-progress-ms',
        '5000',
        '--unacked-ms',
        '6000',
        '--json',
      ]);
      assert.equal(result.status, 0, result.stderr);

      assert.equal(capturedUrls.length, 1);
      const url = capturedUrls[0];
      assert.equal(url.pathname, '/api/lan/projects/demo/tasks');
      assert.equal(url.searchParams.get('stalled'), 'true');
      assert.equal(url.searchParams.get('unacked'), 'true');
      assert.equal(url.searchParams.get('noProgressMs'), '5000');
      assert.equal(url.searchParams.get('unackedMs'), '6000');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('documents the stalled/unacked flags in --help', async () => {
    const help = await runClient(['--help']);
    assert.equal(help.status, 0, help.stderr);
    const text = help.stdout + help.stderr;
    assert.match(text, /--stalled/);
    assert.match(text, /--unacked/);
    assert.match(text, /--no-progress-ms <ms>/);
    assert.match(text, /--unacked-ms <ms>/);
  });
});
