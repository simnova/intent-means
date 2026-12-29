import { parseExecutedTestCount, summarizeIntegrationReport } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertRun,
  cleanupTmpRoots,
  createFixture,
  createOneBranch,
  nodeCommand,
  parseReport,
  regenerateCommand,
  runIntegrate,
  writeNodeScript,
} from './helpers/parallel-integrate-fixture.js';

type IntegrationReport = Parameters<typeof summarizeIntegrationReport>[0];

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
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 3,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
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
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
  });

  it('is detected with count 0 when events exist but no test passes', () => {
    const output = [
      goEvent({ Action: 'output', Package: 'p', Output: 'Tests  5 passed\n' }),
      goEvent({ Action: 'skip', Package: 'p', Test: 'TestA' }),
      goEvent({ Action: 'fail', Package: 'p', Test: 'TestB' }),
      goEvent({ Action: 'pass', Package: 'p', Test: '' }),
      goEvent({ Action: 'pass', Package: 'p' }),
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 0,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
  });

  it('does not let the zero result mask other test-level evidence', () => {
    const output = `${goEvent({ Action: 'run', Package: 'p', Test: 'TestA' })}\nTests  2 passed (2)`;
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 2,
        matchedPattern: 'vitest-tests',
        evidence: 'test-count',
      }),
    );
  });

  it('parses turbo-prefixed events without corrupting the JSON Time field', () => {
    const output = `@scope/pkg:test: ${goEvent({ Time: '2026-01-01T01:02:03.456-05:00', Action: 'pass', Package: 'example.com/p', Test: 'TestA' })}`;
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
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
    const goFirstResult = parseExecutedTestCount(goFirst);
    expect(goFirstResult).toEqual(
      expect.objectContaining({
        detected: true,
        count: 5,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
    expect(goFirstResult.runners).toEqual([
      { matchedPattern: 'go-test-json', evidence: 'test-count', count: 2 },
      { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 3 },
    ]);
    const vitestFirst = `Tests  3 passed (3)\n${goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' })}`;
    const vitestFirstResult = parseExecutedTestCount(vitestFirst);
    expect(vitestFirstResult).toEqual(
      expect.objectContaining({
        detected: true,
        count: 4,
        matchedPattern: 'vitest-tests',
        evidence: 'test-count',
      }),
    );
    expect(vitestFirstResult.runners).toEqual([
      { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 3 },
      { matchedPattern: 'go-test-json', evidence: 'test-count', count: 1 },
    ]);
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
    expect(parseExecutedTestCount(`${zeroEvents}\n${realDots}`)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 236,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount(`${zeroEvents}\nTest Files  2 passed (2)`)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 2,
        matchedPattern: 'vitest-files',
        evidence: 'file-count',
      }),
    );
    expect(
      parseExecutedTestCount(
        `${zeroEvents}\nok  \tgithub.com/simnova/open-cloudxr/internal/transport\t2.180s`,
      ),
    ).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
    // With no lower-tier evidence at all, the zero still wins over the
    // zero marker and generic tiers.
    expect(parseExecutedTestCount(`${zeroEvents}\nNo tests found`)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 0,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
  });

  it('ignores source-location-prefixed Go JSON events', () => {
    const fake = `foo_test.go:10: ${goEvent({ Action: 'pass', Package: 'example.com/fake', Test: 'TestFake' })}`;
    expect(parseExecutedTestCount(fake)).toEqual(UNDETECTED);
    expect(parseExecutedTestCount(`pkg:test: ${fake}`)).toEqual(UNDETECTED);
    const real = goEvent({ Action: 'pass', Package: 'example.com/real', Test: 'TestReal' });
    expect(parseExecutedTestCount([fake, real].join('\n'))).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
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
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 3,
        matchedPattern: 'go-test-verbose',
        evidence: 'test-count',
      }),
    );
  });

  it('parses turbo-prefixed PASS lines', () => {
    expect(parseExecutedTestCount('@scope/pkg:test: --- PASS: TestA (0.00s)')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-verbose',
        evidence: 'test-count',
      }),
    );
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
    expect(parseExecutedTestCount(withLog)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 2,
        matchedPattern: 'go-test-verbose',
        evidence: 'test-count',
      }),
    );
  });

  it('ignores source-location lines at the file and package tiers too', () => {
    // Quoted `Test Files` text in a log line must not become file-count
    // evidence; the real zero-test marker wins instead.
    expect(parseExecutedTestCount('no tests found\nfoo_test.go:10: Test Files 99 passed')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 0,
        matchedPattern: 'no-tests',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount('foo_test.go:10: ok example.com/fake 0.2s')).toEqual(UNDETECTED);
    // Real evidence around a quoted line still counts, without the fake.
    expect(
      parseExecutedTestCount('Test Files  2 passed (2)\nfoo_test.go:10: Test Files 99 passed'),
    ).toEqual(expect.objectContaining({ detected: true, count: 2, evidence: 'file-count' }));
    expect(
      parseExecutedTestCount('ok example.com/real 0.2s\nfoo_test.go:10: ok example.com/fake 0.2s'),
    ).toEqual(expect.objectContaining({ detected: true, count: 1, evidence: 'package-count' }));
  });

  it('ignores turbo-prefixed source-location lines at every tier', () => {
    // A turbo prefix before the source location must not defeat the
    // filter at the file, package, or test tier.
    expect(parseExecutedTestCount('pkg:test: foo_test.go:10: Test Files 99 passed')).toEqual(
      UNDETECTED,
    );
    expect(parseExecutedTestCount('pkg:test: foo_test.go:10: ok example.com/fake 0.2s')).toEqual(
      UNDETECTED,
    );
    expect(parseExecutedTestCount('pkg:test: foo_test.go:10: Tests 99 passed')).toEqual(UNDETECTED);
    expect(
      parseExecutedTestCount('@scope/pkg:test: foo_test.go:10: --- PASS: fake (0.00s)'),
    ).toEqual(UNDETECTED);
    // Custom patterns see the same filtered text.
    expect(
      parseExecutedTestCount('pkg:test: foo_test.go:10: Tests 99 passed', ['Tests (\\d+) passed']),
    ).toEqual(UNDETECTED);
    // Real turbo-prefixed evidence around a quoted line still counts,
    // without the fake.
    const mixed = [
      '@scope/pkg:test: --- PASS: TestA (0.00s)',
      'pkg:test: foo_test.go:10: --- PASS: fake (0.00s)',
      'pkg:test: foo_test.go:10: Tests 99 passed',
    ].join('\n');
    expect(parseExecutedTestCount(mixed)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-verbose',
        evidence: 'test-count',
      }),
    );
  });

  it('wins over the ok package summary that follows it', () => {
    const output = '--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\nok pkg 0.1s';
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 2,
        matchedPattern: 'go-test-verbose',
        evidence: 'test-count',
      }),
    );
  });

  it('sums with node TAP lines in polyglot output', () => {
    const output = '--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\n# pass 3\n# fail 1';
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 6,
        matchedPattern: 'go-test-verbose',
        evidence: 'test-count',
      }),
    );
  });
});

describe('go test default summaries (go-test-packages)', () => {
  it('counts one package per ok line', () => {
    expect(parseExecutedTestCount('ok pkg 0.2s')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
    expect(
      parseExecutedTestCount('ok  \texample.com/a\t0.123s\nok  \texample.com/b\t1.234s'),
    ).toEqual(
      expect.objectContaining({
        detected: true,
        count: 2,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
  });

  it('counts the exact real OpenCloudXR tabbed summaries, timed and cached', () => {
    expect(
      parseExecutedTestCount('ok  \tgithub.com/simnova/open-cloudxr/internal/transport\t2.180s'),
    ).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
    expect(
      parseExecutedTestCount('ok  \tgithub.com/simnova/open-cloudxr/internal/transport\t(cached)'),
    ).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
  });

  it('counts cached and coverage summaries', () => {
    expect(parseExecutedTestCount('ok pkg (cached)')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
    expect(parseExecutedTestCount('ok pkg 0.2s coverage: 81.0% of statements')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
  });

  it('is detected with count 0 for a no-tests-to-run package', () => {
    expect(parseExecutedTestCount('ok pkg 0.2s [no tests to run]')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 0,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
    const mixed = 'ok pkg 0.2s [no tests to run]\nok other 0.3s';
    expect(parseExecutedTestCount(mixed)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
  });

  it('parses turbo-prefixed ok lines', () => {
    expect(parseExecutedTestCount('@scope/pkg:test: ok example.com/pkg 0.2s')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
  });

  it('ignores no-test-files, FAIL and prose lines', () => {
    expect(parseExecutedTestCount('?   pkg [no test files]')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('FAIL pkg 0.2s')).toEqual(UNDETECTED);
    expect(parseExecutedTestCount('looks ok pkg 5.0s')).toEqual(UNDETECTED);
  });

  it('runs before the zero marker check but after file-level evidence', () => {
    expect(parseExecutedTestCount('ok pkg 0.2s\nNo tests found')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
    // Packages alongside file-count evidence are reported in `runners`
    // but never summed into the file total (different units).
    expect(parseExecutedTestCount('Test Files  2 passed (2)\nok pkg 0.2s')).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'vitest-files',
      evidence: 'file-count',
      runners: [
        { matchedPattern: 'vitest-files', evidence: 'file-count', count: 2 },
        { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
      ],
    });
  });
});

describe('node --test dot reporter (node-test-dot)', () => {
  const dots = (n: number): string => '.'.repeat(n);

  it('counts wrapped runs of 25 and 45 like real reporter output', () => {
    expect(parseExecutedTestCount(`${dots(20)}\n${dots(5)}`)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 25,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount(`${dots(20)}\n${dots(20)}\n${dots(5)}`)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 45,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount(`${dots(20)}\n${dots(20)}`)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 40,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
  });

  it('counts the exact real 236-dot output followed by node --check and PASS lines', () => {
    const output = [
      ...Array.from({ length: 11 }, () => '.'.repeat(20)),
      '.'.repeat(16),
      'node --check internal/viewer/web/feedback.mjs',
      'PASS test-js',
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 236,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
  });

  it('counts a short single-line run of at least 4 characters', () => {
    expect(parseExecutedTestCount('....')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 4,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
  });

  it('counts dots but not X characters', () => {
    expect(parseExecutedTestCount('.....X')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 5,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount('XXX.')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
  });

  it('sums two runs separated by other output or ended by a short line', () => {
    const separated = `${dots(20)}\n${dots(5)}\ncompiling package b\n${dots(20)}\n${dots(5)}`;
    expect(parseExecutedTestCount(separated).count).toBe(50);
    const backToBack = `${dots(20)}\n${dots(5)}\n${dots(20)}\n${dots(5)}`;
    expect(parseExecutedTestCount(backToBack)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 50,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
  });

  it('starts a new run at a larger width', () => {
    const output = `${dots(20)}\n${dots(25)}\n${dots(5)}`;
    expect(parseExecutedTestCount(output).count).toBe(50);
  });

  it('parses turbo-prefixed wrapped lines', () => {
    const output = `@scope/pkg:test: ${dots(20)}\n@scope/pkg:test: ${dots(5)}`;
    expect(parseExecutedTestCount(output)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 25,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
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

  it('aggregates with test-level evidence and runs before the file-level tier', () => {
    // Dot lines are a non-overlapping test-count runner: they now sum
    // with test-level evidence, keeping the first label in output order.
    expect(parseExecutedTestCount(`${dots(5)}\nTests  2 passed (2)`)).toEqual({
      detected: true,
      count: 7,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 5 },
        { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 2 },
      ],
    });
    expect(parseExecutedTestCount(`${dots(5)}\nTest Files  2 passed (2)`)).toEqual(
      expect.objectContaining({
        detected: true,
        count: 5,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
  });
});

describe('polyglot aggregation (runners)', () => {
  const dots = (n: number): string => '.'.repeat(n);
  const wrappedDots = `${dots(20)}\n${dots(5)}`;

  it('aggregates go verbose with node dot, keeping the first label', () => {
    const verbose = [
      '--- PASS: TestA (0.00s)',
      '    --- PASS: TestA/sub_one (0.01s)',
      '--- PASS: TestB (0.00s)',
    ].join('\n');
    expect(parseExecutedTestCount(`${verbose}\n${wrappedDots}`)).toEqual({
      detected: true,
      count: 28,
      matchedPattern: 'go-test-verbose',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'go-test-verbose', evidence: 'test-count', count: 3 },
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
      ],
    });
    // Dot output first: the first label in output order still wins and
    // `runners` follows first appearance.
    expect(parseExecutedTestCount(`${wrappedDots}\n${verbose}`)).toEqual({
      detected: true,
      count: 28,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
        { matchedPattern: 'go-test-verbose', evidence: 'test-count', count: 3 },
      ],
    });
  });

  it('aggregates go json with node dot without counting event Output text', () => {
    const output = [
      goEvent({
        Action: 'output',
        Package: 'p',
        Output: `${dots(50)} Tests  99 passed --- PASS: fake (0.00s)\n`,
      }),
      goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' }),
      goEvent({ Action: 'pass', Package: 'p', Test: 'TestB' }),
      goEvent({ Action: 'pass', Package: 'p' }),
      wrappedDots,
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 27,
      matchedPattern: 'go-test-json',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'go-test-json', evidence: 'test-count', count: 2 },
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
      ],
    });
  });

  it('aggregates node dot alongside vitest, jest, pytest and node TAP runners', () => {
    const cases: {
      name: string;
      output: string;
      count: number;
      matchedPattern: string;
      runners: Array<{ matchedPattern: string; evidence: 'test-count'; count: number }>;
    }[] = [
      {
        name: 'vitest',
        output: `Tests  3 passed (3)\n${wrappedDots}`,
        count: 28,
        matchedPattern: 'vitest-tests',
        runners: [
          { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 3 },
          { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
        ],
      },
      {
        name: 'jest',
        output: `Tests:       1 failed, 4 passed, 5 total\n${dots(5)}`,
        count: 10,
        matchedPattern: 'jest-tests',
        runners: [
          { matchedPattern: 'jest-tests', evidence: 'test-count', count: 5 },
          { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 5 },
        ],
      },
      {
        name: 'pytest',
        output: `=== 2 passed, 1 skipped in 0.02s ===\n${dots(5)}`,
        count: 7,
        matchedPattern: 'pytest',
        runners: [
          { matchedPattern: 'pytest', evidence: 'test-count', count: 2 },
          { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 5 },
        ],
      },
      {
        name: 'node TAP',
        output: `# pass 2\n# fail 1\n${dots(5)}`,
        count: 8,
        matchedPattern: 'node-test',
        runners: [
          { matchedPattern: 'node-test', evidence: 'test-count', count: 3 },
          { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 5 },
        ],
      },
    ];
    for (const testCase of cases) {
      expect(parseExecutedTestCount(testCase.output), testCase.name).toEqual({
        detected: true,
        count: testCase.count,
        matchedPattern: testCase.matchedPattern,
        evidence: 'test-count',
        runners: testCase.runners,
      });
    }
  });

  it('reports go packages alongside node dot without mixing units', () => {
    // Packages first in the output: reported in `runners` (in output
    // order) but the counted total stays the dot test count alone.
    expect(parseExecutedTestCount(`ok pkg-a 0.1s\nok pkg-b 0.2s\n${wrappedDots}`)).toEqual({
      detected: true,
      count: 25,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 2 },
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
      ],
    });
    expect(parseExecutedTestCount(`${wrappedDots}\nok pkg-a 0.1s`)).toEqual({
      detected: true,
      count: 25,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
        { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
      ],
    });
  });

  it('reports go packages alongside other test runners without mixing units', () => {
    const cases: {
      name: string;
      output: string;
      count: number;
      matchedPattern: string;
      runners: Array<{
        matchedPattern: string;
        evidence: 'test-count' | 'package-count';
        count: number;
      }>;
    }[] = [
      {
        name: 'vitest',
        output: 'Tests  3 passed (3)\nok pkg 0.1s',
        count: 3,
        matchedPattern: 'vitest-tests',
        runners: [
          { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 3 },
          { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
        ],
      },
      {
        name: 'jest',
        output: 'Tests:       4 passed, 5 total\nok pkg 0.1s',
        count: 4,
        matchedPattern: 'jest-tests',
        runners: [
          { matchedPattern: 'jest-tests', evidence: 'test-count', count: 4 },
          { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
        ],
      },
      {
        name: 'pytest',
        output: '=== 2 passed in 0.02s ===\nok pkg 0.1s',
        count: 2,
        matchedPattern: 'pytest',
        runners: [
          { matchedPattern: 'pytest', evidence: 'test-count', count: 2 },
          { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
        ],
      },
      {
        name: 'node TAP',
        output: '# pass 2\n# fail 1\nok pkg 0.1s',
        count: 3,
        matchedPattern: 'node-test',
        runners: [
          { matchedPattern: 'node-test', evidence: 'test-count', count: 3 },
          { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
        ],
      },
    ];
    for (const testCase of cases) {
      expect(parseExecutedTestCount(testCase.output), testCase.name).toEqual({
        detected: true,
        count: testCase.count,
        matchedPattern: testCase.matchedPattern,
        evidence: 'test-count',
        runners: testCase.runners,
      });
    }
  });

  it('does not double-count go packages that summarise a verbose or json Go run', () => {
    const verbose = parseExecutedTestCount(
      '--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\nok pkg 0.1s',
    );
    expect(verbose).toEqual(
      expect.objectContaining({
        detected: true,
        count: 2,
        matchedPattern: 'go-test-verbose',
        evidence: 'test-count',
      }),
    );
    // The `ok` summary is the same Go run: not counted and not reported
    // as a separate runner.
    expect(verbose.runners).toEqual([
      { matchedPattern: 'go-test-verbose', evidence: 'test-count', count: 2 },
    ]);
    const json = parseExecutedTestCount(
      [
        goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' }),
        goEvent({ Action: 'pass', Package: 'p', Test: 'TestB' }),
        'ok pkg 0.1s',
      ].join('\n'),
    );
    expect(json).toEqual(
      expect.objectContaining({
        detected: true,
        count: 2,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
    expect(json.runners).toEqual([
      { matchedPattern: 'go-test-json', evidence: 'test-count', count: 2 },
    ]);
  });

  it('keeps single-runner legacy fields and reports accurate runners (incl. lower-tier standalone results)', () => {
    const cases: {
      name: string;
      output: string;
      expected: { detected: boolean; count: number; matchedPattern: string; evidence: string };
      runners: Array<{
        matchedPattern: string;
        evidence: 'test-count' | 'file-count' | 'package-count';
        count: number;
      }>;
    }[] = [
      {
        name: 'go json',
        output: [
          goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' }),
          goEvent({ Action: 'pass', Package: 'p', Test: 'TestB' }),
        ].join('\n'),
        expected: {
          detected: true,
          count: 2,
          matchedPattern: 'go-test-json',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'go-test-json', evidence: 'test-count', count: 2 }],
      },
      {
        name: 'go verbose',
        output: '--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)',
        expected: {
          detected: true,
          count: 2,
          matchedPattern: 'go-test-verbose',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'go-test-verbose', evidence: 'test-count', count: 2 }],
      },
      {
        name: 'vitest',
        output: 'Tests  3 passed (3)',
        expected: {
          detected: true,
          count: 3,
          matchedPattern: 'vitest-tests',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'vitest-tests', evidence: 'test-count', count: 3 }],
      },
      {
        name: 'jest',
        output: 'Tests:       1 failed, 4 passed, 5 total',
        expected: {
          detected: true,
          count: 5,
          matchedPattern: 'jest-tests',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'jest-tests', evidence: 'test-count', count: 5 }],
      },
      {
        name: 'pytest',
        output: '=== 1 failed, 5 passed, 1 warning in 0.12s ===',
        expected: { detected: true, count: 6, matchedPattern: 'pytest', evidence: 'test-count' },
        runners: [{ matchedPattern: 'pytest', evidence: 'test-count', count: 6 }],
      },
      {
        name: 'node TAP',
        output: '# pass 5\n# fail 2',
        expected: { detected: true, count: 7, matchedPattern: 'node-test', evidence: 'test-count' },
        runners: [{ matchedPattern: 'node-test', evidence: 'test-count', count: 7 }],
      },
      {
        name: 'node dot',
        output: wrappedDots,
        expected: {
          detected: true,
          count: 25,
          matchedPattern: 'node-test-dot',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 }],
      },
      {
        name: 'go packages',
        output: 'ok pkg-a 0.1s\nok pkg-b (cached)',
        expected: {
          detected: true,
          count: 2,
          matchedPattern: 'go-test-packages',
          evidence: 'package-count',
        },
        runners: [{ matchedPattern: 'go-test-packages', evidence: 'package-count', count: 2 }],
      },
      {
        name: 'vitest files',
        output: 'Test Files  2 passed (2)',
        expected: {
          detected: true,
          count: 2,
          matchedPattern: 'vitest-files',
          evidence: 'file-count',
        },
        runners: [{ matchedPattern: 'vitest-files', evidence: 'file-count', count: 2 }],
      },
      {
        name: 'spine files',
        output: '12 of 14 files passed',
        expected: {
          detected: true,
          count: 12,
          matchedPattern: 'spine-files',
          evidence: 'file-count',
        },
        runners: [{ matchedPattern: 'spine-files', evidence: 'file-count', count: 12 }],
      },
      {
        name: 'generic passed',
        output: '5 passed',
        expected: {
          detected: true,
          count: 5,
          matchedPattern: 'generic-passed',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'generic-passed', evidence: 'test-count', count: 5 }],
      },
      {
        name: 'no tests',
        output: 'No tests found',
        expected: {
          detected: true,
          count: 0,
          matchedPattern: 'no-tests',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'no-tests', evidence: 'test-count', count: 0 }],
      },
      {
        name: 'go json zero',
        output: goEvent({ Action: 'skip', Package: 'p', Test: 'TestA' }),
        expected: {
          detected: true,
          count: 0,
          matchedPattern: 'go-test-json',
          evidence: 'test-count',
        },
        runners: [{ matchedPattern: 'go-test-json', evidence: 'test-count', count: 0 }],
      },
    ];
    for (const testCase of cases) {
      const result = parseExecutedTestCount(testCase.output);
      expect(result, testCase.name).toEqual(expect.objectContaining(testCase.expected));
      expect(result.runners, testCase.name).toEqual(testCase.runners);
    }
  });

  it('preserves the zero guard: a zero Go result never masks other runners', () => {
    const zeroEvents = [
      goEvent({ Action: 'skip', Package: 'p', Test: 'TestSkipped' }),
      goEvent({ Action: 'pass', Package: 'p' }),
    ].join('\n');
    // Zero Go + dot: the dot count is the result.
    const withDot = parseExecutedTestCount(`${zeroEvents}\n${wrappedDots}`);
    expect(withDot).toEqual(
      expect.objectContaining({
        detected: true,
        count: 25,
        matchedPattern: 'node-test-dot',
        evidence: 'test-count',
      }),
    );
    expect(withDot.runners).toEqual([
      { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
    ]);
    // Zero Go + packages: packages remain the (only) counted evidence.
    const withPackages = parseExecutedTestCount(`${zeroEvents}\nok pkg 0.1s`);
    expect(withPackages).toEqual(
      expect.objectContaining({
        detected: true,
        count: 1,
        matchedPattern: 'go-test-packages',
        evidence: 'package-count',
      }),
    );
    expect(withPackages.runners).toEqual([
      { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
    ]);
    // Zero Go still wins over generic/no-test prose when nothing else ran.
    const zeroOnly = parseExecutedTestCount(`${zeroEvents}\nNo tests found`);
    expect(zeroOnly).toEqual(
      expect.objectContaining({
        detected: true,
        count: 0,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
    expect(zeroOnly.runners).toEqual([
      { matchedPattern: 'go-test-json', evidence: 'test-count', count: 0 },
    ]);
    // Zero Go + dot + packages: dot counts, packages are reported only.
    expect(parseExecutedTestCount(`${zeroEvents}\n${wrappedDots}\nok pkg 0.1s`)).toEqual({
      detected: true,
      count: 25,
      matchedPattern: 'node-test-dot',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
        { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 1 },
      ],
    });
  });

  it('a zero test-level runner is reported but does not mask dot counts', () => {
    expect(parseExecutedTestCount(`Tests  2 skipped (2)\n${dots(5)}`)).toEqual({
      detected: true,
      count: 5,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
      runners: [
        { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 0 },
        { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 5 },
      ],
    });
  });

  it('reports per-runner counts for every test-level runner firing (same-tier multirunner)', () => {
    const output = [
      'Tests  3 passed (3)',
      'Tests: 4 passed, 5 total',
      '# pass 2',
      '# fail 1',
      '--- PASS: TestA (0.00s)',
      goEvent({ Action: 'pass', Package: 'p', Test: 'TestB' }),
    ].join('\n');
    const result = parseExecutedTestCount(output);
    expect(result).toEqual(
      expect.objectContaining({
        detected: true,
        count: 12,
        matchedPattern: 'vitest-tests',
        evidence: 'test-count',
      }),
    );
    expect(result.runners).toEqual([
      { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 3 },
      { matchedPattern: 'jest-tests', evidence: 'test-count', count: 4 },
      { matchedPattern: 'node-test', evidence: 'test-count', count: 3 },
      { matchedPattern: 'go-test-verbose', evidence: 'test-count', count: 1 },
      { matchedPattern: 'go-test-json', evidence: 'test-count', count: 1 },
    ]);
  });

  it('reports vitest-files and spine-files as separate file runners', () => {
    const result = parseExecutedTestCount('Test Files  2 passed (2)\n12 of 14 files passed');
    expect(result).toEqual(
      expect.objectContaining({
        detected: true,
        count: 14,
        matchedPattern: 'spine-files',
        evidence: 'file-count',
      }),
    );
    expect(result.runners).toEqual([
      { matchedPattern: 'vitest-files', evidence: 'file-count', count: 2 },
      { matchedPattern: 'spine-files', evidence: 'file-count', count: 12 },
    ]);
    const reversed = parseExecutedTestCount('12 of 14 files passed\nTest Files  2 passed (2)');
    expect(reversed.runners).toEqual([
      { matchedPattern: 'spine-files', evidence: 'file-count', count: 12 },
      { matchedPattern: 'vitest-files', evidence: 'file-count', count: 2 },
    ]);
    expect(reversed).toEqual(
      expect.objectContaining({
        detected: true,
        count: 14,
        matchedPattern: 'spine-files',
        evidence: 'file-count',
      }),
    );
  });

  it('leaves custom patterns, undetected output and legacy sums unchanged', () => {
    // Custom patterns still win outright over every built-in aggregate.
    const custom = parseExecutedTestCount(`--- PASS: TestA (0.00s)\n${wrappedDots}\n9 executed`, [
      '(\\d+) executed',
    ]);
    expect(custom).toEqual(
      expect.objectContaining({
        detected: true,
        count: 9,
        matchedPattern: '(\\d+) executed',
        evidence: 'test-count',
      }),
    );
    expect(custom.runners).toEqual([
      { matchedPattern: '(\\d+) executed', evidence: 'test-count', count: 9 },
    ]);
    const undetected = parseExecutedTestCount('compiling...\nall done');
    expect(undetected).toEqual(UNDETECTED);
    expect(undetected.runners).toBeUndefined();
    // Legacy within-test-tier sums keep their legacy fields; the
    // same-tier runners are now reported per runner.
    const legacySum = parseExecutedTestCount(
      `${goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' })}\nTests  3 passed (3)`,
    );
    expect(legacySum).toEqual(
      expect.objectContaining({
        detected: true,
        count: 4,
        matchedPattern: 'go-test-json',
        evidence: 'test-count',
      }),
    );
    expect(legacySum.runners).toEqual([
      { matchedPattern: 'go-test-json', evidence: 'test-count', count: 1 },
      { matchedPattern: 'vitest-tests', evidence: 'test-count', count: 3 },
    ]);
  });
});

describe('integrate-parallel CLI polyglot report (tests.runners)', () => {
  afterEach(async () => {
    await cleanupTmpRoots();
  });

  it('reports tests.runners and counts verbose+dot toward the minimum', async () => {
    const fixture = await createFixture();
    const { names } = createOneBranch(fixture);
    const polyglotTest = writeNodeScript(
      fixture.outside,
      'test-polyglot.mjs',
      [
        "console.log('--- PASS: TestA (0.00s)');",
        "console.log('--- PASS: TestB (0.01s)');",
        "console.log('.'.repeat(20));",
        "console.log('.'.repeat(5));",
        // Same Go run summary: must not be counted or reported again.
        "console.log('ok pkg 0.1s');",
        '',
      ].join('\n'),
    );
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
      nodeCommand(polyglotTest),
      '--min-tests',
      '27',
      '--json',
    ]);
    assertRun(result, 0);
    const report = parseReport(result.stdout);
    expect(report.tests?.count).toBe(27);
    expect(report.tests?.matchedPattern).toBe('go-test-verbose');
    expect(report.tests?.evidence).toBe('test-count');
    expect(report.tests?.runners).toEqual([
      { matchedPattern: 'go-test-verbose', evidence: 'test-count', count: 2 },
      { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
    ]);
  }, 30000);
});

describe('existing parsers and custom patterns unchanged', () => {
  it('still parses vitest, jest, node TAP, pytest and spine outputs', () => {
    expect(parseExecutedTestCount('Tests  5 passed (5)')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 5,
        matchedPattern: 'vitest-tests',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount('Tests:       1 failed, 4 passed, 5 total')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 5,
        matchedPattern: 'jest-tests',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount('# pass 5\n# fail 2')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 7,
        matchedPattern: 'node-test',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount('=== 1 failed, 5 passed, 1 warning in 0.12s ===')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 6,
        matchedPattern: 'pytest',
        evidence: 'test-count',
      }),
    );
    expect(parseExecutedTestCount('12 of 14 files passed')).toEqual(
      expect.objectContaining({
        detected: true,
        count: 12,
        matchedPattern: 'spine-files',
        evidence: 'file-count',
      }),
    );
  });

  it('lets custom patterns win over every new built-in parser', () => {
    const goJson = goEvent({ Action: 'pass', Package: 'p', Test: 'TestA' });
    expect(parseExecutedTestCount(`${goJson}\n3 executed`, ['(\\d+) executed'])).toEqual(
      expect.objectContaining({
        detected: true,
        count: 3,
        matchedPattern: '(\\d+) executed',
        evidence: 'test-count',
      }),
    );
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

  it('reports the per-runner breakdown when runners are present', () => {
    const summary = summarizeIntegrationReport(
      baseReport({
        tests: {
          detected: true,
          count: 25,
          matchedPattern: 'node-test-dot',
          evidence: 'test-count',
          runners: [
            { matchedPattern: 'node-test-dot', evidence: 'test-count', count: 25 },
            { matchedPattern: 'go-test-packages', evidence: 'package-count', count: 2 },
          ],
          command: 'go test ./... && node --test --test-reporter=dot',
          exitCode: 0,
          minTestCount: 1,
        },
      }),
    );
    expect(summary).toContain('Tests: 25 executed (detected)');
    expect(summary).toContain(
      'Test runners: node-test-dot 25 (test-count), go-test-packages 2 (package-count)',
    );
  });
});
