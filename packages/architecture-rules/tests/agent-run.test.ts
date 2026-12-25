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
  _extra: string[] = [],
): { stdout: string; status: number | null } {
  const args = [WRAPPER, tool, '--', 'sh', '-c', 'echo "$*"', '_'];
  const result = spawnSync(NODE, args, { env, encoding: 'utf8' });
  return { stdout: result.stdout || '', status: result.status };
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

  it('biome gets summary reporter', () => {
    const env = cleanEnv();
    env.CURSOR_AGENT = '1';
    const { stdout } = runWrapper(env, 'biome');
    expect(stdout).toContain('--reporter=summary');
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
