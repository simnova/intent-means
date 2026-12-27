import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AgentProbeDeps,
  assertNoSecretsInReport,
  type CodingAgentId,
  detectLocalAgents,
} from './agent-discovery.js';

const HOME = '/home/tester';
const NOW = '2026-12-27T00:00:00.000Z';
const tmpRoots: string[] = [];

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeDeps(overrides: Partial<AgentProbeDeps> = {}): AgentProbeDeps {
  const binaries = new Map<string, string>([
    ['claude', '/usr/local/bin/claude'],
    ['codex', '/usr/local/bin/codex'],
    ['grok', '/usr/local/bin/grok'],
    ['opencode', '/usr/local/bin/opencode'],
  ]);
  const existing = new Set<string>();
  const nonEmpty = new Set<string>();
  return {
    which: (command) => binaries.get(command) ?? null,
    exists: (target) => existing.has(target) || nonEmpty.has(target),
    isNonEmptyFile: (target) => nonEmpty.has(target),
    readJsonKeysOnly: () => null,
    runVersion: (binaryPath) => `tool 1.2.3 (${binaryPath})`,
    homeDir: HOME,
    hostname: 'dev-mac',
    platform: 'darwin',
    arch: 'arm64',
    now: NOW,
    ...overrides,
  };
}

function agentById(report = detectLocalAgents(fakeDeps()), id: CodingAgentId) {
  const found = report.agents.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`missing agent ${id}`);
  }
  return found;
}

describe('detectLocalAgents', () => {
  it('reports all four agents in order with injected metadata', () => {
    const report = detectLocalAgents(fakeDeps());
    expect(report.detectedAt).toBe(NOW);
    expect(report.hostname).toBe('dev-mac');
    expect(report.platform).toBe('darwin');
    expect(report.arch).toBe('arm64');
    expect(report.agents.map((entry) => entry.id)).toEqual(['claude', 'codex', 'grok', 'opencode']);
    expect(agentById(report, 'claude').binaryPath).toBe('/usr/local/bin/claude');
    expect(agentById(report, 'claude').version).toContain('tool 1.2.3');
    expect(agentById(report, 'claude').displayName).toBe('Claude');
  });

  it('marks installed-but-not-signed-in agents as local-cli and cannot delegate', () => {
    const report = detectLocalAgents(fakeDeps());
    for (const entry of report.agents) {
      expect(entry.installed).toBe(true);
      expect(entry.signedIn).toBe(false);
      expect(entry.authSource).toBe('local-cli');
      expect(entry.canDelegate).toBe(false);
    }
  });

  it('detects claude subscription from non-empty credentials file', () => {
    const credPath = path.join(HOME, '.claude', '.credentials.json');
    const deps = fakeDeps({ isNonEmptyFile: (target) => target === credPath });
    const claude = agentById(detectLocalAgents(deps), 'claude');
    expect(claude.signedIn).toBe(true);
    expect(claude.authSource).toBe('local-subscription');
    expect(claude.canDelegate).toBe(true);
  });

  it('detects claude subscription from ~/.claude.json top-level keys only', () => {
    const configPath = path.join(HOME, '.claude.json');
    const deps = fakeDeps({
      exists: (target) => target === configPath,
      isNonEmptyFile: () => false,
      readJsonKeysOnly: (target) => (target === configPath ? ['oauthAccount'] : null),
    });
    expect(agentById(detectLocalAgents(deps), 'claude').signedIn).toBe(true);
  });

  it('treats existence alone as the signal when only the exists probe is supplied', () => {
    const authPath = path.join(HOME, '.codex', 'auth.json');
    // Only `exists` is overridden; the size/key probes keep their real
    // (filesystem) defaults, which see nothing at the fake path. The
    // caller's existence signal must still count, while the dedicated
    // empty-file test below keeps the size probe authoritative when it
    // is supplied explicitly.
    const deps = fakeDeps({
      exists: (target) => target === authPath,
      isNonEmptyFile: undefined,
      readJsonKeysOnly: undefined,
    });
    expect(agentById(detectLocalAgents(deps), 'codex').signedIn).toBe(true);
  });

  it('does not treat an empty claude config as signed in', () => {
    const configPath = path.join(HOME, '.claude.json');
    const deps = fakeDeps({
      exists: (target) => target === configPath,
      isNonEmptyFile: () => false,
      readJsonKeysOnly: () => null,
    });
    expect(agentById(detectLocalAgents(deps), 'claude').signedIn).toBe(false);
  });

  it('falls back to ~/.local/bin/claude when not in PATH', () => {
    const fallback = path.join(HOME, '.local', 'bin', 'claude');
    const deps = fakeDeps({
      which: () => null,
      exists: (target) => target === fallback,
    });
    const claude = agentById(detectLocalAgents(deps), 'claude');
    expect(claude.installed).toBe(true);
    expect(claude.binaryPath).toBe(fallback);
  });

  it('detects codex subscription from ~/.codex/auth.json presence only', () => {
    const authPath = path.join(HOME, '.codex', 'auth.json');
    const seenPaths: string[] = [];
    const deps = fakeDeps({
      isNonEmptyFile: (target) => {
        seenPaths.push(target);
        return target === authPath;
      },
    });
    const codex = agentById(detectLocalAgents(deps), 'codex');
    expect(codex.signedIn).toBe(true);
    expect(codex.authSource).toBe('local-subscription');
    expect(seenPaths).toContain(authPath);
    // The report must never contain token material.
    expect(JSON.stringify(codex)).not.toContain('token');
  });

  it('detects grok subscription from sessions directory', () => {
    const sessions = path.join(HOME, '.grok', 'sessions');
    const deps = fakeDeps({ exists: (target) => target === sessions });
    expect(agentById(detectLocalAgents(deps), 'grok').signedIn).toBe(true);
  });

  it('detects grok subscription from non-empty config', () => {
    const config = path.join(HOME, '.grok', 'config.json');
    const deps = fakeDeps({ isNonEmptyFile: (target) => target === config });
    expect(agentById(detectLocalAgents(deps), 'grok').signedIn).toBe(true);
  });

  it('detects opencode subscription from auth file and from config dir', () => {
    const authPath = path.join(HOME, '.local', 'share', 'opencode', 'auth.json');
    const byAuth = fakeDeps({ isNonEmptyFile: (target) => target === authPath });
    expect(agentById(detectLocalAgents(byAuth), 'opencode').signedIn).toBe(true);

    const configDir = path.join(HOME, '.config', 'opencode');
    const byConfig = fakeDeps({ exists: (target) => target === configDir });
    const opencode = agentById(detectLocalAgents(byConfig), 'opencode');
    expect(opencode.signedIn).toBe(true);
    expect(opencode.authSource).toBe('local-subscription');
  });

  it('falls back to ~/.opencode/bin/opencode', () => {
    const fallback = path.join(HOME, '.opencode', 'bin', 'opencode');
    const deps = fakeDeps({
      which: (command) => (command === 'opencode' ? null : '/bin/x'),
      exists: (target) => target === fallback,
    });
    expect(agentById(detectLocalAgents(deps), 'opencode').binaryPath).toBe(fallback);
  });

  it('reports not-installed agents with none auth source and null fields', () => {
    const deps = fakeDeps({
      which: () => null,
      exists: () => false,
      isNonEmptyFile: () => false,
    });
    const report = detectLocalAgents(deps);
    for (const entry of report.agents) {
      expect(entry.installed).toBe(false);
      expect(entry.binaryPath).toBeNull();
      expect(entry.version).toBeNull();
      expect(entry.authSource).toBe('none');
      expect(entry.canDelegate).toBe(false);
    }
  });

  it('still reports subscription auth source when signed in but binary missing', () => {
    const credPath = path.join(HOME, '.claude', '.credentials.json');
    const deps = fakeDeps({
      which: () => null,
      isNonEmptyFile: (target) => target === credPath,
    });
    const claude = agentById(detectLocalAgents(deps), 'claude');
    expect(claude.signedIn).toBe(true);
    expect(claude.authSource).toBe('local-subscription');
    expect(claude.canDelegate).toBe(false);
  });

  it('accepts function-valued metadata deps and Date now', () => {
    const deps = fakeDeps({
      homeDir: () => HOME,
      hostname: () => 'fn-host',
      platform: () => 'linux',
      arch: () => 'x64',
      now: () => new Date(NOW),
    });
    const report = detectLocalAgents(deps);
    expect(report.hostname).toBe('fn-host');
    expect(report.platform).toBe('linux');
    expect(report.arch).toBe('x64');
    expect(report.detectedAt).toBe(NOW);
  });

  it('survives throwing probe deps', () => {
    const deps = fakeDeps({
      which: () => {
        throw new Error('boom');
      },
      exists: () => {
        throw new Error('boom');
      },
      isNonEmptyFile: () => {
        throw new Error('boom');
      },
      readJsonKeysOnly: () => {
        throw new Error('boom');
      },
      runVersion: () => {
        throw new Error('boom');
      },
    });
    const report = detectLocalAgents(deps);
    expect(report.agents).toHaveLength(4);
    expect(report.agents.every((entry) => !entry.installed)).toBe(true);
  });

  it('works against the real filesystem with a temp home', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'agent-discovery-'));
    tmpRoots.push(home);
    mkdirSync(path.join(home, '.codex'), { recursive: true });
    writeFileSync(path.join(home, '.codex', 'auth.json'), '{"k":1}\n', 'utf8');
    const deps = fakeDeps({
      which: () => null,
      homeDir: home,
      // undefined values fall back to the real implementations
      exists: undefined,
      isNonEmptyFile: undefined,
      readJsonKeysOnly: undefined,
      runVersion: undefined,
    });
    const report = detectLocalAgents(deps);
    expect(agentById(report, 'codex').signedIn).toBe(true);
    expect(agentById(report, 'claude').signedIn).toBe(false);
  });

  it('produces a report that passes its own secret scan', () => {
    const report = detectLocalAgents(fakeDeps());
    expect(() => assertNoSecretsInReport(report)).not.toThrow();
  });
});

describe('assertNoSecretsInReport', () => {
  const secretSamples: Array<[string, unknown]> = [
    ['sk- token', { value: 'sk-abc123abc123abc1234' }],
    ['ghp_ token', { value: 'ghp_abc123' }],
    ['gho_ token', { value: 'gho_abc123' }],
    ['xoxb- token', { value: 'xoxb-12345' }],
    ['bearer header', { value: 'Bearer abc123' }],
    ['pem block', { value: '-----BEGIN PRIVATE KEY-----' }],
    ['refresh_token key', { refresh_token: 'abc' }],
    ['access_token key', { access_token: 'abc' }],
    ['api_key key', { api_key: 'abc' }],
    ['apiKey key', { apiKey: 'abc' }],
    ['password key', { password: 'hunter2' }],
    ['secret key', { secret: 'abc' }],
    ['nested secret', { agents: [{ nested: [{ deep: 'my password is x' }] }] }],
  ];

  for (const [name, payload] of secretSamples) {
    it(`throws on ${name} without echoing the value`, () => {
      let message = '';
      try {
        assertNoSecretsInReport(payload);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('forbidden secret pattern');
      const serialized = JSON.stringify(payload);
      // The error must not leak the sample payload.
      for (const fragment of ['abc123', 'hunter2', 'my password']) {
        expect(message).not.toContain(fragment);
      }
      expect(serialized.length).toBeGreaterThan(0);
    });
  }

  it('accepts a clean discovery report', () => {
    expect(() =>
      assertNoSecretsInReport({
        detectedAt: NOW,
        hostname: 'dev-mac',
        platform: 'darwin',
        arch: 'arm64',
        agents: [
          {
            id: 'claude',
            displayName: 'Claude',
            installed: true,
            signedIn: true,
            authSource: 'local-subscription',
            binaryPath: '/usr/local/bin/claude',
            version: '1.0.0',
            canDelegate: true,
          },
        ],
      }),
    ).not.toThrow();
  });

  it('accepts primitives and null', () => {
    expect(() => assertNoSecretsInReport(null)).not.toThrow();
    expect(() => assertNoSecretsInReport(42)).not.toThrow();
    expect(() => assertNoSecretsInReport('plain text')).not.toThrow();
  });

  it('allows ordinary hostnames that merely contain sk-', () => {
    expect(() => assertNoSecretsInReport({ hostname: 'desk-mac', agents: [] })).not.toThrow();
    expect(() => assertNoSecretsInReport({ nodeName: 'task-runner' })).not.toThrow();
    expect(() => assertNoSecretsInReport({ hostname: 'desk-mac-1' })).not.toThrow();
  });

  it('rejects real sk- tokens in nodeName and top-level hostname', () => {
    const token = `sk-${'a1'.repeat(12)}`;
    expect(() => assertNoSecretsInReport({ nodeName: token })).toThrow(/forbidden secret pattern/);
    expect(() => assertNoSecretsInReport({ hostname: token })).toThrow(/forbidden secret pattern/);
  });

  it('fails closed on circular objects', () => {
    const circular: Record<string, unknown> = { hostname: 'desk-mac' };
    circular.self = circular;
    expect(() => assertNoSecretsInReport(circular)).toThrow(/forbidden secret pattern/);
  });
});
