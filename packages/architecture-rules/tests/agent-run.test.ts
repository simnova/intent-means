import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const WRAPPER = path.join(ROOT, 'scripts', 'agent-run.mjs');
const NODE = process.execPath;

const AGENT_VARS = [
  'AI_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'OPENCODE',
  'CURSOR_AGENT',
  'CODEX_THREAD_ID',
  'CODEX_SANDBOX',
  'CODEX_CI',
  'CODEX',
  'AGENT',
  'GEMINI_CLI',
];

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const key of AGENT_VARS) delete env[key];
  delete env.INTENTMEANS_AGENT_OUTPUT;
  delete env.SAND_AGENT;
  return env;
}

function runWrapper(
  env: Record<string, string>,
  tool: string,
  extra: string[] = [],
): { stdout: string; status: number | null } {
  const args = [WRAPPER, tool, '--', 'sh', '-c', 'echo "$*"', '_', ...extra];
  const result = spawnSync(NODE, args, { env, encoding: 'utf8' });
  return { stdout: result.stdout || '', status: result.status };
}

function runAuditStub(
  payload: string,
  exitCode = 0,
  agent = true,
): { stdout: string; stderr: string; status: number | null } {
  const env = cleanEnv();
  env.INTENTMEANS_AGENT_OUTPUT = agent ? '1' : '0';
  env.AUDIT_STUB_STDOUT = payload;
  env.AUDIT_STUB_EXIT = String(exitCode);
  const script = 'printf \'%s\' "$AUDIT_STUB_STDOUT"; exit "$AUDIT_STUB_EXIT"';
  const result = spawnSync(NODE, [WRAPPER, 'audit', '--', 'sh', '-c', script, '_'], {
    env,
    encoding: 'utf8',
  });
  return { stdout: result.stdout || '', stderr: result.stderr || '', status: result.status };
}

describe('agent-run wrapper detection', () => {
  it('human mode does not add reporter=agent', () => {
    const { stdout } = runWrapper(cleanEnv(), 'vitest');
    expect(stdout).not.toContain('--reporter=agent');
  });

  for (const key of AGENT_VARS) {
    it(`detects ${key}`, () => {
      const env = cleanEnv();
      env[key] = '1';
      const { stdout } = runWrapper(env, 'vitest');
      expect(stdout).toContain('--reporter=agent');
    });
  }

  it('INTENTMEANS_AGENT_OUTPUT=1 forces agent mode', () => {
    const env = cleanEnv();
    env.INTENTMEANS_AGENT_OUTPUT = '1';
    const { stdout } = runWrapper(env, 'vitest');
    expect(stdout).toContain('--reporter=agent');
  });

  it('INTENTMEANS_AGENT_OUTPUT=0 forces human mode', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    env.INTENTMEANS_AGENT_OUTPUT = '0';
    const { stdout } = runWrapper(env, 'vitest');
    expect(stdout).not.toContain('--reporter=agent');
  });
});

describe('agent-run wrapper flag selection', () => {
  it('turbo gets stream + errors-only', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    const { stdout } = runWrapper(env, 'turbo');
    expect(stdout).toContain('--ui=stream');
    expect(stdout).toContain('--output-logs=errors-only');
  });

  it('turbo flags stay before the arguments meant for the tasks', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    const { stdout } = runWrapper(env, 'turbo', ['--', '--coverage']);
    expect(stdout).toContain('--output-logs=errors-only -- --coverage');
  });

  it('biome gets one line per error', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    const { stdout } = runWrapper(env, 'biome');
    expect(stdout).toContain('--reporter=concise');
    expect(stdout).toContain('--diagnostic-level=error');
  });

  it('knip gets no-progress + compact', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    const { stdout } = runWrapper(env, 'knip');
    expect(stdout).toContain('--no-progress');
    expect(stdout).toContain('--reporter');
    expect(stdout).toContain('compact');
  });

  it('e18e gets quiet', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    const { stdout } = runWrapper(env, 'e18e');
    expect(stdout).toContain('--quiet');
  });

  it('rolldown gets silent', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    const { stdout } = runWrapper(env, 'rolldown');
    expect(stdout).toContain('--silent');
  });
});

describe('agent-run wrapper audit output', () => {
  it('prints audit failed with code and message for an error payload', () => {
    const payload = JSON.stringify({
      error: { code: 'ERR_PNPM_AUDIT_BAD_RESPONSE', message: 'registry responded 503' },
    });
    const { stdout, status } = runAuditStub(payload, 1);
    expect(status).toBe(1);
    expect(stdout).toContain('audit failed');
    expect(stdout).toContain('ERR_PNPM_AUDIT_BAD_RESPONSE');
    expect(stdout).toContain('registry responded 503');
    expect(stdout).not.toContain('info=0');
    expect(stdout).not.toContain('audit:');
  });

  it('prints original stdout for unrecognized JSON', () => {
    const payload = JSON.stringify({ unexpected: true });
    const { stdout, status } = runAuditStub(payload);
    expect(status).toBe(0);
    expect(stdout).toBe(payload);
  });

  it('prints counts for a clean report', () => {
    const payload = JSON.stringify({
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
      },
      advisories: {},
    });
    const { stdout, status } = runAuditStub(payload);
    expect(status).toBe(0);
    expect(stdout).toContain('audit: info=0 low=0 moderate=0 high=0 critical=0');
  });

  it('prints counts and a high advisory for a report with a high advisory', () => {
    const payload = JSON.stringify({
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 },
      },
      advisories: {
        '1234': {
          severity: 'high',
          id: 1234,
          title: 'Example vulnerability',
          module_name: 'lodash',
        },
      },
    });
    const { stdout, status } = runAuditStub(payload, 1);
    expect(status).toBe(1);
    expect(stdout).toContain('audit: info=0 low=0 moderate=0 high=1 critical=0');
    expect(stdout).toContain('high 1234 Example vulnerability (lodash)');
  });

  it('prints original stdout in human mode', () => {
    const payload = JSON.stringify({
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
      },
      advisories: {},
    });
    const { stdout, status } = runAuditStub(payload, 0, false);
    expect(status).toBe(0);
    expect(stdout).toBe(payload);
  });
});
