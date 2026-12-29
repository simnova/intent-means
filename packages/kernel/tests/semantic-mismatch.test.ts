import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  detectCrossLaneVocabularyDrift,
  evaluateSemanticContracts,
  extractVocabularies,
  loadRepoManifestFromJson,
  summarizeIntegrationReport,
} from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  advanceMain,
  assertRun,
  cleanupTmpRoots,
  countLines,
  createBranch,
  createFixture,
  type Fixture,
  gitText,
  headSha,
  nodeCommand,
  parseReport,
  regenerateCommand,
  runIntegrate,
  statusPorcelain,
  testPassCommand,
  writeNodeScript,
} from './helpers/parallel-integrate-fixture.js';

type SemanticContract = Parameters<typeof evaluateSemanticContracts>[0][number];
type ExtractedVocabulary = ReturnType<typeof extractVocabularies>[number];
const parseManifest = (raw: unknown) => loadRepoManifestFromJson(JSON.stringify(raw));

type IntegrationReport = Parameters<typeof summarizeIntegrationReport>[0];

const CHANNELS_16 = [
  'wifi',
  'bluetooth',
  'ethernet',
  'cellular',
  'satellite',
  'mesh',
  'zigbee',
  'zwave',
  'lora',
  'nfc',
  'infrared',
  'uwb',
  'dsl',
  'fiber',
  'coaxial',
  'powerline',
];

const CHANNEL_ALIASES_16: ReadonlyArray<readonly [string, string[]]> = [
  ['wifi', ['wireless', 'wifi']],
  ['bluetooth', ['bt']],
  ['ethernet', ['lan']],
  ['cellular', ['mobile']],
  ['satellite', ['sat']],
  ['mesh', ['meshnet']],
  ['zigbee', ['zig']],
  ['zwave', ['zw']],
  ['lora', ['lorawan']],
  ['nfc', ['nearfield']],
  ['infrared', ['ir']],
  ['uwb', ['ultrawideband']],
  ['dsl', ['adsl']],
  ['fiber', ['fibre']],
  ['coaxial', ['coax']],
  ['powerline', ['plc']],
];

const TARGETS_16 = [
  'wifi',
  'bt',
  'lan',
  'cellular',
  'lorawan',
  'nfc',
  'ir',
  'fiber',
  'powerline',
  'wifi6',
  'bluetooth_le',
  'ethernet_10g',
  'cellular_5g',
  'satellite_geo',
  'mesh_wifi7',
  'zigbee_thread',
];

const MISSING_7_SORTED = [
  'bluetooth_le',
  'cellular_5g',
  'ethernet_10g',
  'mesh_wifi7',
  'satellite_geo',
  'wifi6',
  'zigbee_thread',
];

const MATCHED_9_SORTED = [
  'bt',
  'cellular',
  'fiber',
  'ir',
  'lan',
  'lorawan',
  'nfc',
  'powerline',
  'wifi',
];

function tsStringList(symbol: string, values: readonly string[], annotation = ''): string {
  const items = values.map((value) => `  "${value}",`).join('\n');
  return `export const ${symbol}${annotation} = [\n${items}\n];\n`;
}

function runtimeAdapterSource(): string {
  const aliasEntries = CHANNEL_ALIASES_16.map(
    ([key, aliases]) => `  ${key}: [${aliases.map((alias) => `"${alias}"`).join(', ')}],`,
  ).join('\n');
  return (
    tsStringList('CHANNELS', CHANNELS_16, ': readonly string[]') +
    `export const CHANNEL_ALIASES: Record<string, string[]> = {\n${aliasEntries}\n};\n`
  );
}

function contentTargetsSource(): string {
  return tsStringList('CONTENT_TARGETS', TARGETS_16);
}

function vocabBySymbol(
  vocabs: readonly ExtractedVocabulary[],
  symbol: string,
): ExtractedVocabulary | undefined {
  return vocabs.find((vocab) => vocab.symbol === symbol);
}

describe('extractVocabularies: TypeScript/JavaScript', () => {
  it('extracts string array constants with annotations and as const', () => {
    const content = [
      'export const CHANNELS = ["wifi", "bluetooth", "wifi"] as const;',
      "const EXTRA: readonly string[] = ['a', 'b', 'c'];",
      'export const TEMPLATED = [`alpha`, `beta`];',
      'export const SINGLE = "solo";',
      'const NUMBERS = [1, 2, 3];',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/channels.ts', content);
    expect(vocabBySymbol(vocabs, 'CHANNELS')).toMatchObject({
      file: 'src/channels.ts',
      kind: 'list',
      values: ['wifi', 'bluetooth'],
    });
    expect(vocabBySymbol(vocabs, 'EXTRA')?.values).toEqual(['a', 'b', 'c']);
    expect(vocabBySymbol(vocabs, 'TEMPLATED')?.values).toEqual(['alpha', 'beta']);
    expect(vocabBySymbol(vocabs, 'SINGLE')).toBeUndefined();
    expect(vocabBySymbol(vocabs, 'NUMBERS')).toBeUndefined();
  });

  it('ignores fake declarations inside strings and comments', () => {
    const content = [
      "const TEXT = \"export const FAKE = ['x', 'y', 'z', 'w'];\";",
      '// export const COMMENTED = ["a", "b", "c", "d"];',
      '/* const BLOCKED = ["a", "b", "c", "d"]; */',
      'export const REAL = ["one", "two", "three", "four"];',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/fake.mjs', content);
    expect(vocabs.map((vocab) => vocab.symbol)).toEqual(['REAL']);
  });

  it('skips regex literals so a quote inside one does not swallow later vocabularies', () => {
    const content = [
      'const QUOTE_RE = /"/;',
      'const FLAGS_RE = /foo\\/bar"/g;',
      'const WORD_RE = /foo/bar/g;',
      'const quotient = left / right;',
      'export const REAL = ["one", "two", "three", "four"];',
      'export const AFTER = ["alpha", "beta", "gamma"];',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/regex.ts', content);
    expect(vocabs.map((vocab) => vocab.symbol)).toEqual(['REAL', 'AFTER']);
    expect(vocabBySymbol(vocabs, 'REAL')?.values).toEqual(['one', 'two', 'three', 'four']);
    expect(vocabBySymbol(vocabs, 'AFTER')?.values).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('extracts alias maps with array values (flattened, de-duplicated)', () => {
    const content = [
      'export const CHANNEL_ALIASES: Record<string, string[]> = {',
      '  wifi: ["wireless", "wifi"],',
      '  bluetooth: ["bt", "wireless"],',
      '};',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/aliases.ts', content);
    expect(vocabBySymbol(vocabs, 'CHANNEL_ALIASES')).toEqual({
      file: 'src/aliases.ts',
      symbol: 'CHANNEL_ALIASES',
      kind: 'alias_map',
      values: ['wireless', 'wifi', 'bt'],
      aliasKeys: ['wifi', 'bluetooth'],
    });
  });

  it('extracts alias maps with single-string values', () => {
    const content = [
      'export const SHORTCUTS: Record<string, string> = {',
      '  wifi: "wireless",',
      '  bluetooth: "bt",',
      '  ethernet: "lan",',
      '  cellular: "mobile",',
      '};',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/shortcuts.js', content);
    expect(vocabBySymbol(vocabs, 'SHORTCUTS')).toMatchObject({
      kind: 'alias_map',
      values: ['wireless', 'bt', 'lan', 'mobile'],
      aliasKeys: ['wifi', 'bluetooth', 'ethernet', 'cellular'],
    });
  });

  it('extracts object-key label maps as lists of keys', () => {
    const content = [
      'export const REASON_LABELS = {',
      '  wifi_congested: "Wi-Fi congested",',
      '  wifi_disconnected: "Wi-Fi disconnected",',
      '  bluetooth_paired: "Bluetooth paired",',
      '  tracker_lost: "Tracker lost",',
      '};',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/reasons.ts', content);
    const labels = vocabBySymbol(vocabs, 'REASON_LABELS');
    expect(labels?.kind).toBe('list');
    expect(labels?.values).toEqual([
      'wifi_congested',
      'wifi_disconnected',
      'bluetooth_paired',
      'tracker_lost',
    ]);
    expect(labels?.aliasKeys).toEqual(labels?.values);
  });

  it('extracts object-key label maps wrapped in Object.freeze', () => {
    const content = [
      'export const HEALTH_REASON_LABELS = Object.freeze({',
      '  wifi_congested: "Wi-Fi congested",',
      '  wifi_disconnected: "Wi-Fi disconnected",',
      '  bluetooth_paired: "Bluetooth paired",',
      '  tracker_lost: "Tracker lost",',
      '});',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/reasons.ts', content);
    const labels = vocabBySymbol(vocabs, 'HEALTH_REASON_LABELS');
    expect(labels?.kind).toBe('list');
    expect(labels?.values).toEqual([
      'wifi_congested',
      'wifi_disconnected',
      'bluetooth_paired',
      'tracker_lost',
    ]);
    expect(labels?.aliasKeys).toEqual(labels?.values);
  });

  it('extracts Object.freeze-wrapped arrays like plain array literals', () => {
    const content = [
      'export const FREEZE_CHANNELS = Object.freeze(["wifi", "bluetooth", "ethernet", "cellular"]);',
      "export const ANNOTATED: readonly string[] = Object.freeze(['a', 'b', 'c']);",
      'export const SPACED = Object . freeze ( [ "x", "y" ] );',
      'export const CONST_FROZEN = Object.freeze(["p", "q"] as const);',
      'const FIRST = Object.freeze(["one", "two"]), SECOND = ["three", "four"];',
      'export const FROZEN_ALIASES = Object.freeze({',
      '  wifi: ["wireless", "wifi"],',
      '  bluetooth: ["bt"],',
      '});',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/frozen.ts', content);
    expect(vocabBySymbol(vocabs, 'FREEZE_CHANNELS')).toMatchObject({
      kind: 'list',
      values: ['wifi', 'bluetooth', 'ethernet', 'cellular'],
    });
    expect(vocabBySymbol(vocabs, 'ANNOTATED')?.values).toEqual(['a', 'b', 'c']);
    expect(vocabBySymbol(vocabs, 'SPACED')?.values).toEqual(['x', 'y']);
    expect(vocabBySymbol(vocabs, 'CONST_FROZEN')?.values).toEqual(['p', 'q']);
    // The closing paren of the freeze call must not swallow the next declarator.
    expect(vocabBySymbol(vocabs, 'FIRST')?.values).toEqual(['one', 'two']);
    expect(vocabBySymbol(vocabs, 'SECOND')?.values).toEqual(['three', 'four']);
    expect(vocabBySymbol(vocabs, 'FROZEN_ALIASES')).toMatchObject({
      kind: 'alias_map',
      values: ['wireless', 'wifi', 'bt'],
      aliasKeys: ['wifi', 'bluetooth'],
    });
  });

  it('extracts vocabularies declared after an initialized destructuring pattern', () => {
    const content = [
      "const { x } = load(), A = ['a', 'b'];",
      "const [y] = load(1, 2), B = ['c', 'd'];",
      "const { z }: { z: string } = load(), C = ['e', 'f'];",
      "const BEFORE = ['g'], { w } = load(), AFTER = ['h', 'i'];",
      '',
    ].join('\n');
    const vocabs = extractVocabularies('src/destructuring.ts', content);
    expect(vocabBySymbol(vocabs, 'A')?.values).toEqual(['a', 'b']);
    expect(vocabBySymbol(vocabs, 'B')?.values).toEqual(['c', 'd']);
    expect(vocabBySymbol(vocabs, 'C')?.values).toEqual(['e', 'f']);
    expect(vocabBySymbol(vocabs, 'BEFORE')?.values).toEqual(['g']);
    expect(vocabBySymbol(vocabs, 'AFTER')?.values).toEqual(['h', 'i']);
  });

  it('returns nothing for unsupported files', () => {
    expect(extractVocabularies('README.md', 'export const X = ["a"];')).toEqual([]);
    expect(extractVocabularies('src/empty.ts', '')).toEqual([]);
  });
});

describe('extractVocabularies: Go', () => {
  it('extracts const groups named by their common prefix', () => {
    const content = [
      'package channels',
      '',
      'type Channel string',
      '',
      'const (',
      '\tChannelWifi Channel = "wifi"',
      '\tChannelBluetooth Channel = "bluetooth"',
      '\tChannelEthernet Channel = "ethernet"',
      '\tChannelCellular Channel = "cellular"',
      '\tDefaultUpdateInterval = 30',
      ')',
      '',
      'const DefaultChannel = "wifi"',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('channels.go', content);
    const group = vocabs.find((vocab) => vocab.kind === 'const_group' && vocab.values.length === 4);
    expect(group).toMatchObject({
      symbol: 'Channel',
      kind: 'const_group',
      values: ['wifi', 'bluetooth', 'ethernet', 'cellular'],
    });
    expect(vocabBySymbol(vocabs, 'DefaultChannel')).toMatchObject({
      kind: 'const_group',
      values: ['wifi'],
    });
  });

  it('captures every value in multi-name const specs', () => {
    const content = [
      'package channels',
      '',
      'type Channel string',
      '',
      'const (',
      '\tChannelA, ChannelB = "a", "b"',
      '\tChannelC, ChannelD Channel = "c", "d"',
      ')',
      '',
      'const SoloA, SoloB = "solo_a", "solo_b"',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('channels.go', content);
    const group = vocabs.find((vocab) => vocab.kind === 'const_group' && vocab.values.length === 4);
    expect(group).toMatchObject({
      symbol: 'Channel',
      kind: 'const_group',
      values: ['a', 'b', 'c', 'd'],
    });
    expect(vocabBySymbol(vocabs, 'Solo')).toMatchObject({
      kind: 'const_group',
      values: ['solo_a', 'solo_b'],
    });
  });

  it('terminates a const entry after a rune literal before a multi-name entry', () => {
    const content = [
      'package channels',
      '',
      'const (',
      "\tChanA = 'a'",
      '\tChanB, ChanC = "b", "c"',
      '\tChanD = "d"',
      ')',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('channels.go', content);
    const group = vocabs.find((vocab) => vocab.kind === 'const_group' && vocab.values.length === 3);
    expect(group).toMatchObject({
      symbol: 'Chan',
      kind: 'const_group',
      values: ['b', 'c', 'd'],
    });
  });

  it('extracts struct json tags, skipping "-" and stripping options', () => {
    const content = [
      'package config',
      '',
      'type AdapterConfig struct {',
      '\tWifi string `json:"wifi"`',
      '\tBluetooth string `json:"bluetooth,omitempty"`',
      '\tInternal string `json:"-"`',
      '\tMapped string `json:"mapped_name,string"`',
      '\tUntagged string',
      '}',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('config.go', content);
    expect(vocabBySymbol(vocabs, 'AdapterConfig')).toEqual({
      file: 'config.go',
      symbol: 'AdapterConfig',
      kind: 'json_tags',
      values: ['wifi', 'bluetooth', 'mapped_name'],
    });
  });

  it('extracts struct json tags from grouped type declarations', () => {
    const content = [
      'package config',
      '',
      'type (',
      '\tAdapterConfig struct {',
      '\t\tWifi string `json:"wifi"`',
      '\t\tBluetooth string `json:"bluetooth,omitempty"`',
      '\t}',
      '\tOtherConfig[T any] struct {',
      '\t\tGamma string `json:"gamma"`',
      '\t\tDelta string `json:"delta"`',
      '\t}',
      '\tIgnored string',
      ')',
      '',
      'type Single struct {',
      '\tEpsilon string `json:"epsilon"`',
      '}',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('config.go', content);
    expect(vocabBySymbol(vocabs, 'AdapterConfig')).toEqual({
      file: 'config.go',
      symbol: 'AdapterConfig',
      kind: 'json_tags',
      values: ['wifi', 'bluetooth'],
    });
    expect(vocabBySymbol(vocabs, 'OtherConfig')?.values).toEqual(['gamma', 'delta']);
    expect(vocabBySymbol(vocabs, 'Ignored')).toBeUndefined();
    expect(vocabBySymbol(vocabs, 'Single')?.values).toEqual(['epsilon']);
  });
});

describe('extractVocabularies: Python', () => {
  it('extracts top-level UPPER_CASE lists and tuples only', () => {
    const content = [
      'CHANNELS = [',
      '    "wifi",',
      '    "bluetooth",',
      '    "ethernet",',
      ']',
      'TARGETS = ("alpha", "beta", "gamma", "delta")',
      'lowercase = ["no", "no", "no", "no"]',
      '',
      'def helper():',
      '    INNER = ["no", "no", "no", "no"]',
      '    return INNER',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('vocab.py', content);
    expect(vocabBySymbol(vocabs, 'CHANNELS')?.values).toEqual(['wifi', 'bluetooth', 'ethernet']);
    expect(vocabBySymbol(vocabs, 'TARGETS')).toMatchObject({
      kind: 'list',
      values: ['alpha', 'beta', 'gamma', 'delta'],
    });
    expect(vocabBySymbol(vocabs, 'lowercase')).toBeUndefined();
    expect(vocabBySymbol(vocabs, 'INNER')).toBeUndefined();
  });

  it('ignores fake UPPER_CASE lists inside triple-quoted docstrings', () => {
    const content = [
      '"""Example module.',
      '',
      'FAKE = ["fake-one", "fake-two", "fake-three", "fake-four"]',
      '"""',
      'REAL = ["one", "two", "three", "four"]',
      "'''",
      "ALSO_FAKE = ['x', 'y', 'z', 'w']",
      "'''",
      "SECOND = ['alpha', 'beta', 'gamma']",
      '# COMMENTED = ["no", "no", "no", "no"]',
      '',
    ].join('\n');
    const vocabs = extractVocabularies('vocab.py', content);
    expect(vocabs.map((vocab) => vocab.symbol)).toEqual(['REAL', 'SECOND']);
    expect(vocabBySymbol(vocabs, 'FAKE')).toBeUndefined();
    expect(vocabBySymbol(vocabs, 'ALSO_FAKE')).toBeUndefined();
    expect(vocabBySymbol(vocabs, 'REAL')?.values).toEqual(['one', 'two', 'three', 'four']);
  });
});

describe('extractVocabularies: JSON', () => {
  it('extracts a top-level string array with at least four items', () => {
    const vocabs = extractVocabularies('channels.json', '["a", "b", "c", "d", "a"]');
    expect(vocabs).toEqual([
      { file: 'channels.json', symbol: '', kind: 'list', values: ['a', 'b', 'c', 'd'] },
    ]);
  });

  it('extracts named top-level array properties with at least four string items', () => {
    const content = JSON.stringify({
      channels: ['wifi', 'bluetooth', 'ethernet', 'cellular'],
      small: ['a', 'b'],
      mixed: ['a', 'b', 'c', 4],
      nested: { inner: ['a', 'b', 'c', 'd', 'e'] },
    });
    const vocabs = extractVocabularies('config.json', content);
    expect(vocabs.map((vocab) => vocab.symbol)).toEqual(['channels']);
    expect(vocabs[0]?.values).toEqual(['wifi', 'bluetooth', 'ethernet', 'cellular']);
  });

  it('returns nothing for invalid JSON', () => {
    expect(extractVocabularies('broken.json', '{not json')).toEqual([]);
  });
});

describe('detectCrossLaneVocabularyDrift', () => {
  it('reproduces the 16-channel runtime vs 16-target content mismatch (9 matched, 7 missing)', () => {
    const warnings = detectCrossLaneVocabularyDrift([
      {
        lane: 'runtime',
        files: [{ path: 'packages/runtime/src/channels.ts', content: runtimeAdapterSource() }],
      },
      {
        lane: 'content',
        files: [{ path: 'packages/content/src/targets.ts', content: contentTargetsSource() }],
      },
    ]);
    expect(warnings).toHaveLength(1);
    const warning = warnings[0];
    expect(warning?.kind).toBe('cross_lane_drift');
    expect(warning?.severity).toBe('warning');
    expect(warning?.contractId).toBeUndefined();
    expect(warning?.left).toEqual({
      lane: 'runtime',
      file: 'packages/runtime/src/channels.ts',
      symbol: 'CHANNELS',
      aliasSymbol: 'CHANNEL_ALIASES',
      count: 16,
    });
    expect(warning?.right).toEqual({
      lane: 'content',
      file: 'packages/content/src/targets.ts',
      symbol: 'CONTENT_TARGETS',
      count: 16,
    });
    expect(warning?.matched).toEqual(MATCHED_9_SORTED);
    expect(warning?.missingInLeft).toEqual(MISSING_7_SORTED);
    expect(warning?.coverageRatio).toBeCloseTo(9 / 16);
    expect(warning?.summary).toContain('CHANNELS');
    expect(warning?.summary).toContain('wifi6');
  });

  it('reports no warning when the right side is fully covered by channels plus aliases', () => {
    const warnings = detectCrossLaneVocabularyDrift([
      {
        lane: 'runtime',
        files: [{ path: 'packages/runtime/src/channels.ts', content: runtimeAdapterSource() }],
      },
      {
        lane: 'content',
        files: [
          {
            path: 'packages/content/src/targets.ts',
            content: tsStringList('CONTENT_TARGETS', ['wifi', 'bt', 'lan', 'mobile']),
          },
        ],
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('reports no warning for unrelated disjoint lanes (no false positives)', () => {
    const warnings = detectCrossLaneVocabularyDrift([
      {
        lane: 'a',
        files: [
          {
            path: 'src/a.ts',
            content: tsStringList('A_VALUES', ['alpha', 'beta', 'gamma', 'delta']),
          },
        ],
      },
      {
        lane: 'b',
        files: [
          {
            path: 'src/b.ts',
            content: tsStringList('B_VALUES', ['one', 'two', 'three', 'four']),
          },
        ],
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('ignores test files in every lane', () => {
    const warnings = detectCrossLaneVocabularyDrift([
      {
        lane: 'runtime',
        files: [{ path: 'packages/runtime/src/channels.ts', content: runtimeAdapterSource() }],
      },
      {
        lane: 'content',
        files: [
          { path: 'packages/content/src/targets.test.ts', content: contentTargetsSource() },
          {
            path: 'packages/content/targets_test.go',
            content:
              'package content\nconst (\n\tTargetWifi = "wifi"\n\tTargetBt = "bt"\n\tTargetLan = "lan"\n\tTargetMissing = "wifi6"\n)\n',
          },
          {
            path: 'packages/content/test_targets.py',
            content: 'TARGETS = ["wifi", "bt", "lan", "wifi6"]\n',
          },
        ],
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('flags symmetric partial overlap even when right coverage is below 0.25', () => {
    const left = tsStringList('LEFT', ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']);
    const rightValues = [
      'a1',
      'a2',
      'a3',
      'a4',
      ...Array.from({ length: 16 }, (_unused, index) => `r${index}`),
    ];
    const warnings = detectCrossLaneVocabularyDrift([
      { lane: 'a', files: [{ path: 'src/left.ts', content: left }] },
      { lane: 'b', files: [{ path: 'src/right.ts', content: tsStringList('RIGHT', rightValues) }] },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.matched).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(warnings[0]?.missingInRight).toEqual(['a5', 'a6', 'a7', 'a8']);
    expect(warnings[0]?.missingInLeft).toHaveLength(16);
  });

  it('compares Go and TypeScript vocabularies across languages', () => {
    const go = [
      'package channels',
      '',
      'const (',
      '\tChannelWifi = "wifi"',
      '\tChannelBluetooth = "bluetooth"',
      '\tChannelEthernet = "ethernet"',
      '\tChannelCellular = "cellular"',
      ')',
      '',
    ].join('\n');
    const warnings = detectCrossLaneVocabularyDrift([
      { lane: 'go', files: [{ path: 'channels.go', content: go }] },
      {
        lane: 'ts',
        files: [
          {
            path: 'targets.ts',
            content: tsStringList('TARGETS', ['wifi', 'bluetooth', 'satellite', 'dsl', 'fiber']),
          },
        ],
      },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.matched).toEqual(['bluetooth', 'wifi']);
    expect(warnings[0]?.missingInLeft).toEqual(['dsl', 'fiber', 'satellite']);
  });

  it('caps drift warnings at 100 for highly overlapping lanes', () => {
    const shared = ['s0', 's1', 's2', 's3', 's4', 's5'];
    const laneContent = (prefix: string): string =>
      Array.from({ length: 20 }, (_unused, index) =>
        tsStringList(`${prefix}_${index}`, [
          ...shared,
          `${prefix.toLowerCase()}_${index}_a`,
          `${prefix.toLowerCase()}_${index}_b`,
          `${prefix.toLowerCase()}_${index}_c`,
          `${prefix.toLowerCase()}_${index}_d`,
        ]),
      ).join('');
    // Every left/right pair overlaps on the six shared values (6/10 covered
    // on each side), so uncapped detection would report 20x20 = 400 warnings.
    const warnings = detectCrossLaneVocabularyDrift([
      { lane: 'a', files: [{ path: 'src/left.ts', content: laneContent('LEFT') }] },
      { lane: 'b', files: [{ path: 'src/right.ts', content: laneContent('RIGHT') }] },
    ]);
    expect(warnings).toHaveLength(100);
  });

  it('does not falsely treat a 4-category-to-50-item grouping map as a companion alias map', () => {
    // 4 regions grouped onto 50 distinct channels: a grouping/lookup table,
    // not an alias map for the 4-item region list. Its 50 values exceed the
    // companion cap Math.max(4 * 4, 32) === 32, so it must not inflate the
    // region list's effective set from 4 to 54.
    const regions = ['forehead', 'cheek', 'chin', 'nose'];
    const channelsByRegion = regions.map((region, regionIndex) => {
      const channels = Array.from(
        { length: regionIndex < 2 ? 13 : 12 },
        (_unused, index) => `channel_${regionIndex}_${index}`,
      );
      return { region, channels };
    });
    const groupingEntries = channelsByRegion
      .map(
        ({ region, channels }) =>
          `  ${region}: [${channels.map((channel) => `"${channel}"`).join(', ')}],`,
      )
      .join('\n');
    const leftContent =
      tsStringList('GNM_CLINICAL_FACIAL_REGIONS', regions) +
      `export const REGION_TO_CHANNELS: Record<string, string[]> = {\n${groupingEntries}\n};\n`;
    const warnings = detectCrossLaneVocabularyDrift([
      { lane: 'runtime', files: [{ path: 'src/regions.ts', content: leftContent }] },
      {
        lane: 'content',
        files: [
          {
            path: 'src/right-regions.ts',
            content: tsStringList('RIGHT_REGIONS', ['forehead', 'cheek', 'scalp', 'neck']),
          },
        ],
      },
    ]);
    // No warning may attribute the grouping map to the 4-item region list.
    expect(warnings.every((warning) => warning.left.aliasSymbol !== 'REGION_TO_CHANNELS')).toBe(
      true,
    );
    const regionWarning = warnings.find(
      (warning) => warning.left.symbol === 'GNM_CLINICAL_FACIAL_REGIONS',
    );
    expect(regionWarning).toBeDefined();
    expect(regionWarning?.left.aliasSymbol).toBeUndefined();
    expect(regionWarning?.left.count).toBe(4);
    expect(regionWarning?.matched).toEqual(['cheek', 'forehead']);
    // Effective set stays the 4 regions: only chin/nose are missing on the
    // right, not the 50 channels from the grouping map.
    expect(regionWarning?.missingInRight).toEqual(['chin', 'nose']);
    expect(regionWarning?.missingInLeft).toEqual(['neck', 'scalp']);
  });

  it("does not merge a map's keys with its values when comparing across lanes", () => {
    // ACTOR_ANIM maps actor names (keys) to default animation names
    // (values). patient/nurse are not animation names and must not be
    // reported as missing from an animation catalog.
    const warnings = detectCrossLaneVocabularyDrift([
      {
        lane: 'server',
        files: [
          {
            path: 'src/server.mjs',
            content: 'export const ACTOR_ANIM = { patient: "breathe", nurse: "idle" };\n',
          },
        ],
      },
      {
        lane: 'actor',
        files: [
          {
            path: 'src/llm-actor.mjs',
            content: tsStringList('ANIM_NAMES', [
              'idle',
              'breathe',
              'nod',
              'cough',
              'point_chest',
              'wave',
            ]),
          },
        ],
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('does not fold a cross-domain phase-to-animation map into the phase list', () => {
    const warnings = detectCrossLaneVocabularyDrift([
      {
        lane: 'server',
        files: [
          {
            path: 'src/server.mjs',
            content:
              'export const PHASES = ["intro", "history", "vitals", "summary"];\n' +
              'export const PHASE_ANIMS = { intro: "wave", history: "nod", vitals: "point_chest", summary: "nod" };\n',
          },
        ],
      },
      {
        lane: 'actor',
        files: [
          {
            path: 'src/llm-actor.mjs',
            content: tsStringList('ANIM_TAGS', [
              'idle',
              'breathe',
              'nod',
              'cough',
              'point_chest',
              'wave',
            ]),
          },
        ],
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it('does not flag a narrow allowed-bones list against a spine catalog', () => {
    const leftContent = tsStringList('FREE_ALLOWED_BONES', [
      'head',
      'neck02',
      'neck03',
      'spine02',
      'spine03',
      'spine04',
      'shoulder01.L',
      'shoulder01.R',
    ]);
    const spineBones = ['spine01', 'spine02', 'spine03', 'spine04', 'spine05'];
    const warnings = detectCrossLaneVocabularyDrift([
      { lane: 'motion', files: [{ path: 'src/movements.ts', content: leftContent }] },
      {
        lane: 'collision',
        files: [{ path: 'src/collision.ts', content: tsStringList('SPINE_BONES', spineBones) }],
      },
    ]);
    expect(warnings).toEqual([]);

    // When both sides have the narrow allowed role, partial overlap is
    // still comparable drift.
    const bothAllowed = detectCrossLaneVocabularyDrift([
      { lane: 'motion', files: [{ path: 'src/movements.ts', content: leftContent }] },
      {
        lane: 'collision',
        files: [
          { path: 'src/collision.ts', content: tsStringList('SPINE_ALLOWED_BONES', spineBones) },
        ],
      },
    ]);
    expect(bothAllowed).toHaveLength(1);
    expect(bothAllowed[0]?.matched).toEqual(['spine02', 'spine03', 'spine04']);
  });
});

const CONTRACT_FILES: Record<string, string> = {
  'src/left.ts': [
    'export const LEFT = ["a", "b", "c", "d"];',
    'export const LEFT_ALIASES: Record<string, string[]> = {',
    '  a: ["alpha"],',
    '  b: ["beta"],',
    '  c: ["gamma"],',
    '  d: ["delta"],',
    '};',
    '',
  ].join('\n'),
  'src/right.ts': 'export const RIGHT = ["__RIGHT__"];\n',
};

function contractReader(
  rightValues: readonly string[],
  files: Record<string, string> = {},
): (relPath: string) => string | null {
  const merged: Record<string, string> = {
    ...CONTRACT_FILES,
    ...files,
    'src/right.ts': tsStringList('RIGHT', rightValues),
  };
  return (relPath) => merged[relPath] ?? null;
}

function baseContract(overrides: Partial<SemanticContract> = {}): SemanticContract {
  return {
    id: 'channels-parity',
    mode: 'exact',
    left_file: 'src/left.ts',
    left_symbol: 'LEFT',
    right_file: 'src/right.ts',
    right_symbol: 'RIGHT',
    ...overrides,
  };
}

describe('evaluateSemanticContracts', () => {
  it('exact: passes on equal sets and fails with exact missing items', () => {
    expect(
      evaluateSemanticContracts([baseContract()], contractReader(['d', 'c', 'b', 'a'])),
    ).toEqual([]);
    const warnings = evaluateSemanticContracts(
      [baseContract()],
      contractReader(['a', 'b', 'c', 'z']),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      kind: 'declared_contract',
      contractId: 'channels-parity',
      severity: 'warning',
      matched: ['a', 'b', 'c'],
      missingInLeft: ['z'],
      missingInRight: ['d'],
    });
    expect(warnings[0]?.coverageRatio).toBeCloseTo(0.75);
    expect(warnings[0]?.left.count).toBe(4);
    expect(warnings[0]?.right.count).toBe(4);
  });

  it('subset_of_left: right must be covered by left', () => {
    const contract = baseContract({ mode: 'subset_of_left' });
    expect(evaluateSemanticContracts([contract], contractReader(['a', 'b']))).toEqual([]);
    const warnings = evaluateSemanticContracts([contract], contractReader(['a', 'z']));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.missingInLeft).toEqual(['z']);
    expect(warnings[0]?.matched).toEqual(['a']);
  });

  it('subset_of_right: left must be covered by right', () => {
    const contract = baseContract({ mode: 'subset_of_right' });
    expect(
      evaluateSemanticContracts([contract], contractReader(['a', 'b', 'c', 'd', 'e'])),
    ).toEqual([]);
    const warnings = evaluateSemanticContracts([contract], contractReader(['a', 'b']));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.missingInRight).toEqual(['c', 'd']);
    expect(warnings[0]?.matched).toEqual(['a', 'b']);
  });

  it('mapped_coverage: right must be covered by left union its alias map', () => {
    const contract = baseContract({
      mode: 'mapped_coverage',
      left_alias_symbol: 'LEFT_ALIASES',
    });
    expect(
      evaluateSemanticContracts([contract], contractReader(['alpha', 'beta', 'a', 'd'])),
    ).toEqual([]);
    const warnings = evaluateSemanticContracts([contract], contractReader(['alpha', 'omega']));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.matched).toEqual(['alpha']);
    expect(warnings[0]?.missingInLeft).toEqual(['omega']);
    expect(warnings[0]?.left.aliasSymbol).toBe('LEFT_ALIASES');
    expect(warnings[0]?.left.count).toBe(4);
    // Without the alias symbol the alias names are not covered.
    const unmapped = evaluateSemanticContracts(
      [baseContract({ mode: 'mapped_coverage' })],
      contractReader(['alpha']),
    );
    expect(unmapped[0]?.missingInLeft).toEqual(['alpha']);
  });

  it('pairs a Go const_group with JS Object.freeze object keys', () => {
    const goContent = [
      'package reasons',
      '',
      'const (',
      '\tReasonWifiCongested = "wifi_congested"',
      '\tReasonWifiDisconnected = "wifi_disconnected"',
      '\tReasonBluetoothPaired = "bluetooth_paired"',
      '\tReasonTrackerLost = "tracker_lost"',
      ')',
      '',
    ].join('\n');
    const freezeLabels = (trackerKey: string): string =>
      [
        'export const HEALTH_REASON_LABELS = Object.freeze({',
        '  wifi_congested: "Wi-Fi congested",',
        '  wifi_disconnected: "Wi-Fi disconnected",',
        '  bluetooth_paired: "Bluetooth paired",',
        `  ${trackerKey}: "Tracker lost",`,
        '});',
        '',
      ].join('\n');
    const contract: SemanticContract = {
      id: 'reason-parity',
      mode: 'exact',
      left_file: 'reasons.go',
      left_symbol: 'Reason',
      right_file: 'reasons.ts',
      right_symbol: 'HEALTH_REASON_LABELS',
    };
    const readerFor = (trackerKey: string) => {
      const files: Record<string, string> = {
        'reasons.go': goContent,
        'reasons.ts': freezeLabels(trackerKey),
      };
      return (relPath: string) => files[relPath] ?? null;
    };
    // Same keys on both sides: the frozen JS object's keys satisfy the
    // Go const group's values exactly.
    expect(evaluateSemanticContracts([contract], readerFor('tracker_lost'))).toEqual([]);
    // A drifted key is a warning (not a not-found error), proving both
    // vocabularies were actually extracted.
    const warnings = evaluateSemanticContracts([contract], readerFor('tracker_missing'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      kind: 'declared_contract',
      severity: 'warning',
      matched: ['bluetooth_paired', 'wifi_congested', 'wifi_disconnected'],
      missingInLeft: ['tracker_missing'],
      missingInRight: ['tracker_lost'],
    });
    expect(warnings[0]?.left.count).toBe(4);
    expect(warnings[0]?.right.count).toBe(4);
  });

  it('missing file and missing symbol are error-severity warnings', () => {
    const missingFile = evaluateSemanticContracts(
      [baseContract({ left_file: 'src/nope.ts' })],
      contractReader(['a', 'b', 'c', 'd']),
    );
    expect(missingFile).toHaveLength(1);
    expect(missingFile[0]?.severity).toBe('error');
    expect(missingFile[0]?.summary).toContain('src/nope.ts');
    expect(missingFile[0]?.left.count).toBe(0);
    expect(missingFile[0]?.missingInLeft).toEqual(['a', 'b', 'c', 'd']);

    const missingSymbol = evaluateSemanticContracts(
      [baseContract({ left_symbol: 'NOPE' })],
      contractReader(['a']),
    );
    expect(missingSymbol[0]?.severity).toBe('error');
    expect(missingSymbol[0]?.summary).toContain('NOPE');

    const missingAlias = evaluateSemanticContracts(
      [
        baseContract({
          mode: 'mapped_coverage',
          left_alias_symbol: 'NOPE_ALIASES',
        }),
      ],
      contractReader(['a']),
    );
    expect(missingAlias[0]?.severity).toBe('error');
    expect(missingAlias[0]?.summary).toContain('NOPE_ALIASES');

    const missingRight = evaluateSemanticContracts(
      [baseContract({ right_file: 'src/gone.ts' })],
      contractReader(['a']),
    );
    expect(missingRight[0]?.severity).toBe('error');
    expect(missingRight[0]?.summary).toContain('src/gone.ts');
    expect(missingRight[0]?.right.count).toBe(0);
    expect(missingRight[0]?.missingInRight).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reports a missing symbol that merely extends a Go group prefix', () => {
    const goContent = [
      'package channels',
      '',
      'const (',
      '\tChanWifi = "wifi"',
      '\tChanBluetooth = "bluetooth"',
      '\tChanEthernet = "ethernet"',
      '\tChanCellular = "cellular"',
      ')',
      '',
    ].join('\n');
    const files: Record<string, string> = {
      'channels.go': goContent,
      'src/right.ts': tsStringList('RIGHT', ['wifi', 'bluetooth', 'ethernet', 'cellular']),
    };
    const reader = (relPath: string): string | null => files[relPath] ?? null;
    const missing = evaluateSemanticContracts(
      [
        baseContract({
          left_file: 'channels.go',
          left_symbol: 'ChannelMissing',
          right_file: 'src/right.ts',
          right_symbol: 'RIGHT',
        }),
      ],
      reader,
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]?.severity).toBe('error');
    expect(missing[0]?.summary).toContain('"ChannelMissing" not found');
    expect(missing[0]?.left.count).toBe(0);

    // The exact extracted group symbol still resolves.
    expect(
      evaluateSemanticContracts(
        [
          baseContract({
            left_file: 'channels.go',
            left_symbol: 'Chan',
            right_file: 'src/right.ts',
            right_symbol: 'RIGHT',
          }),
        ],
        reader,
      ),
    ).toEqual([]);
  });

  it('summarizes semantic warnings in the integration report summary', () => {
    const warnings = evaluateSemanticContracts(
      [baseContract()],
      contractReader(['a', 'b', 'c', 'z']),
    );
    const base: IntegrationReport = {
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
      semantic_warnings: warnings,
      error: null,
      recoveryHint: null,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:04.000Z',
    };
    expect(summarizeIntegrationReport(base)).toContain('Semantic warning:');
    expect(summarizeIntegrationReport(base)).toContain('channels-parity');
    expect(summarizeIntegrationReport({ ...base, semantic_warnings: [] })).toContain(
      'Semantic warnings: none',
    );
  });
});

describe('repo manifest semantic_contracts', () => {
  function minimalManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schema_version: 1,
      project_id: 'prj_demo',
      repo_slug: 'acme/demo',
      workflow_mode: 'pr_gated',
      ...overrides,
    };
  }

  const validContract = {
    id: 'channels-parity',
    label: 'Runtime channels cover content targets',
    mode: 'mapped_coverage',
    left_file: './packages/runtime/src/channels.ts',
    left_symbol: 'CHANNELS',
    left_alias_symbol: 'CHANNEL_ALIASES',
    right_file: 'packages/content/src/targets.ts',
    right_symbol: 'CONTENT_TARGETS',
    rationale: 'Every content target needs a runtime channel or alias',
  };

  it('parses and normalizes valid semantic contracts', () => {
    const manifest = parseManifest(minimalManifest({ semantic_contracts: [validContract] }));
    expect(manifest.semantic_contracts).toEqual([
      {
        ...validContract,
        left_file: 'packages/runtime/src/channels.ts',
      },
    ]);
    const fromJson = loadRepoManifestFromJson(
      JSON.stringify(minimalManifest({ semantic_contracts: [validContract] })),
    );
    expect(fromJson.semantic_contracts?.[0]?.mode).toBe('mapped_coverage');
    expect(parseManifest(minimalManifest())).toMatchObject({ project_id: 'prj_demo' });
    expect(parseManifest(minimalManifest()).semantic_contracts).toBeUndefined();
  });

  const invalidCases: ReadonlyArray<readonly [string, unknown, RegExp]> = [
    ['not an array', { semantic_contracts: {} }, /semantic_contracts must be an array/],
    ['entry not an object', { semantic_contracts: ['x'] }, /must be a plain object/],
    [
      'missing id',
      { semantic_contracts: [{ ...validContract, id: undefined }] },
      /semantic_contracts\[0\]\.id is required/,
    ],
    [
      'duplicate ids',
      { semantic_contracts: [validContract, validContract] },
      /duplicates an earlier semantic contract id/,
    ],
    [
      'invalid mode',
      { semantic_contracts: [{ ...validContract, id: 'other', mode: 'fuzzy' }] },
      /mode must be one of: exact, subset_of_left, subset_of_right, mapped_coverage/,
    ],
    [
      'missing left_file',
      { semantic_contracts: [{ ...validContract, id: 'other', left_file: undefined }] },
      /left_file/,
    ],
    [
      'blank right_file',
      { semantic_contracts: [{ ...validContract, id: 'other', right_file: '  ' }] },
      /right_file must be a non-blank string/,
    ],
    [
      'missing right_symbol',
      { semantic_contracts: [{ ...validContract, id: 'other', right_symbol: undefined }] },
      /right_symbol is required/,
    ],
    [
      'unknown key',
      { semantic_contracts: [{ ...validContract, id: 'other', level: 'high' }] },
      /has unknown key "level"/,
    ],
  ];

  for (const [name, overrides, pattern] of invalidCases) {
    it(`rejects semantic_contracts: ${name}`, () => {
      expect(() => parseManifest(minimalManifest(overrides as Record<string, unknown>))).toThrow(
        pattern,
      );
      expect(() => parseManifest(minimalManifest(overrides as Record<string, unknown>))).toThrow(
        /Invalid repo manifest:/,
      );
    });
  }
});

describe('integrate-parallel CLI: semantic mismatch', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  function createSemanticBranches(fixture: Fixture): string[] {
    createBranch(fixture, 'semantic-runtime', {
      'src/channels.ts': runtimeAdapterSource(),
    });
    createBranch(fixture, 'semantic-content', {
      'src/targets.ts': contentTargetsSource(),
    });
    return ['semantic-runtime', 'semantic-content'];
  }

  function markerTestCommand(fixture: Fixture): { command: string; marker: string } {
    const marker = path.join(fixture.outside, 'semantic-test-ran.txt');
    const script = writeNodeScript(
      fixture.outside,
      'test-semantic-marker.mjs',
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(marker)}, 'ran\\n');`,
        "console.log('Tests  3 passed (3)');",
        '',
      ].join('\n'),
    );
    return { command: nodeCommand(script), marker };
  }

  it('default mode merges cleanly and populates semantic_warnings with the exact missing items', async () => {
    const fixture = await createFixture();
    const names = createSemanticBranches(fixture);
    const beforeSha = headSha(fixture.repo);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      testPassCommand(fixture),
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('success');
    expect(report.stage).toBe('done');
    expect(report.semantic_warnings).toHaveLength(1);
    expect(report.semantic_warnings?.[0]?.missingInLeft).toEqual(MISSING_7_SORTED);
    expect(report.semantic_warnings?.[0]?.matched).toEqual(MATCHED_9_SORTED);
    expect(report.semantic_warnings?.[0]?.left.aliasSymbol).toBe('CHANNEL_ALIASES');
    expect(result.stderr).toContain('wifi6');
    expect(headSha(fixture.repo)).not.toBe(beforeSha);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('--fail-on-semantic-mismatch fails fast before prepare/commit/tests with stage semantic-check', async () => {
    const fixture = await createFixture();
    const names = createSemanticBranches(fixture);
    const beforeSha = headSha(fixture.repo);
    const prepareLinesBefore = countLines(fixture.prepareLog);
    const { command, marker } = markerTestCommand(fixture);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      command,
      '--fail-on-semantic-mismatch',
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('failed');
    expect(report.stage).toBe('semantic-check');
    expect(report.exitCode).toBe(1);
    expect(report.error ?? '').toContain('--fail-on-semantic-mismatch');
    expect(report.semantic_warnings).toHaveLength(1);
    expect(report.semantic_warnings?.[0]?.missingInLeft).toEqual(MISSING_7_SORTED);
    // Nothing was prepared, committed, or tested.
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(countLines(fixture.prepareLog)).toBe(prepareLinesBefore);
    expect(existsSync(marker)).toBe(false);
    // Existing failure pattern: staged merged changes remain for manual repair.
    expect(statusPorcelain(fixture.repo)).toContain('src/channels.ts');
  }, 30000);

  it('--fail-on-semantic-mismatch also fails fast in per-branch mode before any merge', async () => {
    const fixture = await createFixture();
    const names = createSemanticBranches(fixture);
    const beforeSha = headSha(fixture.repo);
    const prepareLinesBefore = countLines(fixture.prepareLog);
    const { command, marker } = markerTestCommand(fixture);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'per-branch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      command,
      '--fail-on-semantic-mismatch',
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('failed');
    expect(report.stage).toBe('semantic-check');
    expect(report.semantic_warnings?.[0]?.missingInLeft).toEqual(MISSING_7_SORTED);
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(countLines(fixture.prepareLog)).toBe(prepareLinesBefore);
    expect(existsSync(marker)).toBe(false);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('excludes already-merged refs from the semantic drift lanes', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'semantic-runtime', {
      'src/channels.ts': runtimeAdapterSource(),
    });
    createBranch(fixture, 'semantic-content', {
      'src/targets.ts': contentTargetsSource(),
    });
    // Merge the runtime branch into the target, then advance the target with
    // a new partial-overlap CHANNELS list. The already-merged runtime ref
    // must not become a lane: its target-side file change is not its own,
    // and a lane built from it would drift against the content targets.
    gitText(fixture.repo, [
      'merge',
      '--no-ff',
      '-m',
      'merge runtime into main',
      'semantic-runtime',
    ]);
    advanceMain(fixture, {
      'src/channels.ts': tsStringList('CHANNELS', [
        'wifi',
        'bt',
        'lan',
        'cellular',
        'lorawan',
        'extra_a',
        'extra_b',
        'extra_c',
      ]),
    });
    const beforeSha = headSha(fixture.repo);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      'semantic-runtime,semantic-content',
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      testPassCommand(fixture),
      '--fail-on-semantic-mismatch',
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('success');
    expect(report.semantic_warnings).toEqual([]);
    expect(report.refs.find((ref) => ref.ref === 'semantic-runtime')?.status).toBe(
      'already-merged',
    );
    expect(headSha(fixture.repo)).not.toBe(beforeSha);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('per-branch virtual lanes use each ref own content for the same path', async () => {
    const fixture = await createFixture();
    createBranch(fixture, 'vocab-left', {
      'src/vocab.ts': tsStringList('LEFT', ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']),
    });
    createBranch(fixture, 'vocab-right', {
      'src/vocab.ts': tsStringList('RIGHT', ['a1', 'a2', 'a3', 'a4', 'x1', 'x2', 'x3', 'x4']),
    });
    const beforeSha = headSha(fixture.repo);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      'vocab-left,vocab-right',
      '--mode',
      'per-branch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      testPassCommand(fixture),
      '--fail-on-semantic-mismatch',
      '--json',
    ]);
    assertRun(result, 1);
    const report = parseReport(result.stdout);
    expect(report.stage).toBe('semantic-check');
    expect(report.semantic_warnings).toHaveLength(1);
    expect(report.semantic_warnings?.[0]?.matched).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(report.semantic_warnings?.[0]?.missingInLeft).toEqual(['x1', 'x2', 'x3', 'x4']);
    expect(headSha(fixture.repo)).toBe(beforeSha);
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);

  it('--no-semantic-check omits semantic_warnings and merges cleanly', async () => {
    const fixture = await createFixture();
    const names = createSemanticBranches(fixture);
    const result = await runIntegrate(fixture.repo, [
      '--repo',
      fixture.repo,
      '--refs',
      names.join(','),
      '--mode',
      'batch',
      '--prepare',
      regenerateCommand(fixture),
      '--test-cmd',
      testPassCommand(fixture),
      '--no-semantic-check',
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.status).toBe('success');
    expect(report.semantic_warnings).toBeUndefined();
    expect(statusPorcelain(fixture.repo)).toBe('');
  }, 30000);
});
