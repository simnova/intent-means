import { DEFAULT_PROFILE, validateProfile } from '@intentmeans/kernel';
import { describe, expect, it } from 'vitest';

type Json = Record<string, unknown>;

function validProfile(): Json {
  return {
    surfaces: [{ id: 'admin', accepted_kinds: ['screenshot'], metrics_schema: ['latency'] }],
    scope_gate: {
      path_groups: ['apps/*'],
      amber_max_files: 10,
      amber_max_path_groups: 2,
      red_max_files: 30,
      protected_deletions: ['docs/**'],
      max_exception_ttl_hours: 24,
      max_open_scopes_per_principal: 3,
    },
    provenance_policy: {
      allowlisted_bots: [{ github_user_id: 7, outcome_id: 'O-1', label: 'renovate' }],
    },
    attention_budget: { max_open_real_surface: 4, max_pending_prs_per_surface: 8 },
  };
}

function withSection(section: string, patch: Json): Json {
  const profile = validProfile();
  return { ...profile, [section]: { ...(profile[section] as Json), ...patch } };
}

describe('validateProfile', () => {
  it('returns a normalized copy of a complete profile', () => {
    const input = validProfile();
    expect(validateProfile(input)).toEqual(input);
    expect(validateProfile(DEFAULT_PROFILE)).toEqual(DEFAULT_PROFILE);
  });

  it('defaults optional lists, omits absent labels, and keeps only a string webhook', () => {
    const input = withSection('scope_gate', { protected_deletions: undefined });
    input.surfaces = [{ id: 'admin', accepted_kinds: [] }];
    input.provenance_policy = {
      allowlisted_bots: [{ github_user_id: 7, outcome_id: 'O-1', label: 42 }],
    };
    input.alert_webhook_url = 'https://hooks.example.test/a';
    const parsed = validateProfile(input);
    expect(parsed.surfaces[0]?.metrics_schema).toEqual([]);
    expect(parsed.scope_gate.protected_deletions).toEqual([]);
    expect(parsed.provenance_policy.allowlisted_bots).toEqual([
      { github_user_id: 7, outcome_id: 'O-1' },
    ]);
    expect(parsed.alert_webhook_url).toBe('https://hooks.example.test/a');
    expect(validateProfile({ ...input, alert_webhook_url: 5 })).not.toHaveProperty(
      'alert_webhook_url',
    );
  });

  it.each<[string, unknown, string]>([
    ['null input', null, 'profile must be an object'],
    ['a string input', 'profile', 'profile must be an object'],
    ['missing surfaces', { ...validProfile(), surfaces: undefined }, 'surfaces must be an array'],
    ['a non-object surface', { ...validProfile(), surfaces: [1] }, 'surfaces[0] must be an object'],
    ['an empty surface id', { ...validProfile(), surfaces: [{ id: '' }] }, 'surfaces[0].id'],
    [
      'non-string accepted kinds',
      { ...validProfile(), surfaces: [{ id: 'a', accepted_kinds: [1] }] },
      'surfaces[0].accepted_kinds must be a string array',
    ],
    [
      'duplicate surface ids',
      {
        ...validProfile(),
        surfaces: [
          { id: 'a', accepted_kinds: [] },
          { id: 'a', accepted_kinds: [] },
        ],
      },
      'surface ids must be unique',
    ],
    ['a missing scope gate', { ...validProfile(), scope_gate: null }, 'scope_gate is required'],
    ['a zero limit', withSection('scope_gate', { amber_max_files: 0 }), 'amber_max_files'],
    ['a fractional limit', withSection('scope_gate', { red_max_files: 1.5 }), 'red_max_files'],
    ['a string limit', withSection('scope_gate', { amber_max_path_groups: '2' }), 'positive'],
    [
      'amber at the red limit',
      withSection('scope_gate', { amber_max_files: 30 }),
      'amber_max_files must be < red_max_files',
    ],
    ['bad path groups', withSection('scope_gate', { path_groups: 'apps' }), 'path_groups'],
    [
      'a missing provenance policy',
      { ...validProfile(), provenance_policy: undefined },
      'provenance_policy is required',
    ],
    [
      'a non-array bot allowlist',
      withSection('provenance_policy', { allowlisted_bots: {} }),
      'allowlisted_bots must be an array',
    ],
    [
      'a non-object bot',
      withSection('provenance_policy', { allowlisted_bots: [null] }),
      'allowlisted_bots[0] must be an object',
    ],
    [
      'a bot without an outcome',
      withSection('provenance_policy', { allowlisted_bots: [{ github_user_id: 1 }] }),
      'allowlisted_bots[0] requires github_user_id and outcome_id',
    ],
    [
      'a missing attention budget',
      { ...validProfile(), attention_budget: 'none' },
      'attention_budget is required',
    ],
    [
      'a negative attention budget',
      withSection('attention_budget', { max_open_real_surface: -1 }),
      'max_open_real_surface must be a positive integer',
    ],
  ])('rejects %s', (_label, input, message) => {
    expect(() => validateProfile(input)).toThrow(message);
  });
});
