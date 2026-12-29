import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// scripts/lan-mission-cli.mjs prints server-supplied text to the operator's
// terminal. Hostile strings (ANSI escapes, OSC sequences, C0/DEL/C1
// controls, forged newlines) must be stripped from every human-readable
// path -- brief --text, audit lines, and HTTP error text -- while JSON
// output stays byte-for-byte faithful to the server payload.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cliPath = path.join(repoRoot, 'scripts/lan-mission-cli.mjs');

const ESC = '\x1b';
const hostileBrief = [
  `${ESC}[31mred${ESC}[0m plain`,
  `tab\there${ESC}]8;;http://evil${'\x07'}link${ESC}]8;;${'\x07'}`,
  `controls\x00\x07\x08\x0b\x0c\r\x7f end`,
  `c1\u0080\u0085\u009f end`,
  'last line',
].join('\n');
const hostileError = `${ESC}[31mERROR${ESC}[0m \u0085\x07\x7f\nFORGED ERROR LINE`;
const hostileTask = {
  taskId: `${ESC}[32mtask_evil${ESC}[0m\nFORGED AUDIT LINE\x07`,
  status: `open${ESC}[0m\u0085`,
  resolvedIntentId: `intent_evil\t${ESC}]0;pwned\x07`,
  via: `direct\r${ESC}[31m`,
  legacyLabel: `legacy\nFORGED\x7f\u009f`,
  resolved: true,
  deferred: false,
};

// Any C0 control except tab/newline, plus DEL and C1 controls.
function hasForbiddenControls(text: string) {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code <= 0x08 ||
      (code >= 0x0b && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
}

let server: Server;
let tmpDir: string;
let configPath: string;

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  if (/\/brief$/.test(pathname) && req.method === 'GET') {
    if (pathname.includes('/tasks/broken')) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(hostileError);
      return;
    }
    if (url.searchParams.get('format') === 'text') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(hostileBrief);
      return;
    }
    sendJson(res, 200, { briefText: hostileBrief, taskId: 'task_ok' });
    return;
  }
  if (/\/intents\/audit$/.test(pathname) && req.method === 'GET') {
    sendJson(res, 200, { count: 1, tasks: [hostileTask] });
    return;
  }
  sendJson(res, 404, { error: 'NOT_FOUND', message: 'nope' });
}

// Async spawn (as in scripts/lan-cli-ergonomics.test.mjs): spawnSync would
// block this process's event loop and starve the in-process stub server.
function runCli(args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, '--config', configPath, ...args], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CI: '1' },
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`lan-mission-cli timed out: ${args.join(' ')}`));
      }, 30_000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
    },
  );
}

describe('scripts/lan-mission-cli.mjs terminal sanitization', () => {
  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'lan-mission-cli-terminal-'));
    server = createServer(handle);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    configPath = path.join(tmpDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({ serverUrl: `http://127.0.0.1:${port}`, token: 'test-token' }),
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('brief --text strips ESC/C0/DEL/C1 but keeps newlines and tabs', async () => {
    const result = await runCli([
      'brief',
      '--project',
      'intent-means',
      '--task',
      'task_ok',
      '--text',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(hasForbiddenControls(result.stdout)).toBe(false);
    expect(result.stdout).toContain('\n');
    expect(result.stdout).toContain('\t');
    expect(result.stdout).toContain('red');
    expect(result.stdout).toContain('last line');
  });

  it('audit text cannot forge extra lines or smuggle escapes from server fields', async () => {
    const result = await runCli(['audit', '--project', 'intent-means']);
    expect(result.status, result.stderr).toBe(0);
    expect(hasForbiddenControls(result.stdout)).toBe(false);
    const lines = result.stdout.trimEnd().split('\n');
    // Header line + exactly one task line, even though every server field
    // tried to inject a newline.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Intent audit for project intent-means');
    expect(lines[1]).toContain('task_evil');
    expect(lines[1]).toContain('FORGED AUDIT LINE');
  });

  it('brief --text HTTP error text is stripped on stderr and cannot forge lines', async () => {
    const result = await runCli([
      'brief',
      '--project',
      'intent-means',
      '--task',
      'broken',
      '--text',
    ]);
    expect(result.status).not.toBe(0);
    expect(hasForbiddenControls(result.stderr)).toBe(false);
    const lines = result.stderr.trimEnd().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(result.stderr).toContain('ERROR');
  });

  it('JSON output is unchanged for brief and audit', async () => {
    const brief = await runCli(['brief', '--project', 'intent-means', '--task', 'task_ok']);
    expect(brief.status, brief.stderr).toBe(0);
    expect(JSON.parse(brief.stdout)).toEqual({
      briefText: hostileBrief,
      taskId: 'task_ok',
    });

    const audit = await runCli(['audit', '--project', 'intent-means', '--json']);
    expect(audit.status, audit.stderr).toBe(0);
    expect(JSON.parse(audit.stdout)).toEqual({ count: 1, tasks: [hostileTask] });
  });
});
