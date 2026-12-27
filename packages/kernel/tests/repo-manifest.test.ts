import {
  computeCoChangeWarnings,
  type IntegrationReport,
  loadRepoManifestFromJson,
  parseRepoManifest,
  type RepoManifest,
  summarizeIntegrationReport,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

function minimalManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    project_id: 'prj_demo',
    repo_slug: 'acme/demo',
    workflow_mode: 'pr_gated',
    ...overrides,
  };
}

describe('parseRepoManifest: valid manifests', () => {
  it('parses a minimal manifest and omits absent optionals', () => {
    const manifest = parseRepoManifest(minimalManifest());
    expect(manifest).toEqual({
      schema_version: 1,
      project_id: 'prj_demo',
      repo_slug: 'acme/demo',
      workflow_mode: 'pr_gated',
    });
    expect(Object.hasOwn(manifest, 'test')).toBe(false);
    expect(Object.hasOwn(manifest, 'watch_paths')).toBe(false);
    expect(Object.hasOwn(manifest, 'co_change_pairs')).toBe(false);
    expect(Object.hasOwn(manifest, 'integration')).toBe(false);
  });

  it('parses a full Go manifest', () => {
    const manifest = parseRepoManifest({
      schema_version: 1,
      project_id: 'prj_go_service',
      repo_slug: 'acme/go-service',
      workflow_mode: 'pr_gated',
      test: {
        command: 'go test ./...',
        parser: 'go-test-json',
        environment_tier: 'offline_ci',
        min_test_count: 42,
      },
      watch_paths: ['cmd/**', 'internal/**', 'api/*.proto'],
      co_change_pairs: [
        {
          id: 'proto-generated',
          label: 'Proto schema and generated Go',
          left_paths: ['api/*.proto'],
          right_paths: ['internal/pb/**'],
          parity_test_paths: ['internal/pb/parity_test.go'],
          rationale: 'Generated code must be regenerated whenever the schema changes',
        },
      ],
      integration: {
        commit_prefix: 'feat(core):',
        merge_languages: ['go'],
        prepare_parallel: true,
      },
    });
    expect(manifest.workflow_mode).toBe('pr_gated');
    expect(manifest.test).toEqual({
      command: 'go test ./...',
      parser: 'go-test-json',
      environment_tier: 'offline_ci',
      min_test_count: 42,
    });
    expect(manifest.integration).toEqual({
      commit_prefix: 'feat(core):',
      merge_languages: ['go'],
      prepare_parallel: true,
    });
    expect(manifest.co_change_pairs?.[0]?.parity_test_paths).toEqual([
      'internal/pb/parity_test.go',
    ]);
  });

  it('parses a Python manifest with trunk_direct mode', () => {
    const manifest = parseRepoManifest({
      schema_version: 1,
      project_id: 'prj_py_tool',
      repo_slug: 'acme/py-tool',
      workflow_mode: 'trunk_direct',
      test: {
        command: 'python -m pytest -q',
        parser: 'pytest',
        environment_tier: 'offline_ci',
        min_test_count: 25,
      },
      watch_paths: ['src/**', 'tests/**'],
      co_change_pairs: [
        {
          id: 'cli-docs',
          label: 'CLI flags and docs',
          left_paths: ['src/cli.py'],
          right_paths: ['docs/cli.md'],
          rationale: 'Every CLI flag change needs matching documentation',
        },
      ],
    });
    expect(manifest.workflow_mode).toBe('trunk_direct');
    expect(manifest.test?.command).toBe('python -m pytest -q');
    expect(manifest.co_change_pairs).toHaveLength(1);
  });

  it('parses a TypeScript manifest with a GPU environment tier', () => {
    const manifest = parseRepoManifest({
      schema_version: 1,
      project_id: 'prj_web',
      repo_slug: 'acme/web',
      workflow_mode: 'pr_gated',
      test: { command: 'pnpm test', environment_tier: 'local_gpu' },
      watch_paths: ['packages/*/src/**'],
      co_change_pairs: [
        {
          id: 'rust-ts-parity',
          label: 'Rust core and TypeScript bindings parity',
          left_paths: ['crates/core/src/**'],
          right_paths: ['packages/bindings/src/**'],
          parity_test_paths: ['tests/parity.test.ts'],
          rationale: 'Bindings must expose every core change in the same commit',
        },
      ],
      integration: { commit_prefix: 'feat:', merge_languages: ['rust', 'typescript'] },
    }) satisfies RepoManifest;
    expect(manifest.test?.environment_tier).toBe('local_gpu');
    expect(manifest.integration?.merge_languages).toEqual(['rust', 'typescript']);
    expect(manifest.co_change_pairs?.[0]?.id).toBe('rust-ts-parity');
  });

  it('parses evidence tier, verification tiers, entrypoints and reachability', () => {
    const manifest = parseRepoManifest(
      minimalManifest({
        test: { command: 'pnpm test', evidence_tier: 'integration' },
        verification_tiers: [
          {
            id: 'unit-tier',
            tier: 'unit',
            command: 'pnpm test:unit',
            parser: 'vitest',
            min_test_count: 10,
            required: true,
          },
          { id: 'e2e-tier', tier: 'e2e', command: 'pnpm test:e2e' },
        ],
        entrypoints: ['./src/main.ts', 'src/main.ts', 'src/cli.ts'],
        reachability: { mode: 'block', ignore_paths: ['src/*.generated.ts', 'src/legacy.ts'] },
      }),
    );
    expect(manifest.test).toEqual({ command: 'pnpm test', evidence_tier: 'integration' });
    expect(manifest.verification_tiers).toEqual([
      {
        id: 'unit-tier',
        tier: 'unit',
        command: 'pnpm test:unit',
        parser: 'vitest',
        min_test_count: 10,
        required: true,
      },
      { id: 'e2e-tier', tier: 'e2e', command: 'pnpm test:e2e' },
    ]);
    expect(manifest.verification_tiers?.[1]).not.toHaveProperty('parser');
    expect(manifest.verification_tiers?.[1]).not.toHaveProperty('min_test_count');
    expect(manifest.verification_tiers?.[1]).not.toHaveProperty('required');
    expect(manifest.entrypoints).toEqual(['src/main.ts', 'src/cli.ts']);
    expect(manifest.reachability).toEqual({
      mode: 'block',
      ignore_paths: ['src/*.generated.ts', 'src/legacy.ts'],
    });
  });

  it('parses reachability with an empty ignore_paths list and omits absent new fields', () => {
    const manifest = parseRepoManifest(
      minimalManifest({ reachability: { mode: 'warn', ignore_paths: [] } }),
    );
    expect(manifest.reachability).toEqual({ mode: 'warn', ignore_paths: [] });
    expect(Object.hasOwn(manifest, 'verification_tiers')).toBe(false);
    expect(Object.hasOwn(manifest, 'entrypoints')).toBe(false);
    const bare = parseRepoManifest(minimalManifest());
    expect(Object.hasOwn(bare, 'reachability')).toBe(false);
    expect(bare.test).toBeUndefined();
  });

  it('trims strings, strips ./ from paths and de-duplicates path lists', () => {
    const manifest = parseRepoManifest(
      minimalManifest({
        project_id: '  prj_trim  ',
        watch_paths: ['./src/**', 'src/**', ' docs/ '],
      }),
    );
    expect(manifest.project_id).toBe('prj_trim');
    expect(manifest.watch_paths).toEqual(['src/**', 'docs']);
  });

  it('loadRepoManifestFromJson parses JSON text and rejects invalid JSON', () => {
    const text = `${JSON.stringify(minimalManifest({ workflow_mode: 'trunk_direct' }), null, 2)}\n`;
    const manifest = loadRepoManifestFromJson(text);
    expect(manifest.workflow_mode).toBe('trunk_direct');
    expect(() => loadRepoManifestFromJson('{not json')).toThrow(/invalid JSON/);
    expect(() => loadRepoManifestFromJson('')).toThrow(/invalid JSON/);
  });
});

describe('parseRepoManifest: invalid manifests', () => {
  const cases: ReadonlyArray<readonly [string, unknown, RegExp]> = [
    ['null', null, /plain object/],
    ['an array', [], /plain object/],
    ['a string', 'manifest', /plain object/],
    [
      'missing schema_version',
      { project_id: 'p', repo_slug: 'a/b', workflow_mode: 'pr_gated' },
      /schema_version/,
    ],
    ['schema_version 2', minimalManifest({ schema_version: 2 }), /schema_version must be 1/],
    [
      'schema_version as string',
      minimalManifest({ schema_version: '1' }),
      /schema_version must be 1/,
    ],
    [
      'missing project_id',
      { schema_version: 1, repo_slug: 'a/b', workflow_mode: 'pr_gated' },
      /project_id is required/,
    ],
    [
      'blank project_id',
      minimalManifest({ project_id: '  ' }),
      /project_id must be a non-blank string/,
    ],
    [
      'project_id with whitespace',
      minimalManifest({ project_id: 'a b' }),
      /project_id must not contain whitespace/,
    ],
    [
      'missing repo_slug',
      { schema_version: 1, project_id: 'p', workflow_mode: 'pr_gated' },
      /repo_slug is required/,
    ],
    [
      'repo_slug with whitespace',
      minimalManifest({ repo_slug: 'a b/c' }),
      /repo_slug must not contain whitespace/,
    ],
    [
      'missing workflow_mode',
      { schema_version: 1, project_id: 'p', repo_slug: 'a/b' },
      /workflow_mode is required/,
    ],
    [
      'invalid workflow_mode',
      minimalManifest({ workflow_mode: 'direct' }),
      /workflow_mode must be one of: pr_gated, trunk_direct/,
    ],
    [
      'unknown top-level key',
      minimalManifest({ surprise: true }),
      /manifest has unknown key "surprise"/,
    ],
    [
      'test not an object',
      minimalManifest({ test: 'pnpm test' }),
      /manifest\.test must be a plain object/,
    ],
    [
      'test without command',
      minimalManifest({ test: { parser: 'vitest' } }),
      /manifest\.test\.command is required/,
    ],
    [
      'blank test command',
      minimalManifest({ test: { command: ' ' } }),
      /test\.command must be a non-blank string/,
    ],
    [
      'blank parser',
      minimalManifest({ test: { command: 'pnpm test', parser: ' ' } }),
      /test\.parser must be a non-blank string/,
    ],
    [
      'invalid environment_tier',
      minimalManifest({ test: { command: 'make test', environment_tier: 'on_quest' } }),
      /test\.environment_tier must be one of: offline_ci, local_gpu, headset_live/,
    ],
    [
      'min_test_count zero',
      minimalManifest({ test: { command: 'make test', min_test_count: 0 } }),
      /min_test_count must be an integer >= 1/,
    ],
    [
      'min_test_count fractional',
      minimalManifest({ test: { command: 'make test', min_test_count: 1.5 } }),
      /min_test_count must be an integer >= 1/,
    ],
    [
      'min_test_count as string',
      minimalManifest({ test: { command: 'make test', min_test_count: '3' } }),
      /min_test_count must be an integer >= 1/,
    ],
    [
      'unknown test key',
      minimalManifest({ test: { command: 'make test', retries: 2 } }),
      /manifest\.test has unknown key "retries"/,
    ],
    [
      'watch_paths not an array',
      minimalManifest({ watch_paths: 'src/**' }),
      /watch_paths must be an array/,
    ],
    [
      'watch_paths blank entry',
      minimalManifest({ watch_paths: ['src/**', ''] }),
      /watch_paths\[1\] must be a non-blank string/,
    ],
    [
      'watch_paths absolute path',
      minimalManifest({ watch_paths: ['/etc/passwd'] }),
      /not a valid repo-relative path pattern/,
    ],
    [
      'watch_paths parent traversal',
      minimalManifest({ watch_paths: ['../outside/**'] }),
      /not a valid repo-relative path pattern/,
    ],
    [
      'watch_paths backslash',
      minimalManifest({ watch_paths: ['src\\*.ts'] }),
      /not a valid repo-relative path pattern/,
    ],
    [
      'co_change_pairs not an array',
      minimalManifest({ co_change_pairs: {} }),
      /co_change_pairs must be an array/,
    ],
    [
      'co-change entry not an object',
      minimalManifest({ co_change_pairs: ['x'] }),
      /co_change_pairs\[0\] must be a plain object/,
    ],
    [
      'co-change missing id',
      minimalManifest({
        co_change_pairs: [{ label: 'L', left_paths: ['a'], right_paths: ['b'], rationale: 'r' }],
      }),
      /co_change_pairs\[0\]\.id is required/,
    ],
    [
      'co-change id with whitespace',
      minimalManifest({
        co_change_pairs: [
          { id: 'a b', label: 'L', left_paths: ['a'], right_paths: ['b'], rationale: 'r' },
        ],
      }),
      /co_change_pairs\[0\]\.id must not contain whitespace/,
    ],
    [
      'co-change missing label',
      minimalManifest({
        co_change_pairs: [{ id: 'x', left_paths: ['a'], right_paths: ['b'], rationale: 'r' }],
      }),
      /co_change_pairs\[0\]\.label is required/,
    ],
    [
      'co-change missing rationale',
      minimalManifest({
        co_change_pairs: [{ id: 'x', label: 'L', left_paths: ['a'], right_paths: ['b'] }],
      }),
      /co_change_pairs\[0\]\.rationale is required/,
    ],
    [
      'co-change empty left_paths',
      minimalManifest({
        co_change_pairs: [
          { id: 'x', label: 'L', left_paths: [], right_paths: ['b'], rationale: 'r' },
        ],
      }),
      /left_paths must be a non-empty array/,
    ],
    [
      'co-change missing right_paths',
      minimalManifest({
        co_change_pairs: [{ id: 'x', label: 'L', left_paths: ['a'], rationale: 'r' }],
      }),
      /right_paths is required/,
    ],
    [
      'co-change blank pattern',
      minimalManifest({
        co_change_pairs: [
          { id: 'x', label: 'L', left_paths: [' '], right_paths: ['b'], rationale: 'r' },
        ],
      }),
      /left_paths\[0\] must be a non-blank string/,
    ],
    [
      'co-change unknown key',
      minimalManifest({
        co_change_pairs: [
          {
            id: 'x',
            label: 'L',
            left_paths: ['a'],
            right_paths: ['b'],
            rationale: 'r',
            level: 'high',
          },
        ],
      }),
      /co_change_pairs\[0\] has unknown key "level"/,
    ],
    [
      'duplicate co-change ids',
      minimalManifest({
        co_change_pairs: [
          { id: 'x', label: 'L', left_paths: ['a'], right_paths: ['b'], rationale: 'r' },
          { id: 'x', label: 'L2', left_paths: ['c'], right_paths: ['d'], rationale: 'r' },
        ],
      }),
      /duplicates an earlier co-change pair id "x"/,
    ],
    [
      'integration not an object',
      minimalManifest({ integration: 'yes' }),
      /manifest\.integration must be a plain object/,
    ],
    [
      'blank commit_prefix',
      minimalManifest({ integration: { commit_prefix: ' ' } }),
      /commit_prefix must be a non-blank string/,
    ],
    [
      'multiline commit_prefix',
      minimalManifest({ integration: { commit_prefix: 'feat:\nbad' } }),
      /commit_prefix must be a single line/,
    ],
    [
      'merge_languages not strings',
      minimalManifest({ integration: { merge_languages: [3] } }),
      /merge_languages\[0\] must be a non-blank string/,
    ],
    [
      'unknown integration key',
      minimalManifest({ integration: { retries: 1 } }),
      /manifest\.integration has unknown key "retries"/,
    ],
    [
      'invalid test evidence_tier',
      minimalManifest({ test: { command: 'make test', evidence_tier: 'smoke' } }),
      /test\.evidence_tier must be one of: unit, integration, e2e/,
    ],
    [
      'verification_tiers not an array',
      minimalManifest({ verification_tiers: {} }),
      /verification_tiers must be an array/,
    ],
    [
      'verification tier entry not an object',
      minimalManifest({ verification_tiers: ['unit'] }),
      /verification_tiers\[0\] must be a plain object/,
    ],
    [
      'verification tier missing id',
      minimalManifest({ verification_tiers: [{ tier: 'unit', command: 'make test' }] }),
      /verification_tiers\[0\]\.id is required/,
    ],
    [
      'verification tier id with whitespace',
      minimalManifest({
        verification_tiers: [{ id: 'a b', tier: 'unit', command: 'make test' }],
      }),
      /verification_tiers\[0\]\.id must not contain whitespace/,
    ],
    [
      'duplicate verification tier ids',
      minimalManifest({
        verification_tiers: [
          { id: 'unit-tier', tier: 'unit', command: 'make unit' },
          { id: 'unit-tier', tier: 'e2e', command: 'make e2e' },
        ],
      }),
      /duplicates an earlier verification tier id "unit-tier"/,
    ],
    [
      'verification tier missing tier',
      minimalManifest({ verification_tiers: [{ id: 'x', command: 'make test' }] }),
      /verification_tiers\[0\]\.tier is required/,
    ],
    [
      'verification tier invalid tier',
      minimalManifest({
        verification_tiers: [{ id: 'x', tier: 'smoke', command: 'make test' }],
      }),
      /verification_tiers\[0\]\.tier must be one of: unit, integration, e2e/,
    ],
    [
      'verification tier missing command',
      minimalManifest({ verification_tiers: [{ id: 'x', tier: 'unit' }] }),
      /verification_tiers\[0\]\.command is required/,
    ],
    [
      'verification tier blank command',
      minimalManifest({
        verification_tiers: [{ id: 'x', tier: 'unit', command: ' ' }],
      }),
      /verification_tiers\[0\]\.command must be a non-blank string/,
    ],
    [
      'verification tier blank parser',
      minimalManifest({
        verification_tiers: [{ id: 'x', tier: 'unit', command: 'make test', parser: ' ' }],
      }),
      /verification_tiers\[0\]\.parser must be a non-blank string/,
    ],
    [
      'verification tier min_test_count zero',
      minimalManifest({
        verification_tiers: [{ id: 'x', tier: 'unit', command: 'make test', min_test_count: 0 }],
      }),
      /verification_tiers\[0\]\.min_test_count must be an integer >= 1/,
    ],
    [
      'verification tier min_test_count fractional',
      minimalManifest({
        verification_tiers: [{ id: 'x', tier: 'unit', command: 'make test', min_test_count: 1.5 }],
      }),
      /verification_tiers\[0\]\.min_test_count must be an integer >= 1/,
    ],
    [
      'verification tier required not boolean',
      minimalManifest({
        verification_tiers: [{ id: 'x', tier: 'unit', command: 'make test', required: 'yes' }],
      }),
      /verification_tiers\[0\]\.required must be a boolean/,
    ],
    [
      'verification tier unknown key',
      minimalManifest({
        verification_tiers: [{ id: 'x', tier: 'unit', command: 'make test', retries: 2 }],
      }),
      /verification_tiers\[0\] has unknown key "retries"/,
    ],
    [
      'entrypoints not an array',
      minimalManifest({ entrypoints: 'src/main.ts' }),
      /entrypoints must be an array/,
    ],
    [
      'entrypoints empty',
      minimalManifest({ entrypoints: [] }),
      /entrypoints must be a non-empty array/,
    ],
    [
      'entrypoints glob star',
      minimalManifest({ entrypoints: ['src/*.ts'] }),
      /entrypoints\[0\] must be a concrete path/,
    ],
    [
      'entrypoints glob question mark',
      minimalManifest({ entrypoints: ['src/main?.ts'] }),
      /entrypoints\[0\] must be a concrete path/,
    ],
    [
      'entrypoints absolute path',
      minimalManifest({ entrypoints: ['/etc/passwd'] }),
      /not a valid repo-relative path pattern/,
    ],
    [
      'entrypoints parent traversal',
      minimalManifest({ entrypoints: ['../outside.ts'] }),
      /not a valid repo-relative path pattern/,
    ],
    [
      'reachability not an object',
      minimalManifest({ reachability: 'block' }),
      /manifest\.reachability must be a plain object/,
    ],
    [
      'reachability missing mode',
      minimalManifest({ reachability: { ignore_paths: [] } }),
      /reachability\.mode is required/,
    ],
    [
      'reachability invalid mode',
      minimalManifest({ reachability: { mode: 'fail' } }),
      /reachability\.mode must be one of: warn, block/,
    ],
    [
      'reachability unknown key',
      minimalManifest({ reachability: { mode: 'warn', strict: true } }),
      /manifest\.reachability has unknown key "strict"/,
    ],
    [
      'reachability ignore_paths not an array',
      minimalManifest({ reachability: { mode: 'warn', ignore_paths: 'src/x.ts' } }),
      /ignore_paths must be an array/,
    ],
    [
      'reachability ignore_paths blank entry',
      minimalManifest({ reachability: { mode: 'warn', ignore_paths: [' '] } }),
      /ignore_paths\[0\] must be a non-blank string/,
    ],
    [
      'reachability ignore_paths absolute path',
      minimalManifest({ reachability: { mode: 'warn', ignore_paths: ['/etc/x.ts'] } }),
      /not a valid repo-relative path pattern/,
    ],
  ];

  for (const [name, input, pattern] of cases) {
    it(`rejects ${name}`, () => {
      expect(() => parseRepoManifest(input)).toThrow(pattern);
      expect(() => parseRepoManifest(input)).toThrow(/Invalid repo manifest:/);
    });
  }

  it('reports multiple problems in one descriptive error', () => {
    let message = '';
    try {
      parseRepoManifest({ schema_version: 9, workflow_mode: 'nope' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('schema_version must be 1');
    expect(message).toContain('project_id is required');
    expect(message).toContain('repo_slug is required');
    expect(message).toContain('workflow_mode must be one of');
  });
});

describe('computeCoChangeWarnings', () => {
  const pairs = [
    {
      id: 'rust-ts-parity',
      label: 'Rust and TypeScript parity',
      left_paths: ['crates/core/src/**'],
      right_paths: ['packages/bindings/src/**'],
      parity_test_paths: ['tests/parity.test.ts'],
      rationale: 'Bindings mirror the core API',
    },
    {
      id: 'proto-generated',
      label: 'Proto and generated Go',
      left_paths: ['api/*.proto'],
      right_paths: ['internal/pb'],
      rationale: 'Regenerate Go from the schema',
    },
  ];

  it('warns when only the left side changed (globstar match)', () => {
    const warnings = computeCoChangeWarnings(pairs, ['crates/core/src/lib.rs']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      id: 'rust-ts-parity',
      pair_id: 'rust-ts-parity',
      label: 'Rust and TypeScript parity',
      touched_side: 'left',
      missing_side: 'right',
      touched_paths: ['crates/core/src/lib.rs'],
      expected_counterpart_paths: ['packages/bindings/src/**'],
      parity_test_paths: ['tests/parity.test.ts'],
      rationale: 'Bindings mirror the core API',
    });
    expect(warnings[0]?.message).toContain('rust-ts-parity');
    expect(warnings[0]?.message).toContain('crates/core/src/lib.rs');
  });

  it('warns when only the right side changed (directory prefix match)', () => {
    const warnings = computeCoChangeWarnings(pairs, ['internal/pb/types.go']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.touched_side).toBe('right');
    expect(warnings[0]?.missing_side).toBe('left');
    expect(warnings[0]?.expected_counterpart_paths).toEqual(['api/*.proto']);
    expect(warnings[0]).not.toHaveProperty('parity_test_paths');
  });

  it('is silent when both sides changed or neither side changed', () => {
    expect(
      computeCoChangeWarnings(pairs, ['crates/core/src/lib.rs', 'packages/bindings/src/index.ts']),
    ).toEqual([]);
    expect(computeCoChangeWarnings(pairs, ['README.md'])).toEqual([]);
    expect(computeCoChangeWarnings(pairs, [])).toEqual([]);
  });

  it('reports each one-sided pair independently', () => {
    const warnings = computeCoChangeWarnings(pairs, ['crates/core/src/lib.rs', 'api/chat.proto']);
    expect(warnings.map((warning) => warning.id)).toEqual(['rust-ts-parity', 'proto-generated']);
  });

  it('matches single-star globs within one path segment only', () => {
    expect(computeCoChangeWarnings(pairs, ['api/nested/chat.proto'])).toEqual([]);
    expect(computeCoChangeWarnings(pairs, ['api/chat.proto'])).toHaveLength(1);
  });

  it('summarizes warnings in the integration report summary', () => {
    const warnings = computeCoChangeWarnings(pairs, ['crates/core/src/lib.rs']);
    const report: IntegrationReport = {
      status: 'success',
      exitCode: 0,
      stage: 'done',
      mode: 'batch',
      repo: '/tmp/repo',
      baseSha: 'base-sha',
      headSha: 'head-sha',
      refs: [],
      timings: {
        mergeMs: 0,
        combineMs: 0,
        prepareMs: 0,
        commitMs: 0,
        lockWaitMs: 0,
        fullTestMs: 0,
        totalMs: 0,
      },
      tests: null,
      conflictedFiles: [],
      co_change_warnings: warnings,
      error: null,
      recoveryHint: null,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:04.000Z',
    };
    const summary = summarizeIntegrationReport(report);
    expect(summary).toContain('Co-change warning:');
    expect(summary).toContain('rust-ts-parity');
    const clean = summarizeIntegrationReport({ ...report, co_change_warnings: [] });
    expect(clean).toContain('Co-change warnings: none');
  });
});
