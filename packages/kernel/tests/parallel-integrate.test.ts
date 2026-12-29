import {
  buildBatchCommitMessage,
  buildPerBranchCommitMessage,
  parseExecutedTestCount as parseExecutedTestCountActual,
  summarizeIntegrationReport,
  validateIntegrationConfig,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';
import { parseTrailersWithGit, trailersIn } from './helpers/parallel-integrate-fixture.js';

type IntegrationReport = Parameters<typeof summarizeIntegrationReport>[0];
type CustomPatternMatcher = NonNullable<Parameters<typeof parseExecutedTestCountActual>[2]>;

// Legacy expectations below assert every pre-`runners` field exactly; the
// polyglot suite asserts the additive `runners` breakdown.
function parseExecutedTestCount(
  output: string,
  customPatterns?: readonly (string | RegExp)[],
  matchCustomPattern?: CustomPatternMatcher,
) {
  const { runners: _runners, ...rest } = parseExecutedTestCountActual(
    output,
    customPatterns,
    matchCustomPattern,
  );
  return rest;
}

function expectConfigError(config: unknown, needle: string): void {
  const errors = validateIntegrationConfig(config);
  const found = errors.some((error) => error.includes(needle));
  if (!found) {
    throw new Error(`Expected config error containing "${needle}", got: ${errors.join('; ')}`);
  }
}

function expectValid(config: unknown): void {
  expect(validateIntegrationConfig(config)).toEqual([]);
}

const ESC = String.fromCharCode(27);

describe('validateIntegrationConfig', () => {
  it('accepts a minimal valid config', () => {
    expectValid({ refs: ['feat-a'], mode: 'batch' });
    expectValid({ refs: ['feat-a', 'feat/b'], mode: 'per-branch', order: 'ours-first' });
  });

  it('accepts a full valid config', () => {
    expectValid({
      refs: ['feat-a', 'feat-b'],
      mode: 'batch',
      order: 'auto',
      prepareCommands: ['node gen.mjs', 'head -n 5 src/registry.ts'],
      fullTestCommand: 'pytest -n 4',
      lockPath: 'locks/integrate.lock',
      lockTimeoutMs: 0,
      minTestCount: 1,
      commitMessagePrefix: 'chore(integrate):',
      reportPath: 'report.json',
      testCountPatterns: ['(\\d+) passed'],
    });
  });

  it('rejects non-plain-object configs', () => {
    for (const config of [null, undefined, [], 'x', 42, true]) {
      expectConfigError(config, 'plain object');
    }
  });

  it('rejects empty, missing, blank, duplicate, dash and whitespace refs', () => {
    expectConfigError({ mode: 'batch' }, 'refs is required');
    expectConfigError({ refs: [], mode: 'batch' }, 'non-empty');
    expectConfigError({ refs: 'feat-a', mode: 'batch' }, 'non-empty array');
    expectConfigError({ refs: ['  '], mode: 'batch' }, 'non-blank');
    expectConfigError({ refs: ['feat-a', ' feat-a '], mode: 'batch' }, 'duplicates');
    expectConfigError({ refs: ['-evil'], mode: 'batch' }, 'must not begin with "-"');
    expectConfigError({ refs: ['--upload-pack=x'], mode: 'batch' }, 'must not begin with "-"');
    expectConfigError({ refs: ['a b'], mode: 'batch' }, 'whitespace');
    expectConfigError({ refs: ['a\tb'], mode: 'batch' }, 'whitespace');
    expectConfigError({ refs: [`a${String.fromCharCode(1)}b`], mode: 'batch' }, 'whitespace');
    expectConfigError({ refs: [42], mode: 'batch' }, 'must be a string');
  });

  it('rejects bad mode and order', () => {
    expectConfigError({ refs: ['a'] }, 'mode is required');
    expectConfigError({ refs: ['a'], mode: 'squash' }, 'mode must be one of');
    expectConfigError({ refs: ['a'], mode: 'batch', order: 'sideways' }, 'order must be one of');
    expectConfigError({ refs: ['a'], mode: 3 }, 'mode must be one of');
  });

  it('rejects negative timeout and zero or fractional numeric limits', () => {
    expectConfigError(
      { refs: ['a'], mode: 'batch', lockTimeoutMs: -1 },
      'lockTimeoutMs must be an integer >= 0',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', lockTimeoutMs: 1.5 },
      'lockTimeoutMs must be an integer >= 0',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', minTestCount: 0 },
      'minTestCount must be an integer >= 1',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', minTestCount: -2 },
      'minTestCount must be an integer >= 1',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', minTestCount: 2.5 },
      'minTestCount must be an integer >= 1',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', lockTimeoutMs: '5' },
      'lockTimeoutMs must be an integer >= 0',
    );
  });

  it('rejects unknown keys including bypass-shaped ones', () => {
    expectConfigError(
      { refs: ['a'], mode: 'batch', commitArgs: ['-n'] },
      'unknown key "commitArgs"',
    );
    expectConfigError({ refs: ['a'], mode: 'batch', noVerify: true }, 'unknown key "noVerify"');
    expectConfigError({ refs: ['a'], mode: 'batch', extra: 1 }, 'unknown key "extra"');
  });

  it('rejects blank strings, newline prefixes and blank array entries', () => {
    expectConfigError(
      { refs: ['a'], mode: 'batch', fullTestCommand: '  ' },
      'fullTestCommand must be a non-blank string',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', lockPath: '' },
      'lockPath must be a non-blank string',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', commitMessagePrefix: 'one\ntwo' },
      'commitMessagePrefix must be a single line',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', prepareCommands: ['ok', ' '] },
      'prepareCommands[1] must be a non-blank string',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', prepareCommands: 'node gen.mjs' },
      'prepareCommands must be an array',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', testCountPatterns: [' '] },
      'testCountPatterns[0] must be a non-blank string',
    );
  });

  it('rejects every hook-bypass form in prepare and test commands', () => {
    const bypasses = [
      'git commit --no-verify -m x',
      'git commit --NO-VERIFY -m x',
      'HUSKY=0 git commit -m x',
      'husky=0 git commit -m x',
      'HUSKY_SKIP_HOOKS=1 git commit -m x',
      'husky_skip_hooks=true git commit -m x',
      'git -c core.hooksPath=/tmp/hooks commit -m x',
      'git -c CORE.HOOKSPATH=/tmp/hooks commit -m x',
      'git commit -n -m x',
      'git commit -nm x',
      'git commit -mn x',
      'echo hi; git commit -n -m x',
      'true && git -C repo commit -nm x',
      'git -C repo commit --no-verify -m x',
    ];
    for (const command of bypasses) {
      const prepareErrors = validateIntegrationConfig({
        refs: ['a'],
        mode: 'batch',
        prepareCommands: [command],
      });
      if (
        !prepareErrors.some((error) => error.includes('hook bypass') || error.includes('must not'))
      ) {
        throw new Error(`Expected hook-bypass rejection for prepare: ${command}`);
      }
      const testErrors = validateIntegrationConfig({
        refs: ['a'],
        mode: 'batch',
        fullTestCommand: command,
      });
      if (
        !testErrors.some((error) => error.includes('hook bypass') || error.includes('must not'))
      ) {
        throw new Error(`Expected hook-bypass rejection for fullTestCommand: ${command}`);
      }
    }
  });

  it('rejects hook bypasses in the prefix and in refs', () => {
    expectConfigError(
      { refs: ['a'], mode: 'batch', commitMessagePrefix: 'x --no-verify' },
      'hook bypass "--no-verify"',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', commitMessagePrefix: 'HUSKY=0' },
      'hook bypass "HUSKY=0"',
    );
    const refErrors = validateIntegrationConfig({ refs: ['core.hooksPath'], mode: 'batch' });
    expect(refErrors.some((error) => error.includes('core.hooksPath'))).toBe(true);
    const dashRefErrors = validateIntegrationConfig({ refs: ['--no-verify'], mode: 'batch' });
    expect(dashRefErrors.some((error) => error.includes('--no-verify'))).toBe(true);
  });

  it('accepts legitimate -n usages that are not git commit bypasses', () => {
    const accepted = [
      'head -n 5 x',
      'sed -n 1p x',
      'pytest -n 4',
      'git log -n 5 --oneline',
      'echo -n hi; head -n 2 x',
      'node script.mjs --tests 3',
    ];
    for (const command of accepted) {
      expectValid({ refs: ['a'], mode: 'batch', prepareCommands: [command] });
      expectValid({ refs: ['a'], mode: 'batch', fullTestCommand: command });
    }
  });

  it('accepts a boolean prepareParallel and rejects non-boolean values', () => {
    expectValid({ refs: ['a'], mode: 'batch', prepareParallel: true });
    expectValid({ refs: ['a'], mode: 'batch', prepareParallel: false });
    expectConfigError(
      { refs: ['a'], mode: 'batch', prepareParallel: 'yes' },
      'prepareParallel must be a boolean',
    );
  });

  it('rejects bad and captureless test count patterns but accepts named captures', () => {
    expectConfigError(
      { refs: ['a'], mode: 'batch', testCountPatterns: ['('] },
      'must be a valid regular expression',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', testCountPatterns: ['\\d+ passed'] },
      'must contain a capture group',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', testCountPatterns: ['(?:\\d+) passed'] },
      'must contain a capture group',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', testCountPatterns: ['(?<=x)\\d+ passed'] },
      'must contain a capture group',
    );
    expectConfigError(
      { refs: ['a'], mode: 'batch', testCountPatterns: ['[()] \\d+ passed'] },
      'must contain a capture group',
    );
    expectValid({
      refs: ['a'],
      mode: 'batch',
      testCountPatterns: ['(?<count>\\d+) passed', '(\\d+)\\s*(?:passed|failed)'],
    });
  });

  it('rejects backtracking-prone and over-long test count patterns', () => {
    for (const pattern of ['(a+)+end', '(\\d[\\d,]*)+ passed', '((\\d+) passed)+', '(a|aa)*end']) {
      expectConfigError(
        { refs: ['a'], mode: 'batch', testCountPatterns: [pattern] },
        'backtracking risk',
      );
    }
    expectConfigError(
      { refs: ['a'], mode: 'batch', testCountPatterns: [`(${'x'.repeat(250)}\\d+) passed`] },
      'at most 200 characters',
    );
    // Quantifiers inside character classes and lazy markers are not nested groups.
    expectValid({
      refs: ['a'],
      mode: 'batch',
      testCountPatterns: ['([\\d,+*]+) passed', '(\\d+?) passed'],
    });
  });

  it('collects every problem instead of stopping at the first', () => {
    const errors = validateIntegrationConfig({
      refs: ['-bad', '-bad'],
      mode: 'nope',
      lockTimeoutMs: -1,
      minTestCount: 0,
      bogus: true,
    });
    expect(errors.length).toBeGreaterThanOrEqual(5);
  });
});

describe('parseExecutedTestCount', () => {
  const cases: { name: string; output: string; count: number; label: string | null }[] = [
    {
      name: 'vitest failed and passed',
      output: 'Tests  1 failed | 5 passed (6)',
      count: 6,
      label: 'vitest-tests',
    },
    {
      name: 'vitest sums over many package lines',
      output: 'Tests  2 passed (2)\nTests  1 failed | 3 passed (4)\nTests  1 passed (1)',
      count: 7,
      label: 'vitest-tests',
    },
    { name: 'vitest no tests', output: 'Tests  no tests', count: 0, label: 'vitest-tests' },
    {
      name: 'vitest skipped only is detected zero',
      output: 'Tests  2 skipped (2)',
      count: 0,
      label: 'vitest-tests',
    },
    {
      name: 'vitest todo and skipped are not executed',
      output: 'Tests  1 todo | 2 skipped | 3 passed (6)',
      count: 3,
      label: 'vitest-tests',
    },
    {
      name: 'jest failed passed total',
      output: 'Tests:       1 failed, 4 passed, 5 total',
      count: 5,
      label: 'jest-tests',
    },
    { name: 'jest zero total', output: 'Tests: 0 total', count: 0, label: 'jest-tests' },
    {
      name: 'jest skipped only is detected zero',
      output: 'Tests:       3 skipped, 3 total',
      count: 0,
      label: 'jest-tests',
    },
    {
      name: 'jest sums over packages and keeps first label',
      output: 'Tests: 4 passed, 5 total\nTests  2 passed (2)',
      count: 6,
      label: 'jest-tests',
    },
    {
      name: 'node test runner hash lines',
      output: '# pass 5\n# fail 2',
      count: 7,
      label: 'node-test',
    },
    {
      name: 'node test runner info lines',
      output: 'ℹ pass 5\nℹ fail 0',
      count: 5,
      label: 'node-test',
    },
    {
      name: 'node test runner bare lines',
      output: 'pass 5\nfail 1',
      count: 6,
      label: 'node-test',
    },
    {
      name: 'node test runner zero',
      output: '# pass 0\n# fail 0',
      count: 0,
      label: 'node-test',
    },
    {
      name: 'pytest decorated summary',
      output: '=== 1 failed, 5 passed, 1 warning in 0.12s ===',
      count: 6,
      label: 'pytest',
    },
    {
      name: 'pytest undecorated summary with timing',
      output: '2 passed, 1 skipped in 0.03s',
      count: 2,
      label: 'pytest',
    },
    {
      name: 'pytest sums over packages',
      output: '=== 2 passed in 0.01s ===\n=== 1 failed, 2 passed in 0.02s ===',
      count: 5,
      label: 'pytest',
    },
    {
      name: 'vitest test files tier',
      output: 'Test Files  1 failed | 2 passed (3)',
      count: 3,
      label: 'vitest-files',
    },
    {
      name: 'test tier wins over file tier',
      output: 'Test Files  9 passed (9)\nTests  4 passed (4)',
      count: 4,
      label: 'vitest-tests',
    },
    { name: 'spine files', output: '12 of 14 files passed', count: 12, label: 'spine-files' },
    { name: 'no test files found', output: 'No test files found', count: 0, label: 'no-tests' },
    { name: 'no tests found', output: 'No tests found', count: 0, label: 'no-tests' },
    { name: 'no tests ran', output: 'no tests ran in 0.01s', count: 0, label: 'no-tests' },
    { name: 'generic passed', output: '5 passed', count: 5, label: 'generic-passed' },
    {
      name: 'generic passed sums all occurrences',
      output: '2 passed\n3 passed',
      count: 5,
      label: 'generic-passed',
    },
    { name: 'generic zero passed', output: '0 passed', count: 0, label: 'generic-passed' },
    {
      name: 'ansi codes are stripped',
      output: `${ESC}[32mTests  3 passed (3)${ESC}[39m`,
      count: 3,
      label: 'vitest-tests',
    },
    {
      name: 'turbo prefixed vitest lines sum',
      output: '@scope/pkg:test: Tests  2 passed (2)\n@scope/other:test: Tests  1 passed (1)',
      count: 3,
      label: 'vitest-tests',
    },
    {
      name: 'turbo prefixed jest line',
      output: '@scope/pkg:test: Tests: 4 passed, 5 total',
      count: 4,
      label: 'jest-tests',
    },
    {
      name: 'turbo prefixed file tier',
      output: '@scope/pkg:test: Test Files  2 passed (2)',
      count: 2,
      label: 'vitest-files',
    },
    {
      name: 'crlf line endings',
      output: 'Tests  2 passed (2)\r\nTests  1 passed (1)\r\n',
      count: 3,
      label: 'vitest-tests',
    },
    {
      name: 'comma counts',
      output: 'Tests  1,234 passed (1,234)',
      count: 1234,
      label: 'vitest-tests',
    },
  ];
  for (const testCase of cases) {
    it(`parses ${testCase.name}`, () => {
      const evidence =
        testCase.label === null
          ? 'none'
          : testCase.label === 'vitest-files' || testCase.label === 'spine-files'
            ? 'file-count'
            : 'test-count';
      expect(parseExecutedTestCount(testCase.output)).toEqual({
        detected: testCase.label !== null,
        count: testCase.count,
        matchedPattern: testCase.label,
        evidence,
      });
    });
  }

  it('returns undetected for empty and unrelated output', () => {
    expect(parseExecutedTestCount('')).toEqual({
      detected: false,
      count: 0,
      matchedPattern: null,
      evidence: 'none',
    });
    expect(parseExecutedTestCount('compiling...\n5 skipped\nall done')).toEqual({
      detected: false,
      count: 0,
      matchedPattern: null,
      evidence: 'none',
    });
  });

  it('keeps text between terminal hyperlinks and a later bell character', () => {
    const link = `${ESC}]8;;https://example.invalid${ESC}\\`;
    const output = `${link}report\n Tests  4 passed (4)\n${String.fromCharCode(7)}`;
    expect(parseExecutedTestCount(output).count).toBe(4);
  });

  it('custom patterns sum all matches and the first matching pattern wins', () => {
    const result = parseExecutedTestCount('3 executed\n4 executed\n10 passed', [
      '(\\d+) executed',
      '(\\d+) passed',
    ]);
    expect(result).toEqual({
      detected: true,
      count: 7,
      matchedPattern: '(\\d+) executed',
      evidence: 'test-count',
    });
  });

  it('custom zero wins even over a builtin positive count', () => {
    const result = parseExecutedTestCount('0 executed\nTests  5 passed (5)', ['(\\d+) executed']);
    expect(result).toEqual({
      detected: true,
      count: 0,
      matchedPattern: '(\\d+) executed',
      evidence: 'test-count',
    });
  });

  it('accepts RegExp custom patterns and reports their source', () => {
    const result = parseExecutedTestCount('2 checks\n3 checks', [/(\d+) checks/g]);
    expect(result).toEqual({
      detected: true,
      count: 5,
      matchedPattern: '(\\d+) checks',
      evidence: 'test-count',
    });
  });

  it('falls through to builtins when no custom pattern matches', () => {
    const result = parseExecutedTestCount('Tests  2 passed (2)', ['(\\d+) frobnicate']);
    expect(result).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
    });
  });

  it('handles comma counts in custom patterns', () => {
    const result = parseExecutedTestCount('1,234 things ran', ['([\\d,]+) things']);
    expect(result.count).toBe(1234);
  });

  // Verbatim shape of the real C1 `pnpm spine` log: the runner prints only
  // `<check> PASS <secs>` and discards child summaries, but its checks log
  // per-check test-file counters. 725 + 48 + 15 + 3 + 35 = 826 files.
  it('parses actual spine output as spine-files file-count evidence', () => {
    const output = [
      'build PASS 6.2s',
      'typecheck PASS 2.1s',
      'unit: mode=full includedFiles=725 selectedTestFiles=725',
      'unit PASS 254.0s',
      'admin-ui: @openclinxr/ui-route-admin files=48 ranTestFiles=48 exit=0',
      'admin-ui: @openclinxr/ui-admin files=15 ranTestFiles=15 exit=0',
      'admin-ui: @openclinxr/model-vetting-studio files=3 ranTestFiles=3 exit=0',
      'admin-ui PASS 122.1s',
      '  python: 35 files, 0 known red tests reported',
      'python PASS 115.4s',
      'exam-review PASS 9.0s',
      'actor PASS 28.7s',
      'replay PASS 5.4s  licences PASS 1.8s  factory-table PASS 1.1s  site PASS 0.0s',
      '  references: 0 known gaps, 0 new',
      'references PASS 1.1s',
      'assets PASS 0.0s',
      '$ tsx tools/spine/run.ts',
    ].join('\n');
    expect(parseExecutedTestCount(output)).toEqual({
      detected: true,
      count: 826,
      matchedPattern: 'spine-files',
      evidence: 'file-count',
    });
  });

  it('tolerates non-numeric spine counters without detecting them', () => {
    const output = 'unit: mode=affected selectedTestFiles=unknown\nunit PASS 1.0s';
    expect(parseExecutedTestCount(output)).toEqual({
      detected: false,
      count: 0,
      matchedPattern: null,
      evidence: 'none',
    });
  });

  it('rejects counts beyond 15 digits instead of overflowing', () => {
    const huge = '9'.repeat(25);
    expect(parseExecutedTestCount(`Tests  ${huge} passed (${huge})`)).toEqual({
      detected: true,
      count: 0,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
    });
  });

  it('parses long digit-comma chains quickly (bounded token regexes)', () => {
    const adversarial = `Tests  ${'1,'.repeat(50000)}xyz`;
    const started = performance.now();
    const result = parseExecutedTestCount(adversarial);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(result.detected).toBe(false);
    const genericStarted = performance.now();
    parseExecutedTestCount(`${'1,'.repeat(50000)} passed`);
    expect(performance.now() - genericStarted).toBeLessThan(1500);
  });

  it('uses a named count group and the first participating group', () => {
    expect(parseExecutedTestCount('7 passed', ['(?<count>\\d+) passed']).count).toBe(7);
    expect(parseExecutedTestCount('42 passed', ['(?:x (\\d+))|(\\d+) passed']).count).toBe(42);
  });

  it('never executes dangerous custom patterns passed directly to the parser', () => {
    const started = performance.now();
    const result = parseExecutedTestCount(`${'a'.repeat(30)}b`, ['(a+)+end']);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(result.detected).toBe(false);
  });

  it('falls through to the next custom pattern when a matcher times out', () => {
    const matcher: CustomPatternMatcher = (source) =>
      source === '(\\d+) slow' ? 'timeout' : ['4', '5'];
    expect(parseExecutedTestCount('irrelevant', ['(\\d+) slow', '(\\d+) done'], matcher)).toEqual({
      detected: true,
      count: 9,
      matchedPattern: '(\\d+) done',
      evidence: 'test-count',
      timedOutPatterns: ['(\\d+) slow'],
    });
  });

  it('falls through to builtins when a matcher times out', () => {
    const matcher: CustomPatternMatcher = () => 'timeout';
    expect(parseExecutedTestCount('Tests  2 passed (2)', ['(\\d+) slow'], matcher)).toEqual({
      detected: true,
      count: 2,
      matchedPattern: 'vitest-tests',
      evidence: 'test-count',
      timedOutPatterns: ['(\\d+) slow'],
    });
    expect(parseExecutedTestCount('nothing here', ['(\\d+) slow'], matcher)).toEqual({
      detected: false,
      count: 0,
      matchedPattern: null,
      evidence: 'none',
      timedOutPatterns: ['(\\d+) slow'],
    });
  });

  it('sums raw matcher tokens through parseCountToken', () => {
    const calls: { source: string; flags: string; text: string }[] = [];
    const matcher: CustomPatternMatcher = (source, flags, text) => {
      calls.push({ source, flags, text });
      return ['1,234', '2', 'not-a-count', ''];
    };
    const result = parseExecutedTestCount('some output', ['(\\d+) done'], matcher);
    expect(result.count).toBe(1236);
    expect(result.matchedPattern).toBe('(\\d+) done');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.source).toBe('(\\d+) done');
    expect(calls[0]?.flags).toContain('g');
    expect(calls[0]?.flags).toContain('m');
    expect(calls[0]?.text).toBe('some output');
  });

  it('never calls the matcher for dangerous or over-long patterns', () => {
    const calls: string[] = [];
    const matcher: CustomPatternMatcher = (source) => {
      calls.push(source);
      return ['1'];
    };
    const dangerous = '(a+)+end';
    const overLong = `(${'x'.repeat(250)}\\d+) passed`;
    const result = parseExecutedTestCount(
      '7 passed',
      [dangerous, overLong, '(\\d+) passed'],
      matcher,
    );
    expect(calls).toEqual(['(\\d+) passed']);
    expect(result).toEqual({
      detected: true,
      count: 1,
      matchedPattern: '(\\d+) passed',
      evidence: 'test-count',
    });
  });

  it('omits timedOutPatterns when no pattern times out', () => {
    expect(parseExecutedTestCount.length).toBe(3);
    const matcher: CustomPatternMatcher = () => ['3'];
    const viaMatcher = parseExecutedTestCount('3 done', ['(\\d+) done'], matcher);
    expect(viaMatcher).not.toHaveProperty('timedOutPatterns');
    expect(parseExecutedTestCount('Tests  2 passed (2)')).not.toHaveProperty('timedOutPatterns');
    expect(parseExecutedTestCount('nothing')).not.toHaveProperty('timedOutPatterns');
  });
});

describe('commit message builders', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const shaC = 'c'.repeat(40);

  it('builds a singular batch subject for one ref', () => {
    const message = buildBatchCommitMessage([{ ref: 'feat-a', sha: shaA }]);
    expect(message).toBe(
      `chore(integrate): combine 1 parallel branch\n\nIntegrated-Ref: feat-a ${shaA}`,
    );
  });

  it('builds a plural batch subject with one trailer per ref', () => {
    const message = buildBatchCommitMessage([
      { ref: 'feat-a', sha: shaA },
      { ref: 'feat-b', sha: shaB },
      { ref: 'feat-c', sha: shaC },
    ]);
    expect(message).toBe(
      [
        'chore(integrate): combine 3 parallel branches',
        '',
        `Integrated-Ref: feat-a ${shaA}`,
        `Integrated-Ref: feat-b ${shaB}`,
        `Integrated-Ref: feat-c ${shaC}`,
      ].join('\n'),
    );
    expect(message.split('\n\n')).toHaveLength(2);
  });

  it('honours a custom prefix for batch and per-branch messages', () => {
    expect(buildBatchCommitMessage([{ ref: 'x', sha: shaA }], 'feat:')).toContain(
      'feat: combine 1 parallel branch',
    );
    expect(buildPerBranchCommitMessage('feat-a', shaA)).toBe(
      `chore(integrate): merge feat-a\n\nIntegrated-Ref: feat-a ${shaA}`,
    );
    expect(buildPerBranchCommitMessage('feat-a', shaA, 'fix:')).toBe(
      `fix: merge feat-a\n\nIntegrated-Ref: feat-a ${shaA}`,
    );
  });

  it('throws for an empty batch refs array', () => {
    expect(() => buildBatchCommitMessage([])).toThrow(Error);
  });

  it('throws when a ref, sha or prefix could forge trailers', () => {
    expect(() =>
      buildBatchCommitMessage([{ ref: `feat-a\nIntegrated-Ref: evil ${shaA}`, sha: shaA }]),
    ).toThrow(Error);
    expect(() => buildPerBranchCommitMessage('feat-a', `${shaA} extra`)).toThrow(Error);
    expect(() => buildPerBranchCommitMessage('feat-a', shaA, 'fix:\nIntegrated-Ref: evil')).toThrow(
      Error,
    );
  });

  it('produces trailers that real git interpret-trailers parses back', () => {
    const batch = buildBatchCommitMessage([
      { ref: 'feat-a', sha: shaA },
      { ref: 'feat-b', sha: shaB },
    ]);
    expect(parseTrailersWithGit(batch)).toEqual([
      `Integrated-Ref: feat-a ${shaA}`,
      `Integrated-Ref: feat-b ${shaB}`,
    ]);
    const perBranch = buildPerBranchCommitMessage('feat-c', shaC);
    expect(parseTrailersWithGit(perBranch)).toEqual([`Integrated-Ref: feat-c ${shaC}`]);
    expect(trailersIn(batch)).toEqual(parseTrailersWithGit(batch));
  });
});

describe('summarizeIntegrationReport', () => {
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
        mergeMs: 12,
        combineMs: 0,
        prepareMs: 999,
        commitMs: 1500,
        lockWaitMs: 2000,
        fullTestMs: 250,
        totalMs: 4000,
      },
      tests: null,
      conflictedFiles: [],
      error: null,
      recoveryHint: null,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:04.000Z',
      ...overrides,
    };
  }

  it('summarizes a successful run with refs, durations and tests', () => {
    const summary = summarizeIntegrationReport(
      baseReport({
        refs: [
          { ref: 'feat-a', sha: 'sha-a', status: 'merged', commit: 'commit-a' },
          {
            ref: 'feat-b',
            sha: 'sha-b',
            status: 'combined',
            commit: 'commit-b',
            sectionsCombined: 2,
          },
          { ref: 'feat-c', sha: 'sha-c', status: 'already-merged' },
        ],
        tests: {
          detected: true,
          count: 3,
          matchedPattern: 'vitest-tests',
          command: 'npm test',
          exitCode: 0,
          minTestCount: 1,
        },
      }),
    );
    expect(summary).toContain('success');
    expect(summary).toContain('stage done');
    expect(summary).toContain('exit code 0');
    expect(summary).toContain('Mode: batch');
    expect(summary).toContain('base base-sha');
    expect(summary).toContain('head head-sha');
    expect(summary).toContain('- feat-a sha-a merged');
    expect(summary).toContain('commit=commit-a');
    expect(summary).toContain('- feat-b sha-b combined');
    expect(summary).toContain('sectionsCombined=2');
    expect(summary).toContain('- feat-c sha-c already-merged');
    expect(summary).toContain('12ms');
    expect(summary).toContain('999ms');
    expect(summary).toContain('1.5s');
    expect(summary).toContain('2s');
    expect(summary).toContain('Tests: 3 executed');
    expect(summary).toContain('npm test');
    expect(summary).toContain('vitest-tests');
  });

  it('summarizes a failed run with conflicted files, error and recovery hint', () => {
    const summary = summarizeIntegrationReport(
      baseReport({
        status: 'failed',
        exitCode: 3,
        stage: 'combine',
        mode: 'per-branch',
        refs: [{ ref: 'feat-a', sha: 'sha-a', status: 'failed' }],
        conflictedFiles: ['src/a.ts', 'src/b.ts'],
        error: 'Combine fallback could not resolve conflicts',
        recoveryHint: 'Resolve manually, git add, then commit',
      }),
    );
    expect(summary).toContain('failed');
    expect(summary).toContain('stage combine');
    expect(summary).toContain('exit code 3');
    expect(summary).toContain('Mode: per-branch');
    expect(summary).toContain('- feat-a sha-a failed');
    expect(summary).toContain('Conflicted files: src/a.ts, src/b.ts');
    expect(summary).toContain('Error: Combine fallback could not resolve conflicts');
    expect(summary).toContain('Recovery hint: Resolve manually, git add, then commit');
    expect(summary).toContain('Tests: not run');
  });

  it('labels spine file-count evidence explicitly in the summary', () => {
    const summary = summarizeIntegrationReport(
      baseReport({
        tests: {
          detected: true,
          count: 826,
          matchedPattern: 'spine-files',
          evidence: 'file-count',
          command: 'pnpm spine',
          exitCode: 0,
          minTestCount: 1,
        },
      }),
    );
    expect(summary).toContain('826 file(s) counted (file-count evidence)');
    expect(summary).toContain('evidence: file-count');
    expect(summary).toContain('spine-files');
  });

  it('warns when custom test count patterns timed out', () => {
    const summary = summarizeIntegrationReport(
      baseReport({
        tests: {
          detected: true,
          count: 3,
          matchedPattern: 'vitest-tests',
          command: 'npm test',
          exitCode: 0,
          minTestCount: 1,
          timedOutPatterns: ['(\\d+) slow', '(\\d+) other'],
        },
      }),
    );
    expect(summary).toContain(
      'Warning: custom test count pattern(s) timed out and were ignored: (\\d+) slow, (\\d+) other',
    );
  });

  it('summarizes a running snapshot with null exit code and finish time', () => {
    const summary = summarizeIntegrationReport(
      baseReport({ status: 'running', exitCode: null, stage: 'prepare', finishedAt: null }),
    );
    expect(summary).toContain('running');
    expect(summary).toContain('stage prepare');
    expect(summary).not.toContain('exit code null');
  });

  it('summarizes a run with no refs and undetected tests', () => {
    const summary = summarizeIntegrationReport(
      baseReport({
        refs: [],
        tests: {
          detected: false,
          count: 0,
          matchedPattern: null,
          command: 'make test',
          exitCode: 0,
          minTestCount: 2,
        },
      }),
    );
    expect(summary).toContain('Refs: none');
    expect(summary).toContain('not detected');
    expect(summary).toContain('minTestCount: 2');
  });
});
