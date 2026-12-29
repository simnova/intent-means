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

describe('parseOutcomes', () => {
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
  ])('rejects %s', (_label, input, message) => {
    expect(() => parseOutcomes(input, profile)).toThrow(message);
  });
});

describe('parseConstraints', () => {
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
