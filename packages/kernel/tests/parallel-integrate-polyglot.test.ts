import {
  type IntegrationReport,
  parseExecutedTestCount,
  summarizeIntegrationReport,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

function goEvent(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

const UNDETECTED = { detected: false, count: 0, matchedPattern: null, evidence: 'none' } as const;

describe('go test -json (go-test-json)', () => {
  it('counts passing test events including subtests, not skips, fails or package passes', () => {
    const output = [
      goEvent({ Time: '2026-01-01T00:00:00.123-05:00', Action: 'start', Package: 'example.com/p' }),
      goEvent({ Action: 'run', Package: 'example.com/p', Test: 'TestA' }),
      goEvent({ Action: 'pass', Package: 'example.com/p', Test: 'TestA/sub_one' }),
      goEvent({ Action: 'skip', Package: 'example.com/p', Test: 'TestA/sub_two' }),
      goEvent({ Action: 'pass', Package: 'example.com/p', Test: 'TestA' }),
      goEvent({ Action: 'fail', Package: 'example.com/p', Test: 'TestB' }),
      goEvent({ Action: 'pass', Package: 'example.com/p', Test: 'TestC' }),
      goEvent({ Action: 'pass', Package: 'example.com/p' }),
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 3,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
    });
  });

  it('ignores misleading Output text inside events', () => {
    const output = [
      goEvent({
        Action: 'output',
        Package: 'example.com/p',
        Test: 'TestA',
        Output: 'Tests  5 passed --- PASS: fake (0.00s)\n',
      }),
      goEvent({
        Action: 'output',
        Package: 'example.com/p',
        Output: 'ok  \texample.com/p\t0.104s\n',
      }),
      goEvent({ Action: 'pass', Package: 'example.com/p', Test: 'TestA' }),
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
    });
  });

  it('is detected with count 0 when events exist but no test passes', () => {
    const output = [
      goEvent({ Action: 'output', Package: 'p', Output: 'Tests  5 passed\n' }),
      goEvent({ Action: 'skip', Package: 'p', Test: 'TestA' }),
      goEvent({ Action: 'fail', Package: 'p', Test: 'TestB' }),
      goEvent({ Action: 'pass', Package: 'p', Test: '' }),
      goEvent({ Action: 'pass', Package: 'p' }),
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 0,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
    });
  });

  it('does not let the zero result mask other test-level evidence', () => {
    const output = `${goEvent({ Action: 'run', Package: 'p', Test: 'TestA' })}\nTests  2 passed (2)`;
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
    });
  });

  it('parses turbo-prefixed events without corrupting the JSON Time field', () => {
    const output = `@scope/pkg:test: ${goEvent({ Time: '2026-01-01T01:02:03.456-05:00', Action: 'pass', Package: 'example.com/p', Test: 'TestA' })}`;
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
    });
  });

  it('ignores malformed JSON and JSON objects that are not go events', () => {
    expect(parseExecutedTestCount('{"Action":"pass",')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('{"foo":"bar"}')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount(goEvent({ Action: 'pass' }))).toEqual(UNDETECTED);
    expect(parseExecutedTestCount(goEvent({ Action: 7, Package: 'p', Test: 'TestA' }))).toEqual(
      UNDETECTED,
    );
  });

  it('sums with other test-level evidence in polyglot output, keeping the first label', () => {
    const goFirst = [
      goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' }),
      goEvent({ Action: 'pass', Package: 'p', Test: 'TestB' }),
      'Tests  3 passed (3)',
    ].join('\n');
    expect(parseExecutedTestCount(goFirst)).toEqual({
      detected: true,
      count: 5,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
    });
    const vitestFirst = `Tests  3 passed (3)\n${goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' })}`;
    expect(parseExecutedTestCount(vitestFirst)).toEqual({
      detected: true,
      count: 4,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
    });
  });

  it('a zero-pass event stream does not mask dot, file or package evidence from other runners', () => {
    const zeroEvents = [
      goEvent({ Action: 'skip', Package: 'p', Test: 'TestSkipped' }),
      goEvent({ Action: 'pass', Package: 'p' }),
    ].join('\n');
    // Real node dot-reporter shape: 11 wrapped lines of 20 dots plus a
    // closing line of 16 dots, then the following make output.
    const realDots = [
      ...Array.from({ length: 11 }, () => '.'.repeat(20)),
      '.'.repeat(16),
      'node --check internal/viewer/web/feedback.mjs',
      'PASS test-js',
    ].join('\n');
    expect(parseExecutedTestCount(`${zeroEvents}\n${realDots}`)).toEqual({
      detected: true,
      count: 236,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount(`${zeroEvents}\nTest Files  2 passed (2)`)).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'vitest-files',
      evidence: 'file-count',
    });
    expect(
      parseExecutedTestCount(
        `${zeroEvents}\nok  \tgithub.com/simnova/open-cloudxr/internal/transport\t2.180s`,
      ),
    ).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
    // With no lower-tier evidence at all, the zero still wins over the
    // zero marker and generic tiers.
    expect(parseExecutedTestCount(`${zeroEvents}\nNo tests found`)).toEqual({
      detected: true,
      count: 0,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
    });
  });
});

describe('go test -v (go-test-verbose)', () => {
  it('counts PASS lines including indented subtests', () => {
    const output = [
      '=== RUN   TestA',
      '--- PASS: TestA (0.00s)',
      '    --- PASS: TestA/sub_one (0.01s)',
      '    --- SKIP: TestA/sub_two (0.00s)',
      '--- PASS: TestB (1s)',
      'PASS',
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 3,
      matchedPattern: 'go-test-verbose',
      evidence: 'test-count',
    });
  });

  it('parses turbo-prefixed PASS lines', () => {
    expect(parseExecutedTestCount('@scope/pkg:test: --- PASS: TestA (0.00s)')).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-verbose',
      evidence: 'test-count',
    });
  });

  it('ignores non-PASS, malformed and source-location log lines', () => {
    expect(parseExecutedTestCount('--- SKIP: TestA (0.00s)')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('--- FAIL: TestA (0.00s)')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('--- PASS: TestA')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('--- PASS: TestA (fast)')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('--- PASS: TestA (0.00s) extra')).toEqual(UNDETECTED);
    // `t.Log` output under -v carries a file:line prefix; the quoted text
    // must not be reclassified as a summary line after prefix stripping.
    expect(parseExecutedTestCount('    foo_test.go:10: --- PASS: fake (0.00s)')).toEqual(
      UNDETECTED,
    );
    // Quoted log text must not add to the real PASS lines around it.
    const withLog = [
      '--- PASS: TestA (0.00s)',
      '    foo_test.go:10: Tests  5 passed --- PASS: fake',
      '    foo_test.go:10: --- PASS: fake (0.00s)',
      '--- PASS: TestB (0.00s)',
    ].join('\n');
    expect(parseExecutedTestCount(withLog)).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'go-test-verbose',
      evidence: 'test-count',
    });
  });

  it('wins over the ok package summary that follows it', () => {
    const output = '--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\nok pkg 0.1s';
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'go-test-verbose',
      evidence: 'test-count',
    });
  });

  it('sums with node TAP lines in polyglot output', () => {
    const output = '--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\n# pass 3\n# fail 1';
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 6,
      matchedPattern: 'go-test-verbose',
      evidence: 'test-count',
    });
  });
});

describe('go test default summaries (go-test-packages)', () => {
  it('counts one package per ok line', () => {
    expect(parseExecutedTestCount('ok pkg 0.2s')).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
    expect(
      parseExecutedTestCount('ok  \texample.com/a\t0.123s\nok  \texample.com/b\t1.234s'),
    ).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
  });

  it('counts the exact real OpenCloudXR tabbed summaries, timed and cached', () => {
    expect(
      parseExecutedTestCount('ok  \tgithub.com/simnova/open-cloudxr/internal/transport\t2.180s'),
    ).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
    expect(
      parseExecutedTestCount('ok  \tgithub.com/simnova/open-cloudxr/internal/transport\t(cached)'),
    ).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
  });

  it('counts cached and coverage summaries', () => {
    expect(parseExecutedTestCount('ok pkg (cached)')).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
    expect(parseExecutedTestCount('ok pkg 0.2s coverage: 81.0% of statements')).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
  });

  it('is detected with count 0 for a no-tests-to-run package', () => {
    expect(parseExecutedTestCount('ok pkg 0.2s [no tests to run]')).toEqual({
      detected: true,
      count: 0,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
    const mixed = 'ok pkg 0.2s [no tests to run]\nok other 0.3s';
    expect(parseExecutedTestCount(mixed)).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
  });

  it('parses turbo-prefixed ok lines', () => {
    expect(parseExecutedTestCount('@scope/pkg:test: ok example.com/pkg 0.2s')).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
  });

  it('ignores no-test-files, FAIL and prose lines', () => {
    expect(parseExecutedTestCount('?   pkg [no test files]')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('FAIL pkg 0.2s')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('looks ok pkg 5.0s')).toEqual(UNDETECTED);
  });

  it('runs before the zero marker check but after file-level evidence', () => {
    expect(parseExecutedTestCount('ok pkg 0.2s\nNo tests found')).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'go-test-packages',
      evidence: 'package-count',
    });
    expect(parseExecutedTestCount('Test Files  2 passed (2)\nok pkg 0.2s')).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'vitest-files',
      evidence: 'file-count',
    });
  });
});

describe('node --test dot reporter (node-test-dot)', () => {
  const dots = (n: number): string => '.'.repeat(n);

  it('counts wrapped runs of 25 and 45 like real reporter output', () => {
    expect(parseExecutedTestCount(`${dots(20)}\n${dots(5)}`)).toEqual({
      detected: true,
      count: 25,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount(`${dots(20)}\n${dots(20)}\n${dots(5)}`)).toEqual({
      detected: true,
      count: 45,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount(`${dots(20)}\n${dots(20)}`)).toEqual({
      detected: true,
      count: 40,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
  });

  it('counts the exact real 236-dot output followed by node --check and PASS lines', () => {
    const output = [
      ...Array.from({ length: 11 }, () => '.'.repeat(20)),
      '.'.repeat(16),
      'node --check internal/viewer/web/feedback.mjs',
      'PASS test-js',
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 236,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
  });

  it('counts a short single-line run of at least 4 characters', () => {
    expect(parseExecutedTestCount('....')).toEqual({
      detected: true,
      count: 4,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
  });

  it('counts dots but not X characters', () => {
    expect(parseExecutedTestCount('.....X')).toEqual({
      detected: true,
      count: 5,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount('XXX.')).toEqual({
      detected: true,
      count: 1,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
  });

  it('sums two runs separated by other output or ended by a short line', () => {
    const separated = `${dots(20)}\n${dots(5)}\ncompiling package b\n${dots(20)}\n${dots(5)}`;
    expect(parseExecutedTestCount(separated).count).toBe(50);
    const backToBack = `${dots(20)}\n${dots(5)}\n${dots(20)}\n${dots(5)}`;
    expect(parseExecutedTestCount(backToBack)).toEqual({
      detected: true,
      count: 50,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
  });

  it('starts a new run at a larger width', () => {
    const output = `${dots(20)}\n${dots(25)}\n${dots(5)}`;
    expect(parseExecutedTestCount(output).count).toBe(50);
  });

  it('parses turbo-prefixed wrapped lines', () => {
    const output = `@scope/pkg:test: ${dots(20)}\n@scope/pkg:test: ${dots(5)}`;
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 25,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
  });

  it('never matches prose, short runs, all-X runs or indented lines', () => {
    for (const output of [
      'Loading...',
      '...',
      '..',
      '.',
      'XXXX',
      'wait ... done',
      'foo....',
      '50K .......... ..........',
      '- ....',
      '  .....',
      '1....',
    ]) {
      expect(parseExecutedTestCount(output), output).toEqual(UNDETECTED);
    }
    // pytest -q progress dots carry a summary suffix and are not candidates.
    expect(parseExecutedTestCount('....  [100%]')).toEqual(UNDETECTED);
  });

  it('runs only without test-level evidence and before the file-level tier', () => {
    expect(parseExecutedTestCount(`${dots(5)}\nTests  2 passed (2)`)).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount(`${dots(5)}\nTest Files  2 passed (2)`)).toEqual({
      detected: true,
      count: 5,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
    });
  });
});

describe('existing parsers and custom patterns unchanged', () => {
  it('still parses vitest, jest, node TAP, pytest and spine outputs', () => {
    expect(parseExecutedTestCount('Tests  5 passed (5)')).toEqual({
      detected: true,
      count: 5,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount('Tests:       1 failed, 4 passed, 5 total')).toEqual({
      detected: true,
      count: 5,
      matchedPattern: 'jest-tests',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount('# pass 5\n# fail 2')).toEqual({
      detected: true,
      count: 7,
      matchedPattern: 'node-test',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount('=== 1 failed, 5 passed, 1 warning in 0.12s ===')).toEqual({
      detected: true,
      count: 6,
      matchedPattern: 'pytest',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount('12 of 14 files passed')).toEqual({
      detected: true,
      count: 12,
      matchedPattern: 'spine-files',
      evidence: 'file-count',
    });
  });

  it('lets custom patterns win over every new built-in parser', () => {
    const goJson = goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' });
    expect(parseExecutedTestCount(`${goJson}\n3 executed`, ['(\\d+) executed'])).toEqual({
      detected: true,
      count: 3,
      matchedPattern: '(\\d+) executed',
      evidence: 'test-count',
    });
    expect(parseExecutedTestCount('.....\n7 executed', ['(\\d+) executed'])).toMatchObject({
      count: 7,
      matchedPattern: '(\\d+) executed',
    });
    expect(parseExecutedTestCount(`ok pkg 0.2s\n0 executed`, ['(\\d+) executed'])).toMatchObject({
      count: 0,
      matchedPattern: '(\\d+) executed',
    });
  });
});

describe('package-count report wording', () => {
  function baseReport(overrides: Partial<IntegrationReport>): IntegrationReport {
    return {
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
      error: null,
      recoveryHint: null,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  it('labels package-count evidence like file-count evidence', () => {
    const summary = summarizeIntegrationReport(
      baseReport({
        tests: {
          detected: true,
          count: 2,
          matchedPattern: 'go-test-packages',
          evidence: 'package-count',
          command: 'go test ./...',
          exitCode: 0,
          minTestCount: 1,
        },
      }),
    );
    expect(summary).toContain('2 package(s) counted (package-count evidence)');
    expect(summary).toContain('evidence: package-count');
    expect(summary).toContain('go-test-packages');
  });
});
