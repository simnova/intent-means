import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertNoSecretsInReport, detectLocalAgents } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';

type AgentProbeDeps = NonNullable<Required<Parameters<typeof detectLocalAgents>>[0]>;
type CodingAgentId = ReturnType<typeof detectLocalAgents>['agents'][number]['id'];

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
    ['cursor-agent', '/usr/local/bin/cursor-agent'],
    ['agy', '/usr/local/bin/agy'],
  ]);
  return {
    which: (command) => binaries.get(command) ?? null,
    // Nothing exists by default; tests override these probes to model the
    // filenames they care about.
    exists: () => false,
    isNonEmptyFile: () => false,
    readJsonKeysOnly: () => null,
    runVersion: (binaryPath) => `tool 1.2.3 (${binaryPath})`,
    // Hermetic Cursor probes: no real binary is executed unless a test
    // explicitly overrides runCursorStatus with a fixture.
    runCursorStatus: () => null,
    // Hermetic Antigravity probe: the real `security` command never runs
    // unless a test explicitly overrides keychainItemExists with a fixture.
    keychainItemExists: () => false,
    isExecutable: () => false,
    realpath: (target) => target,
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
  it('reports all six agents in order with injected metadata', () => {
    const report = detectLocalAgents(fakeDeps());
    expect(report.detectedAt).toBe(NOW);
    expect(report.hostname).toBe('dev-mac');
    expect(report.platform).toBe('darwin');
    expect(report.arch).toBe('arm64');
    expect(report.agents.map((entry) => entry.id)).toEqual([
      'claude',
      'codex',
      'grok',
      'opencode',
      'cursor',
      'antigravity',
    ]);
    expect(agentById(report, 'claude').binaryPath).toBe('/usr/local/bin/claude');
    expect(agentById(report, 'claude').version).toContain('tool 1.2.3');
    expect(agentById(report, 'claude').displayName).toBe('Claude');
    expect(agentById(report, 'cursor').displayName).toBe('Cursor');
    expect(agentById(report, 'cursor').binaryPath).toBe('/usr/local/bin/cursor-agent');
    expect(agentById(report, 'antigravity').displayName).toBe('Antigravity');
    expect(agentById(report, 'antigravity').binaryPath).toBe('/usr/local/bin/agy');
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

  it('detects codex subscription from ~/.codex/auth.json top-level keys only', () => {
    const authPath = path.join(HOME, '.codex', 'auth.json');
    const seenPaths: string[] = [];
    const deps = fakeDeps({
      readJsonKeysOnly: (target) => {
        seenPaths.push(target);
        return target === authPath ? ['openai'] : null;
      },
    });
    const codex = agentById(detectLocalAgents(deps), 'codex');
    expect(codex.signedIn).toBe(true);
    expect(codex.authSource).toBe('local-subscription');
    expect(codex.canDelegate).toBe(true);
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

  it('detects opencode subscription from auth file keys, not from config dir alone', () => {
    const authPath = path.join(HOME, '.local', 'share', 'opencode', 'auth.json');
    const byAuth = fakeDeps({
      readJsonKeysOnly: (target) => (target === authPath ? ['anthropic'] : null),
    });
    const signed = agentById(detectLocalAgents(byAuth), 'opencode');
    expect(signed.signedIn).toBe(true);
    expect(signed.authSource).toBe('local-subscription');
    expect(signed.canDelegate).toBe(true);

    const configDir = path.join(HOME, '.config', 'opencode');
    const byConfig = fakeDeps({ exists: (target) => target === configDir });
    const opencode = agentById(detectLocalAgents(byConfig), 'opencode');
    expect(opencode.installed).toBe(true);
    expect(opencode.signedIn).toBe(false);
    expect(opencode.authSource).toBe('local-cli');
    expect(opencode.canDelegate).toBe(false);
  });

  it('treats only a codex/opencode auth object with a top-level key as signed in (injected probes)', () => {
    const shapes = [
      { name: 'empty file', content: '', signedIn: false },
      { name: '{}', content: '{}', signedIn: false },
      { name: 'a JSON array', content: '["provider"]', signedIn: false },
      { name: 'invalid JSON', content: 'not json', signedIn: false },
      {
        name: 'an object with a top-level key',
        content: '{"provider":"secret-value-12345"}',
        signedIn: true,
      },
    ] as const;
    const authPaths: Array<[CodingAgentId, string]> = [
      ['codex', path.join(HOME, '.codex', 'auth.json')],
      ['opencode', path.join(HOME, '.local', 'share', 'opencode', 'auth.json')],
    ];
    for (const shape of shapes) {
      // Mirror the real keys-only probe: key names of a JSON object, else
      // null (empty/array/invalid all yield no keys).
      let expectedKeys: string[] | null = null;
      try {
        const parsed: unknown = JSON.parse(shape.content);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          expectedKeys = Object.keys(parsed as Record<string, unknown>);
        }
      } catch {
        expectedKeys = null;
      }
      for (const [id, authPath] of authPaths) {
        const deps = fakeDeps({
          exists: (target) => target === authPath,
          isNonEmptyFile: (target) => target === authPath && shape.content.length > 0,
          readJsonKeysOnly: (target) => (target === authPath ? expectedKeys : null),
        });
        const report = detectLocalAgents(deps);
        const agent = agentById(report, id);
        expect(agent.signedIn, `${id}: ${shape.name}`).toBe(shape.signedIn);
        expect(agent.canDelegate, `${id}: ${shape.name}`).toBe(shape.signedIn);
        expect(agent.authSource, `${id}: ${shape.name}`).toBe(
          shape.signedIn ? 'local-subscription' : 'local-cli',
        );
        // Only key names are inspected: no credential value reaches the report.
        expect(JSON.stringify(report)).not.toContain('secret-value-12345');
        expect(() => assertNoSecretsInReport(report)).not.toThrow();
      }
    }
  });

  it('treats only a codex/opencode auth object with a top-level key as signed in (real files)', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'agent-discovery-auth-shapes-'));
    tmpRoots.push(home);
    const codexAuth = path.join(home, '.codex', 'auth.json');
    const opencodeAuth = path.join(home, '.local', 'share', 'opencode', 'auth.json');
    // A ~/.config/opencode directory alone must not sign OpenCode in.
    mkdirSync(path.dirname(codexAuth), { recursive: true });
    mkdirSync(path.dirname(opencodeAuth), { recursive: true });
    mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    const shapes = [
      { name: 'empty file', content: '', signedIn: false },
      { name: '{}', content: '{}', signedIn: false },
      { name: 'a JSON array', content: '["provider"]', signedIn: false },
      { name: 'invalid JSON', content: 'not json', signedIn: false },
      {
        name: 'an object with a top-level key',
        content: '{"provider":"secret-value-12345"}\n',
        signedIn: true,
      },
    ] as const;
    const authPaths: Array<[CodingAgentId, string]> = [
      ['codex', codexAuth],
      ['opencode', opencodeAuth],
    ];
    for (const shape of shapes) {
      for (const [, authPath] of authPaths) {
        writeFileSync(authPath, shape.content, 'utf8');
      }
      const report = detectLocalAgents(
        fakeDeps({
          which: (command) =>
            command === 'codex'
              ? '/usr/local/bin/codex'
              : command === 'opencode'
                ? '/usr/local/bin/opencode'
                : null,
          homeDir: home,
          // undefined values fall back to the real filesystem probes
          exists: undefined,
          isNonEmptyFile: undefined,
          readJsonKeysOnly: undefined,
          isExecutable: undefined,
          realpath: undefined,
        }),
      );
      for (const [id] of authPaths) {
        const agent = agentById(report, id);
        expect(agent.signedIn, `${id}: ${shape.name}`).toBe(shape.signedIn);
        expect(agent.canDelegate, `${id}: ${shape.name}`).toBe(shape.signedIn);
        expect(agent.authSource, `${id}: ${shape.name}`).toBe(
          shape.signedIn ? 'local-subscription' : 'local-cli',
        );
      }
      expect(JSON.stringify(report)).not.toContain('secret-value-12345');
      expect(() => assertNoSecretsInReport(report)).not.toThrow();
    }
  });

  it('keeps only-exists meaning for the opencode auth file', () => {
    const authPath = path.join(HOME, '.local', 'share', 'opencode', 'auth.json');
    const deps = fakeDeps({
      exists: (target) => target === authPath,
      isNonEmptyFile: undefined,
      readJsonKeysOnly: undefined,
    });
    const opencode = agentById(detectLocalAgents(deps), 'opencode');
    expect(opencode.signedIn).toBe(true);
    expect(opencode.canDelegate).toBe(true);
  });

  it('falls back to ~/.opencode/bin/opencode', () => {
    const fallback = path.join(HOME, '.opencode', 'bin', 'opencode');
    const deps = fakeDeps({
      which: (command) => (command === 'opencode' ? null : '/bin/x'),
      exists: (target) => target === fallback,
    });
    expect(agentById(detectLocalAgents(deps), 'opencode').binaryPath).toBe(fallback);
  });

  it('detects cursor-agent on PATH as installed but not signed in by default', () => {
    const cursor = agentById(detectLocalAgents(fakeDeps()), 'cursor');
    expect(cursor.installed).toBe(true);
    expect(cursor.binaryPath).toBe('/usr/local/bin/cursor-agent');
    expect(cursor.displayName).toBe('Cursor');
    expect(cursor.signedIn).toBe(false);
    expect(cursor.authSource).toBe('local-cli');
    expect(cursor.canDelegate).toBe(false);
  });

  it('falls back to ~/.local/bin/cursor-agent when it is executable', () => {
    const fallback = path.join(HOME, '.local', 'bin', 'cursor-agent');
    const deps = fakeDeps({
      which: () => null,
      exists: (target) => target === fallback,
      isExecutable: (target) => target === fallback,
    });
    const cursor = agentById(detectLocalAgents(deps), 'cursor');
    expect(cursor.installed).toBe(true);
    expect(cursor.binaryPath).toBe(fallback);
  });

  it('does not count a non-executable ~/.local/bin/cursor-agent fallback', () => {
    const fallback = path.join(HOME, '.local', 'bin', 'cursor-agent');
    const deps = fakeDeps({
      which: () => null,
      exists: (target) => target === fallback,
      isExecutable: () => false,
    });
    const cursor = agentById(detectLocalAgents(deps), 'cursor');
    expect(cursor.installed).toBe(false);
    expect(cursor.binaryPath).toBeNull();
  });

  it('does not report a Grok "agent" on PATH as cursor', () => {
    const grokAgent = path.join(HOME, '.grok', 'bin', 'agent');
    const deps = fakeDeps({
      which: (command) => {
        if (command === 'agent') {
          return grokAgent;
        }
        if (command === 'cursor-agent') {
          return null;
        }
        return '/usr/local/bin/grok';
      },
      realpath: (target) =>
        target === grokAgent ? path.join(HOME, '.grok', 'bin', 'grok-1.0.89') : target,
    });
    const report = detectLocalAgents(deps);
    expect(agentById(report, 'cursor').installed).toBe(false);
    expect(agentById(report, 'cursor').binaryPath).toBeNull();
    expect(agentById(report, 'grok').installed).toBe(true);
  });

  it('reports an "agent" that resolves to cursor-agent as cursor', () => {
    const agentPath = path.join(HOME, '.local', 'bin', 'agent');
    const realCursor = path.join(
      HOME,
      '.local',
      'share',
      'cursor-agent',
      'versions',
      '2026.10.12-d47ca18',
      'cursor-agent',
    );
    const deps = fakeDeps({
      which: (command) => {
        if (command === 'agent') {
          return agentPath;
        }
        if (command === 'cursor-agent') {
          return null;
        }
        return '/usr/local/bin/x';
      },
      realpath: (target) => (target === agentPath ? realCursor : target),
    });
    const cursor = agentById(detectLocalAgents(deps), 'cursor');
    expect(cursor.installed).toBe(true);
    expect(cursor.binaryPath).toBe(agentPath);
  });

  it('reports ~/.local/bin/agent resolving under a cursor-agent directory as cursor', () => {
    const agentPath = path.join(HOME, '.local', 'bin', 'agent');
    const realAgent = path.join(
      HOME,
      '.local',
      'share',
      'cursor-agent',
      'versions',
      '2026.10.12-d47ca18',
      'agent',
    );
    const deps = fakeDeps({
      which: (command) =>
        command === 'agent' || command === 'cursor-agent' ? null : '/usr/local/bin/x',
      exists: (target) => target === agentPath,
      isExecutable: (target) => target === agentPath,
      realpath: (target) => (target === agentPath ? realAgent : target),
    });
    const cursor = agentById(detectLocalAgents(deps), 'cursor');
    expect(cursor.installed).toBe(true);
    expect(cursor.binaryPath).toBe(agentPath);
  });

  it('does not count an "agent" whose realpath fails', () => {
    const deps = fakeDeps({
      which: (command) => {
        if (command === 'agent') {
          return '/some/bin/agent';
        }
        if (command === 'cursor-agent') {
          return null;
        }
        return '/usr/local/bin/x';
      },
      realpath: () => {
        throw new Error('no such file');
      },
    });
    expect(agentById(detectLocalAgents(deps), 'cursor').installed).toBe(false);
  });

  it('does not count the Cursor editor app without the agent CLI', () => {
    const editorApps = ['/Applications/Cursor.app', path.join(HOME, 'Applications', 'Cursor.app')];
    const deps = fakeDeps({
      which: (command) =>
        command === 'cursor-agent' || command === 'agent' ? null : '/usr/local/bin/x',
      exists: (target) => editorApps.includes(target),
      isExecutable: () => false,
    });
    const cursor = agentById(detectLocalAgents(deps), 'cursor');
    expect(cursor.installed).toBe(false);
    expect(cursor.binaryPath).toBeNull();
    expect(cursor.signedIn).toBe(false);
    expect(cursor.canDelegate).toBe(false);
  });

  it('marks cursor signed in only when the status probe reports isAuthenticated true', () => {
    const seenBinaryPaths: string[] = [];
    const signedInDeps = fakeDeps({
      runCursorStatus: (binaryPath) => {
        seenBinaryPaths.push(binaryPath);
        return JSON.stringify({
          isAuthenticated: true,
          status: 'authenticated',
          hasAccessToken: true,
          hasRefreshToken: true,
        });
      },
    });
    const signedIn = agentById(detectLocalAgents(signedInDeps), 'cursor');
    expect(seenBinaryPaths).toEqual(['/usr/local/bin/cursor-agent']);
    expect(signedIn.signedIn).toBe(true);
    expect(signedIn.authSource).toBe('local-subscription');
    expect(signedIn.canDelegate).toBe(true);

    const signedOutDeps = fakeDeps({
      runCursorStatus: () => JSON.stringify({ isAuthenticated: false, status: 'unauthenticated' }),
    });
    const signedOut = agentById(detectLocalAgents(signedOutDeps), 'cursor');
    expect(signedOut.signedIn).toBe(false);
    expect(signedOut.authSource).toBe('local-cli');
    expect(signedOut.canDelegate).toBe(false);
  });

  it('treats malformed cursor status output as signed out', () => {
    for (const raw of ['not json', '{"isAuthenticated":"true"}', '{"status":"ok"}', '']) {
      const deps = fakeDeps({ runCursorStatus: () => raw });
      const cursor = agentById(detectLocalAgents(deps), 'cursor');
      expect(cursor.signedIn).toBe(false);
      expect(cursor.canDelegate).toBe(false);
    }

    const throwingDeps = fakeDeps({
      runCursorStatus: () => {
        throw new Error('status failed');
      },
    });
    expect(agentById(detectLocalAgents(throwingDeps), 'cursor').signedIn).toBe(false);
  });

  it('never copies cursor status fields or secrets into the report', () => {
    const secretValue = 'cursor-secret-value-12345';
    const deps = fakeDeps({
      runCursorStatus: () =>
        JSON.stringify({
          isAuthenticated: true,
          status: 'authenticated',
          access_token: secretValue,
          refresh_token: secretValue,
        }),
    });
    const report = detectLocalAgents(deps);
    const cursor = agentById(report, 'cursor');
    expect(cursor.signedIn).toBe(true);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain('access_token');
    expect(serialized).not.toContain('refresh_token');
    expect(() => assertNoSecretsInReport(report)).not.toThrow();
  });

  it('does not shell out to a real cursor-agent status when other probes are injected without runCursorStatus', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'agent-discovery-cursor-gate-'));
    tmpRoots.push(home);
    const script = path.join(home, '.local', 'bin', 'cursor-agent');
    mkdirSync(path.dirname(script), { recursive: true });
    writeFileSync(
      script,
      '#!/bin/sh\nif [ "$1" = "status" ]; then echo \'{"isAuthenticated":true}\'; else echo "2026.10.12-d47ca18"; fi\n',
      'utf8',
    );
    chmodSync(script, 0o755);
    // `which` is injected (other probes stay real) but runCursorStatus is
    // not: detection/version use the real filesystem, yet the real status
    // command must not run unexpectedly.
    const report = detectLocalAgents({
      homeDir: home,
      hostname: 'dev-mac',
      platform: 'darwin',
      arch: 'arm64',
      now: NOW,
      which: () => null,
    });
    const cursor = agentById(report, 'cursor');
    expect(cursor.installed).toBe(true);
    expect(cursor.binaryPath).toBe(script);
    expect(cursor.version).toContain('2026.10.12-d47ca18');
    expect(cursor.signedIn).toBe(false);
  });

  it('runs the real cursor-agent status probe with default probes found on PATH', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'agent-discovery-cursor-path-'));
    tmpRoots.push(home);
    const binDir = path.join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    const script = path.join(binDir, 'cursor-agent');
    writeFileSync(
      script,
      '#!/bin/sh\nif [ "$1" = "status" ]; then echo \'{"isAuthenticated":true,"status":"authenticated"}\'; else echo "2026.10.12-d47ca18"; fi\n',
      'utf8',
    );
    chmodSync(script, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    try {
      const report = detectLocalAgents({
        homeDir: home,
        hostname: 'dev-mac',
        platform: 'darwin',
        arch: 'arm64',
        now: NOW,
      });
      const cursor = agentById(report, 'cursor');
      expect(cursor.installed).toBe(true);
      expect(cursor.binaryPath).toBe(script);
      expect(cursor.signedIn).toBe(true);
      expect(cursor.canDelegate).toBe(true);
    } finally {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
    }
  });

  it('does not report a Grok "agent" symlink on the real PATH as cursor', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'agent-discovery-grok-agent-'));
    tmpRoots.push(home);
    const grokBin = path.join(home, '.grok', 'bin');
    mkdirSync(grokBin, { recursive: true });
    const grokBinary = path.join(grokBin, 'grok-1.0.89');
    writeFileSync(grokBinary, '#!/bin/sh\necho grok-1.0.89\n', 'utf8');
    chmodSync(grokBinary, 0o755);
    symlinkSync(grokBinary, path.join(grokBin, 'agent'));
    const originalPath = process.env.PATH;
    process.env.PATH = grokBin;
    try {
      const report = detectLocalAgents({
        homeDir: home,
        hostname: 'dev-mac',
        platform: 'darwin',
        arch: 'arm64',
        now: NOW,
      });
      const cursor = agentById(report, 'cursor');
      expect(cursor.installed).toBe(false);
      expect(cursor.binaryPath).toBeNull();
    } finally {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
    }
  });

  it('detects agy on PATH as installed but not signed in by default', () => {
    const antigravity = agentById(detectLocalAgents(fakeDeps()), 'antigravity');
    expect(antigravity.installed).toBe(true);
    expect(antigravity.binaryPath).toBe('/usr/local/bin/agy');
    expect(antigravity.displayName).toBe('Antigravity');
    expect(antigravity.signedIn).toBe(false);
    expect(antigravity.authSource).toBe('local-cli');
    expect(antigravity.canDelegate).toBe(false);
  });

  it('falls back to ~/.local/bin/agy when executable (preferred over ~/.gemini/bin/agy)', () => {
    const localBin = path.join(HOME, '.local', 'bin', 'agy');
    const geminiBin = path.join(HOME, '.gemini', 'bin', 'agy');
    const deps = fakeDeps({
      which: (command) => (command === 'agy' ? null : '/usr/local/bin/x'),
      exists: (target) => target === localBin || target === geminiBin,
      isExecutable: (target) => target === localBin || target === geminiBin,
    });
    const antigravity = agentById(detectLocalAgents(deps), 'antigravity');
    expect(antigravity.installed).toBe(true);
    expect(antigravity.binaryPath).toBe(localBin);
  });

  it('falls back to ~/.gemini/bin/agy when ~/.local/bin/agy is not executable', () => {
    const localBin = path.join(HOME, '.local', 'bin', 'agy');
    const geminiBin = path.join(HOME, '.gemini', 'bin', 'agy');
    const deps = fakeDeps({
      which: (command) => (command === 'agy' ? null : '/usr/local/bin/x'),
      exists: (target) => target === localBin || target === geminiBin,
      isExecutable: (target) => target === geminiBin,
    });
    const antigravity = agentById(detectLocalAgents(deps), 'antigravity');
    expect(antigravity.installed).toBe(true);
    expect(antigravity.binaryPath).toBe(geminiBin);
  });

  it('does not count non-executable agy fallbacks', () => {
    const deps = fakeDeps({
      which: (command) => (command === 'agy' ? null : '/usr/local/bin/x'),
      exists: (target) =>
        target === path.join(HOME, '.local', 'bin', 'agy') ||
        target === path.join(HOME, '.gemini', 'bin', 'agy'),
      isExecutable: () => false,
    });
    const antigravity = agentById(detectLocalAgents(deps), 'antigravity');
    expect(antigravity.installed).toBe(false);
    expect(antigravity.binaryPath).toBeNull();
  });

  it('does not count the Antigravity IDE app without the agy CLI', () => {
    const editorApps = [
      '/Applications/Antigravity.app',
      path.join(HOME, 'Applications', 'Antigravity.app'),
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
    ];
    const deps = fakeDeps({
      which: (command) => (command === 'agy' ? null : '/usr/local/bin/x'),
      exists: (target) => editorApps.includes(target),
      isExecutable: () => false,
    });
    const antigravity = agentById(detectLocalAgents(deps), 'antigravity');
    expect(antigravity.installed).toBe(false);
    expect(antigravity.binaryPath).toBeNull();
    expect(antigravity.signedIn).toBe(false);
    expect(antigravity.authSource).toBe('none');
    expect(antigravity.canDelegate).toBe(false);
  });

  it('marks antigravity signed in when the injected keychain probe finds the login item', () => {
    const seen: Array<[string, string]> = [];
    const deps = fakeDeps({
      keychainItemExists: (service, account) => {
        seen.push([service, account]);
        return true;
      },
    });
    const antigravity = agentById(detectLocalAgents(deps), 'antigravity');
    expect(seen).toEqual([['gemini', 'antigravity']]);
    expect(antigravity.signedIn).toBe(true);
    expect(antigravity.authSource).toBe('local-subscription');
    expect(antigravity.canDelegate).toBe(true);
  });

  it('detects antigravity sign-in from the google_accounts.json "active" key name only', () => {
    const accountsPath = path.join(HOME, '.gemini', 'google_accounts.json');
    const deps = fakeDeps({
      exists: (target) => target === accountsPath,
      readJsonKeysOnly: (target) => (target === accountsPath ? ['active', 'old'] : null),
      keychainItemExists: () => false,
    });
    const antigravity = agentById(detectLocalAgents(deps), 'antigravity');
    expect(antigravity.signedIn).toBe(true);
    expect(antigravity.authSource).toBe('local-subscription');
    expect(antigravity.canDelegate).toBe(true);

    const oldOnlyDeps = fakeDeps({
      exists: (target) => target === accountsPath,
      readJsonKeysOnly: (target) => (target === accountsPath ? ['old'] : null),
      keychainItemExists: () => false,
    });
    expect(agentById(detectLocalAgents(oldOnlyDeps), 'antigravity').signedIn).toBe(false);
  });

  it('marks antigravity signed out when neither sign-in signal is present', () => {
    const deps = fakeDeps({
      keychainItemExists: () => false,
      readJsonKeysOnly: () => null,
    });
    const antigravity = agentById(detectLocalAgents(deps), 'antigravity');
    expect(antigravity.installed).toBe(true);
    expect(antigravity.signedIn).toBe(false);
    expect(antigravity.authSource).toBe('local-cli');
    expect(antigravity.canDelegate).toBe(false);

    const throwingDeps = fakeDeps({
      keychainItemExists: () => {
        throw new Error('keychain unavailable');
      },
      readJsonKeysOnly: () => {
        throw new Error('unreadable');
      },
    });
    expect(agentById(detectLocalAgents(throwingDeps), 'antigravity').signedIn).toBe(false);
  });

  it('never copies google_accounts values into the report', () => {
    const secretValue = 'antigravity-secret-value-12345';
    const accountsPath = path.join(HOME, '.gemini', 'google_accounts.json');
    const deps = fakeDeps({
      keychainItemExists: () => true,
      readJsonKeysOnly: (target) =>
        target === accountsPath ? { active: secretValue, old: secretValue } : null,
    });
    const report = detectLocalAgents(deps);
    const antigravity = agentById(report, 'antigravity');
    expect(antigravity.signedIn).toBe(true);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain('google_accounts');
    expect(() => assertNoSecretsInReport(report)).not.toThrow();
  });

  it('does not shell out to the real security command when other probes are injected without keychainItemExists', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'agent-discovery-antigravity-gate-'));
    tmpRoots.push(home);
    const script = path.join(home, '.local', 'bin', 'agy');
    mkdirSync(path.dirname(script), { recursive: true });
    writeFileSync(script, '#!/bin/sh\necho "1.6.4"\n', 'utf8');
    chmodSync(script, 0o755);
    // `which` is injected (other probes stay real) but keychainItemExists is
    // not: detection/version use the real filesystem, yet the real
    // `security find-generic-password` command must not run unexpectedly.
    const report = detectLocalAgents({
      homeDir: home,
      hostname: 'dev-mac',
      platform: 'darwin',
      arch: 'arm64',
      now: NOW,
      which: () => null,
    });
    const antigravity = agentById(report, 'antigravity');
    expect(antigravity.installed).toBe(true);
    expect(antigravity.binaryPath).toBe(script);
    expect(antigravity.version).toContain('1.6.4');
    expect(antigravity.signedIn).toBe(false);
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
      runCursorStatus: () => {
        throw new Error('boom');
      },
      keychainItemExists: () => {
        throw new Error('boom');
      },
      isExecutable: () => {
        throw new Error('boom');
      },
      realpath: () => {
        throw new Error('boom');
      },
    });
    const report = detectLocalAgents(deps);
    expect(report.agents).toHaveLength(6);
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
      runCursorStatus: undefined,
      keychainItemExists: undefined,
      isExecutable: undefined,
      realpath: undefined,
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
