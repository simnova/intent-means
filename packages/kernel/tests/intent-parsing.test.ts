import {
  DEFAULT_PROFILE,
  type DomainProfile,
  parseAdvisoryList,
  parseConstraints,
  parseOutcomes,
} from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

const profile: DomainProfile = {
  ...DEFAULT_PROFILE,
  surfaces: [{ id: 'admin', accepted_kinds: ['screenshot'], metrics_schema: [] }],
};
const outcome = { id: 'O-1', observable: 'works', proof: 'seen' };
const constraint = { id: 'C-1', invariant: 'holds', watch_paths: [], blocks_merge: false };

describe('requires_review_surface', () => {
  it.each([
    ['outcomes', parseOutcomes, outcome],
    ['constraints', parseConstraints, constraint],
  ] as const)('rejects automated review on %s', (field, parse, input) => {
    expect(() => parse([{ ...input, requires_review_surface: 'automated' }], profile)).toThrow(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: `${field}[0].requires_review_surface must be one of web_reviewed, headset_worn`,
      }),
    );
  });

  it.each([
    [
      'web_reviewed',
      '3547d489bf63570634234184b9e78413ea7eecd74b6b726f39b04b36c1f8074e',
      '54a5a78958022556ea62426ba8dc42d80e86a17fb7fa9ba98cd78033b42f0504',
    ],
    [
      'headset_worn',
      '0f995adc8bc6985f2eb36f05a0a453c32b3e44bac47dcab2fc6b9732d7acf53f',
      '79838bf9e2fc49e39ab16ff795c5f437a2861fc3d155cc1bfdcfa489b419841a',
    ],
    [
      null,
      '9c027b993d4de076b54f516d9cede5aadf8f4fe06d32e067709087dba4a839f5',
      'e6a697000bf72dfa65671dfb43770ca864dd8be320e3babdb8abd3b36f2826a9',
    ],
  ])('preserves definition hashes for %s', (surface, outcomeHash, constraintHash) => {
    const requirement = { requires_review_surface: surface };
    expect(parseOutcomes([{ ...outcome, ...requirement }], profile)[0]?.definition_sha256).toBe(
      outcomeHash,
    );
    expect(
      parseConstraints([{ ...constraint, ...requirement }], profile)[0]?.definition_sha256,
    ).toBe(constraintHash);
    if (surface === null) {
      expect(parseOutcomes([outcome], profile)[0]?.definition_sha256).toBe(outcomeHash);
      expect(parseConstraints([constraint], profile)[0]?.definition_sha256).toBe(constraintHash);
    }
  });
});

describe('parseOutcomes', () => {
  it('accepts null surface and rationale as not set and preserves valid ids verbatim', () => {
    const [parsed] = parseOutcomes(
      [{ ...outcome, id: ' O-1 ', surface: null, rationale: null }],
      profile,
    );
    expect(parsed?.id).toBe(' O-1 ');
    expect(parsed?.surface).toBeUndefined();
    expect(parsed?.rationale).toBeUndefined();
  });

  it('keeps every optional field and folds definition fields into the hash', () => {
    const full = {
      ...outcome,
      id: 'O-2',
      status: 'achieved',
      surface: 'admin',
      rationale: 'because',
      parent_outcome_id: 'O-1',
      domain: 'core',
      requires_review_surface: 'headset_worn',
      watch_paths: [{ github_repo_id: 1, prefix: 'apps/' }],
    };
    const [, parsed] = parseOutcomes([outcome, full], profile);
    expect(parsed).toMatchObject({
      status: 'achieved',
      surface: 'admin',
      rationale: 'because',
      parent_outcome_id: 'O-1',
      domain: 'core',
      requires_review_surface: 'headset_worn',
    });
    const hashOf = (patch: object) =>
      parseOutcomes([outcome, { ...full, ...patch }], profile)[1]?.definition_sha256;
    expect(hashOf({ rationale: 'reworded', status: 'active' })).toBe(parsed?.definition_sha256);
    for (const patch of [
      { surface: undefined },
      { domain: null },
      { parent_outcome_id: null },
      { requires_review_surface: null },
    ]) {
      expect(hashOf(patch)).not.toBe(parsed?.definition_sha256);
    }
  });

  it.each<[string, unknown, string]>([
    ['a non-array', {}, 'outcomes must be an array'],
    ['a non-object entry', [null], 'outcomes[0] must be an object'],
    ['a missing proof', [{ id: 'O-1', observable: 'x' }], 'requires id, observable, proof'],
    ['duplicate ids', [outcome, outcome], 'duplicate outcome id O-1'],
    ['an unknown status', [{ ...outcome, status: 'done' }], 'outcomes[0].status is invalid'],
    ['non-array paths', [{ ...outcome, watch_paths: 'a' }], 'watch_paths must be an array'],
    ['a non-object path', [{ ...outcome, watch_paths: ['a'] }], 'watch_paths[0] must be an object'],
    [
      'a path without a repo',
      [{ ...outcome, watch_paths: [{ prefix: 'a/' }] }],
      'watch_paths[0] requires github_repo_id and prefix',
    ],
    ['an unknown surface', [{ ...outcome, surface: 'cli' }], 'outcomes[0].surface is unknown'],
    ['an empty parent', [{ ...outcome, parent_outcome_id: '' }], 'parent_outcome_id must be'],
    ['an empty domain', [{ ...outcome, domain: '' }], 'domain must be a string'],
    [
      'an unknown review surface',
      [{ ...outcome, requires_review_surface: 'phone' }],
      'requires_review_surface must be one of',
    ],
    ['a self parent', [{ ...outcome, parent_outcome_id: 'O-1' }], 'cannot be its own parent'],
    [
      'an unknown parent',
      [{ ...outcome, parent_outcome_id: 'O-9' }],
      'references unknown parent_outcome_id O-9',
    ],
    [
      'a hierarchy cycle',
      [
        { ...outcome, parent_outcome_id: 'O-2' },
        { ...outcome, id: 'O-2', parent_outcome_id: 'O-1' },
      ],
      'contains a cycle',
    ],
    ['a numeric surface', [{ ...outcome, surface: 5 }], 'outcomes[0].surface must be a string'],
    ['an object surface', [{ ...outcome, surface: {} }], 'outcomes[0].surface must be a string'],
    [
      'a numeric rationale',
      [{ ...outcome, rationale: 5 }],
      'outcomes[0].rationale must be a string',
    ],
    [
      'an object rationale',
      [{ ...outcome, rationale: {} }],
      'outcomes[0].rationale must be a string',
    ],
    ['an empty id', [{ ...outcome, id: '' }], 'outcomes[0].id must not be empty'],
    ['a whitespace-only id', [{ ...outcome, id: '   ' }], 'outcomes[0].id must not be empty'],
    [
      'a tab-and-newline-only id',
      [{ ...outcome, id: '\t\n ' }],
      'outcomes[0].id must not be empty',
    ],
    [
      'a NaN github_repo_id',
      [{ ...outcome, watch_paths: [{ github_repo_id: Number.NaN, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'a zero github_repo_id',
      [{ ...outcome, watch_paths: [{ github_repo_id: 0, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'a negative github_repo_id',
      [{ ...outcome, watch_paths: [{ github_repo_id: -1, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'a fractional github_repo_id',
      [{ ...outcome, watch_paths: [{ github_repo_id: 1.5, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'an unsafe github_repo_id',
      [
        {
          ...outcome,
          watch_paths: [{ github_repo_id: Number.MAX_SAFE_INTEGER + 1, prefix: 'a/' }],
        },
      ],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'an infinite github_repo_id',
      [{ ...outcome, watch_paths: [{ github_repo_id: Number.POSITIVE_INFINITY, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
  ])('rejects %s', (_label, input, message) => {
    expect(() => parseOutcomes(input, profile)).toThrow(message);
  });
});

describe('parseConstraints', () => {
  it('accepts null surface and null rationale as not set', () => {
    const [parsed] = parseConstraints([{ ...constraint, surface: null, rationale: null }], profile);
    expect(parsed?.surface).toBeNull();
    expect(parsed?.rationale).toBeUndefined();
  });

  it('keeps optional fields and hashes the required review surface', () => {
    const [plain] = parseConstraints([constraint], profile);
    const [worn] = parseConstraints(
      [
        {
          ...constraint,
          status: 'retired',
          rationale: 'why',
          requires_review_surface: 'headset_worn',
        },
      ],
      profile,
    );
    expect(plain).toMatchObject({ status: 'active', surface: null });
    expect(worn).toMatchObject({
      status: 'retired',
      rationale: 'why',
      requires_review_surface: 'headset_worn',
    });
    expect(worn?.definition_sha256).not.toBe(plain?.definition_sha256);
  });

  it.each<[string, unknown, string]>([
    ['a non-array', null, 'constraints must be an array'],
    ['a non-object entry', ['x'], 'constraints[0] must be an object'],
    ['a missing invariant', [{ id: 'C-1' }], 'requires id and invariant'],
    ['duplicate ids', [constraint, constraint], 'duplicate constraint id C-1'],
    ['an unknown status', [{ ...constraint, status: 'achieved' }], 'status is invalid'],
    ['missing paths', [{ ...constraint, watch_paths: undefined }], 'watch_paths is required'],
    ['a numeric surface', [{ ...constraint, surface: 1 }], 'surface must be string or null'],
    ['an unknown surface', [{ ...constraint, surface: 'cli' }], 'surface is unknown'],
    ['a non-boolean gate', [{ ...constraint, blocks_merge: 1 }], 'blocks_merge must be boolean'],
    [
      'an unprovable pathless gate',
      [{ ...constraint, blocks_merge: true }],
      'requires surface != null',
    ],
    [
      'a numeric rationale',
      [{ ...constraint, rationale: 5 }],
      'constraints[0].rationale must be a string',
    ],
    [
      'an object rationale',
      [{ ...constraint, rationale: {} }],
      'constraints[0].rationale must be a string',
    ],
    ['an empty id', [{ ...constraint, id: '' }], 'constraints[0].id must not be empty'],
    ['a whitespace-only id', [{ ...constraint, id: '   ' }], 'constraints[0].id must not be empty'],
    [
      'a NaN github_repo_id',
      [{ ...constraint, watch_paths: [{ github_repo_id: Number.NaN, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'a zero github_repo_id',
      [{ ...constraint, watch_paths: [{ github_repo_id: 0, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'a negative github_repo_id',
      [{ ...constraint, watch_paths: [{ github_repo_id: -3, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'a fractional github_repo_id',
      [{ ...constraint, watch_paths: [{ github_repo_id: 2.5, prefix: 'a/' }] }],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
    [
      'an unsafe github_repo_id',
      [
        {
          ...constraint,
          watch_paths: [{ github_repo_id: Number.MAX_SAFE_INTEGER + 1, prefix: 'a/' }],
        },
      ],
      'watch_paths[0].github_repo_id must be a positive safe integer',
    ],
  ])('rejects %s', (_label, input, message) => {
    expect(() => parseConstraints(input, profile)).toThrow(message);
  });
});

describe('parseAdvisoryList', () => {
  it('accepts short string lists and rejects the rest', () => {
    expect(parseAdvisoryList(['a', 'b'], 'forbidden', 2)).toEqual(['a', 'b']);
    expect(() => parseAdvisoryList('a', 'forbidden', 2)).toThrow('must be a string array');
    expect(() => parseAdvisoryList([1], 'forbidden', 2)).toThrow('must be a string array');
    expect(() => parseAdvisoryList(['a', 'b'], 'forbidden', 1)).toThrow('exceeds max 1');
  });
});
