import {
  type CoChangePair,
  evaluateCoChangePairs,
  validateCoChangePairs,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

function makePair(overrides: Partial<CoChangePair> = {}): CoChangePair {
  return {
    id: 'q72-wire-parity',
    label: 'Q72 wire codec parity (Go <-> JS)',
    left_paths: ['internal/transport/wire.go'],
    right_paths: ['internal/viewer/web/q72-wire.mjs'],
    parity_test_paths: ['internal/viewer/test/q72_wire_ltr.test.mjs'],
    rationale: 'The Go and JS Q72 wire codecs must stay byte-for-byte identical.',
    ...overrides,
  };
}

describe('evaluateCoChangePairs', () => {
  it('warns with the right-side counterparts when only a left path is touched', () => {
    const result = evaluateCoChangePairs(['internal/transport/wire.go'], [makePair()]);

    expect(result.paired_complete).toEqual([]);
    expect(result.warnings).toEqual([
      {
        pair_id: 'q72-wire-parity',
        label: 'Q72 wire codec parity (Go <-> JS)',
        touched_paths: ['internal/transport/wire.go'],
        missing_counterparts: ['internal/viewer/web/q72-wire.mjs'],
        parity_test_paths: ['internal/viewer/test/q72_wire_ltr.test.mjs'],
        rationale: 'The Go and JS Q72 wire codecs must stay byte-for-byte identical.',
      },
    ]);
  });

  it('warns with the left-side counterparts when only a right path is touched', () => {
    const result = evaluateCoChangePairs(['internal/viewer/web/q72-wire.mjs'], [makePair()]);

    expect(result.paired_complete).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      pair_id: 'q72-wire-parity',
      touched_paths: ['internal/viewer/web/q72-wire.mjs'],
      missing_counterparts: ['internal/transport/wire.go'],
      parity_test_paths: ['internal/viewer/test/q72_wire_ltr.test.mjs'],
    });
  });

  it('records paired_complete and no warning when both sides are touched', () => {
    const result = evaluateCoChangePairs(
      ['internal/transport/wire.go', 'internal/viewer/web/q72-wire.mjs'],
      [makePair()],
    );

    expect(result.warnings).toEqual([]);
    expect(result.paired_complete).toEqual(['q72-wire-parity']);
  });

  it('is silent when neither side is touched', () => {
    expect(evaluateCoChangePairs(['README.md'], [makePair()])).toEqual({
      warnings: [],
      paired_complete: [],
    });
    expect(evaluateCoChangePairs([], [makePair()])).toEqual({
      warnings: [],
      paired_complete: [],
    });
    expect(evaluateCoChangePairs(['internal/transport/wire.go'], [])).toEqual({
      warnings: [],
      paired_complete: [],
    });
  });

  it('defaults parity_test_paths to an empty array when the pair omits them', () => {
    const pair = makePair();
    delete pair.parity_test_paths;

    const result = evaluateCoChangePairs(['internal/transport/wire.go'], [pair]);

    expect(result.warnings[0]?.parity_test_paths).toEqual([]);
  });

  it("strips leading './' and unifies backslashes in changed files and pair paths", () => {
    const pair = makePair({
      left_paths: ['./internal/transport/wire.go'],
      right_paths: ['internal\\viewer\\web\\q72-wire.mjs'],
    });

    const result = evaluateCoChangePairs(['./internal\\transport\\wire.go'], [pair]);

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.touched_paths).toEqual(['internal/transport/wire.go']);
    expect(result.warnings[0]?.missing_counterparts).toEqual(['internal/viewer/web/q72-wire.mjs']);
  });

  it("matches directory prefixes ending in '/' and exact paths only", () => {
    const pair = makePair({
      left_paths: ['internal/transport/'],
      right_paths: ['internal/viewer/web/'],
    });

    const warning = evaluateCoChangePairs(['internal/transport/wire.go'], [pair]);
    expect(warning.warnings).toHaveLength(1);
    expect(warning.warnings[0]?.missing_counterparts).toEqual(['internal/viewer/web/']);

    const complete = evaluateCoChangePairs(
      ['internal/transport/wire.go', 'internal/viewer/web/q72-wire.mjs'],
      [pair],
    );
    expect(complete.warnings).toEqual([]);
    expect(complete.paired_complete).toEqual(['q72-wire-parity']);

    // A prefix without a trailing slash is an exact path, not a subtree match.
    const exactOnly = evaluateCoChangePairs(
      ['internal/transport/wire.go'],
      [makePair({ left_paths: ['internal/transport'] })],
    );
    expect(exactOnly).toEqual({ warnings: [], paired_complete: [] });
  });

  it('reports only the touched paths of the touched side, deduplicated, in input order', () => {
    const result = evaluateCoChangePairs(
      [
        'README.md',
        './internal/transport/wire.go',
        'internal/transport/wire.go',
        'internal/transport/audio_wire.go',
      ],
      [
        makePair({
          left_paths: ['internal/transport/wire.go', 'internal/transport/audio_wire.go'],
        }),
      ],
    );

    expect(result.warnings[0]?.touched_paths).toEqual([
      'internal/transport/wire.go',
      'internal/transport/audio_wire.go',
    ]);
  });

  it('evaluates multiple pairs independently in pair order', () => {
    const audioPair = makePair({
      id: 'audio-wire-parity',
      label: 'Audio wire parity',
      left_paths: ['internal/transport/audio_wire.go'],
      right_paths: ['internal/viewer/test/audio_wire.test.mjs'],
      parity_test_paths: undefined,
    });
    const healthPair = makePair({
      id: 'health-summary-parity',
      label: 'Health summary parity',
      left_paths: ['internal/transport/health_summary.go'],
      right_paths: ['internal/viewer/web/dashboard-helpers.mjs'],
      parity_test_paths: undefined,
    });

    const result = evaluateCoChangePairs(
      [
        'internal/viewer/web/q72-wire.mjs',
        'internal/transport/wire.go',
        'internal/transport/audio_wire.go',
      ],
      [makePair(), audioPair, healthPair],
    );

    expect(result.paired_complete).toEqual(['q72-wire-parity']);
    expect(result.warnings.map((warning) => warning.pair_id)).toEqual(['audio-wire-parity']);
    expect(result.warnings[0]?.missing_counterparts).toEqual([
      'internal/viewer/test/audio_wire.test.mjs',
    ]);
  });

  it('does not mutate the pairs or changed files it is given', () => {
    const pair = makePair();
    const changed = ['internal/transport/wire.go'];
    const before = JSON.stringify({ pair, changed });

    const result = evaluateCoChangePairs(changed, [pair]);
    result.warnings[0]?.missing_counterparts.push('mutated.ts');
    result.warnings[0]?.parity_test_paths.push('mutated.ts');

    expect(JSON.stringify({ pair, changed })).toBe(before);
  });
});

describe('validateCoChangePairs', () => {
  it('normalizes paths and trims text fields', () => {
    const validated = validateCoChangePairs([
      {
        id: '  q72-wire-parity  ',
        label: '  Q72 wire codec parity  ',
        left_paths: ['./internal/transport/wire.go', 'internal\\transport\\wire.go'],
        right_paths: ['internal/viewer/web/q72-wire.mjs'],
        parity_test_paths: ['./internal/viewer/test/q72_wire_ltr.test.mjs'],
        rationale: '  Byte-for-byte identical codecs.  ',
      },
    ]);

    expect(validated).toEqual([
      {
        id: 'q72-wire-parity',
        label: 'Q72 wire codec parity',
        left_paths: ['internal/transport/wire.go'],
        right_paths: ['internal/viewer/web/q72-wire.mjs'],
        parity_test_paths: ['internal/viewer/test/q72_wire_ltr.test.mjs'],
        rationale: 'Byte-for-byte identical codecs.',
      },
    ]);
  });

  it('omits parity_test_paths when absent and accepts an empty pair list', () => {
    const pair = makePair();
    delete pair.parity_test_paths;

    expect(validateCoChangePairs([pair])[0]).toEqual({
      id: 'q72-wire-parity',
      label: 'Q72 wire codec parity (Go <-> JS)',
      left_paths: ['internal/transport/wire.go'],
      right_paths: ['internal/viewer/web/q72-wire.mjs'],
      rationale: 'The Go and JS Q72 wire codecs must stay byte-for-byte identical.',
    });
    expect(validateCoChangePairs([])).toEqual([]);
  });

  it('rejects non-array input and non-object entries', () => {
    expect(() => validateCoChangePairs('not-an-array')).toThrow(/co_change_pairs must be an array/);
    expect(() => validateCoChangePairs(null)).toThrow(/co_change_pairs must be an array/);
    expect(() => validateCoChangePairs(['not-an-object'])).toThrow(/must be an object/);
    expect(() => validateCoChangePairs([[]])).toThrow(/must be an object/);
  });

  it('rejects missing or blank id, label, and rationale', () => {
    const base = makePair();
    expect(() => validateCoChangePairs([{ ...base, id: '  ' }])).toThrow(/\.id is required/);
    expect(() => validateCoChangePairs([{ ...base, label: '' }])).toThrow(/\.label is required/);
    expect(() => validateCoChangePairs([{ ...base, rationale: undefined }])).toThrow(
      /\.rationale is required/,
    );
  });

  it('rejects duplicate pair ids', () => {
    expect(() => validateCoChangePairs([makePair(), makePair()])).toThrow(
      /duplicate.*must be unique/,
    );
  });

  it('rejects empty or non-string path lists on either side', () => {
    const base = makePair();
    expect(() => validateCoChangePairs([{ ...base, left_paths: [] }])).toThrow(
      /left_paths must contain at least one path/,
    );
    expect(() => validateCoChangePairs([{ ...base, right_paths: ['./'] }])).toThrow(
      /right_paths must be a non-empty path/,
    );
    expect(() => validateCoChangePairs([{ ...base, left_paths: [42] }])).toThrow(
      /left_paths must be a string array/,
    );
    expect(() => validateCoChangePairs([{ ...base, right_paths: 'a/b.ts' }])).toThrow(
      /right_paths must be a string array/,
    );
    expect(() => validateCoChangePairs([{ ...base, parity_test_paths: [null] }])).toThrow(
      /parity_test_paths must be a string array/,
    );
  });

  it('rejects absolute, traversing, and glob paths', () => {
    const base = makePair();
    expect(() => validateCoChangePairs([{ ...base, left_paths: ['/etc/passwd'] }])).toThrow(
      /must be a relative path/,
    );
    expect(() => validateCoChangePairs([{ ...base, left_paths: ['../secret.ts'] }])).toThrow(
      /must not contain '\.\.'/,
    );
    expect(() => validateCoChangePairs([{ ...base, left_paths: ['internal/**/*.go'] }])).toThrow(
      /directory prefix ending in '\/'/,
    );
  });

  it('rejects a pair whose left and right paths overlap', () => {
    expect(() =>
      validateCoChangePairs([makePair({ right_paths: ['./internal/transport/wire.go'] })]),
    ).toThrow(/must not overlap/);
  });

  it('rejects equal left/right paths, naming both paths', () => {
    let message = '';
    try {
      validateCoChangePairs([makePair({ left_paths: ['src/a.ts'], right_paths: ['src/a.ts'] })]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('must not overlap');
    expect(message).toContain('"src/a.ts"');
    // Both sides are named even though the strings are equal.
    expect(message.match(/src\/a\.ts/g)).toHaveLength(2);
  });

  it('rejects a left directory prefix covering a right path, naming both paths', () => {
    expect(() =>
      validateCoChangePairs([makePair({ left_paths: ['src/'], right_paths: ['src/a.ts'] })]),
    ).toThrow(/must not overlap: "src\/" overlaps "src\/a\.ts"/);
    expect(() =>
      validateCoChangePairs([makePair({ left_paths: ['src/'], right_paths: ['src/sub/'] })]),
    ).toThrow(/must not overlap/);
  });

  it('rejects a right directory prefix covering a left path, naming both paths', () => {
    expect(() =>
      validateCoChangePairs([makePair({ left_paths: ['src/a.ts'], right_paths: ['src/'] })]),
    ).toThrow(/must not overlap: "src\/a\.ts" overlaps "src\/"/);
    expect(() =>
      validateCoChangePairs([makePair({ left_paths: ['src/sub/'], right_paths: ['src/'] })]),
    ).toThrow(/must not overlap/);
  });

  it('accepts sibling paths that share a string prefix but no segment', () => {
    expect(
      validateCoChangePairs([makePair({ left_paths: ['src/foo'], right_paths: ['src/foobar'] })]),
    ).toHaveLength(1);
    expect(
      validateCoChangePairs([
        makePair({ left_paths: ['src/foo/'], right_paths: ['src/foobar/a.ts'] }),
      ]),
    ).toHaveLength(1);
    expect(
      validateCoChangePairs([makePair({ left_paths: ['src/'], right_paths: ['srcfoo/a.ts'] })]),
    ).toHaveLength(1);
  });

  it('accepts a plain prefix without a trailing slash covering the other side', () => {
    // Without a trailing slash a path is exact-only in co-change.ts, so
    // `src/foo` does not cover `src/foo/bar.ts`.
    expect(
      validateCoChangePairs([
        makePair({ left_paths: ['src/foo'], right_paths: ['src/foo/bar.ts'] }),
      ]),
    ).toHaveLength(1);
  });

  it('accepts overlap involving a ? glob-like path (out of scope)', () => {
    expect(
      validateCoChangePairs([makePair({ left_paths: ['src/?.ts'], right_paths: ['src/a.ts'] })]),
    ).toHaveLength(1);
  });

  it('allows parity_test_paths to repeat a side path', () => {
    const validated = validateCoChangePairs([
      makePair({
        left_paths: ['internal/transport/audio_wire.go'],
        right_paths: ['internal/viewer/test/audio_wire.test.mjs'],
        parity_test_paths: ['internal/viewer/test/audio_wire.test.mjs'],
      }),
    ]);
    expect(validated[0]?.parity_test_paths).toEqual(['internal/viewer/test/audio_wire.test.mjs']);
  });

  it('round-trips through evaluateCoChangePairs after validation', () => {
    const validated = validateCoChangePairs([
      {
        ...makePair(),
        left_paths: ['./internal\\transport\\wire.go'],
      },
    ]);

    const result = evaluateCoChangePairs(['internal/transport/wire.go'], validated);
    expect(result.warnings[0]?.missing_counterparts).toEqual(['internal/viewer/web/q72-wire.mjs']);
  });
});
