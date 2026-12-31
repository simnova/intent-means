import { IntentMeansError, parseImCommand } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

function captureError(input: string): IntentMeansError {
  try {
    parseImCommand(input);
  } catch (error) {
    if (error instanceof IntentMeansError) {
      return error;
    }
    throw error;
  }
  throw new Error(`expected parseImCommand to reject: ${input}`);
}

function expectValidationError(input: string, messagePattern?: RegExp): void {
  const error = captureError(input);
  expect(error.code).toBe('VALIDATION_ERROR');
  if (messagePattern) {
    expect(error.message).toMatch(messagePattern);
  }
}

describe('/im except scope safety', () => {
  it("yields [''] only for the documented paths:'' repo-wide form", () => {
    expect(parseImCommand("/im except 4h paths:'' 'x'")).toMatchObject({
      type: 'except',
      ttlHours: 4,
      paths: [''],
      reason: 'x',
    });
  });

  it('rejects bare paths: instead of granting repo-wide', () => {
    expectValidationError("/im except 4h paths: 'x'");
  });

  it('rejects any empty entry in the comma list', () => {
    expectValidationError("/im except 4h paths:,docs/ 'x'");
    expectValidationError("/im except 4h paths:docs/, 'x'");
    expectValidationError("/im except 4h paths:docs/,,packages/auth/ 'x'");
    expectValidationError("/im except 4h paths:, 'x'");
  });

  it('rejects the stray-space example instead of returning an empty prefix', () => {
    expectValidationError("/im except 4h paths:docs/, packages/auth/ 'x'", /packages\/auth\//);
  });

  it('rejects extra tokens after the except scope, naming the token', () => {
    expectValidationError("/im except 4h paths:docs/ outcome:O-1 'x'", /outcome:O-1/);
    expectValidationError("/im except 4h outcome:O-1 paths:docs/ 'x'", /paths:docs\//);
  });

  it('rejects a reason truncated by an apostrophe, naming the extra token', () => {
    expectValidationError("/im except 4h outcome:O-1 'it's fine'");
  });

  it('still returns both prefixes for a well-formed comma list', () => {
    expect(parseImCommand("/im except 4h paths:docs/,packages/auth/ 'x'")).toMatchObject({
      type: 'except',
      ttlHours: 4,
      paths: ['docs/', 'packages/auth/'],
      reason: 'x',
    });
    expect(parseImCommand("/im except 4h paths:docs/ 'x'")).toMatchObject({
      type: 'except',
      paths: ['docs/'],
    });
    expect(parseImCommand("/im except 4h outcome:O-1 'x'")).toMatchObject({
      type: 'except',
      outcomeId: 'O-1',
      reason: 'x',
    });
  });
});

describe('/im unfreeze scope safety', () => {
  it('rejects extra tokens after the principal, naming the token', () => {
    expectValidationError("/im unfreeze principal:a principal:b 'x'", /principal:b/);
  });

  it('still parses a single principal', () => {
    expect(parseImCommand("/im unfreeze principal:a 'x'")).toMatchObject({
      type: 'unfreeze',
      principalId: 'a',
      reason: 'x',
    });
  });
});

describe('unchanged verdict and promote parsing', () => {
  it('parses verdict as before', () => {
    expect(parseImCommand("/im verdict C-1 pass sha:abcdef1 'looks good'")).toMatchObject({
      type: 'verdict',
      targetId: 'C-1',
      result: 'pass',
      sha: 'abcdef1',
      note: 'looks good',
    });
  });

  it('parses promote as before and still rejects unknown promote tokens', () => {
    expect(
      parseImCommand("/im promote sha:abcdef1 allow_protected_deletions waive_proof 'ship it'"),
    ).toMatchObject({
      type: 'promote',
      sha: 'abcdef1',
      allowProtectedDeletions: true,
      waiveProof: true,
      reason: 'ship it',
    });
    expectValidationError("/im promote sha:abcdef1 bogus 'ship it'", /bogus/);
  });
});

describe('/im apostrophe in note or reason', () => {
  it('rejects verdict note containing an apostrophe with a clear message', () => {
    expectValidationError(
      "/im verdict C-1 fail sha:abcdef1 'button doesn't render'",
      /single quote\/apostrophe/,
    );
  });

  it('rejects except reason containing an apostrophe with a clear message', () => {
    expectValidationError("/im except 4h outcome:O-1 'it's fine'", /single quote\/apostrophe/);
  });

  it('rejects promote reason containing an apostrophe with a clear message', () => {
    expectValidationError("/im promote sha:abcdef1 'ship it's now'", /single quote\/apostrophe/);
  });

  it('rejects unfreeze reason containing an apostrophe with a clear message', () => {
    expectValidationError("/im unfreeze principal:a 'can't do it'", /single quote\/apostrophe/);
  });
});
