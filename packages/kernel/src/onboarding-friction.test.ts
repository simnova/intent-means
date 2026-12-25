import { describe, expect, it } from 'vitest';
import { buildCapsule } from './capsule';
import { parseImCommand } from './im-commands';
import { parseOutcomes } from './intent';
import { DEFAULT_PROFILE, type DecisionRecord, type IntentSnapshot } from './types';

const profile = DEFAULT_PROFILE;

describe('parent_outcome hierarchy', () => {
  it('accepts a valid multi-level hierarchy and exposes parent/domain', () => {
    const outcomes = parseOutcomes(
      [
        { id: 'O-root', observable: 'root', proof: 'p', status: 'active' },
        {
          id: 'O-child',
          observable: 'child',
          proof: 'p',
          status: 'active',
          parent_outcome_id: 'O-root',
          domain: 'clinical',
        },
      ],
      profile,
    );
    expect(outcomes[1]?.parent_outcome_id).toBe('O-root');
    expect(outcomes[1]?.domain).toBe('clinical');
  });

  it('rejects self-parent', () => {
    expect(() =>
      parseOutcomes(
        [{ id: 'O-1', observable: 'x', proof: 'p', status: 'active', parent_outcome_id: 'O-1' }],
        profile,
      ),
    ).toThrow(/cannot be its own parent/i);
  });

  it('rejects unknown parent', () => {
    expect(() =>
      parseOutcomes(
        [
          {
            id: 'O-1',
            observable: 'x',
            proof: 'p',
            status: 'active',
            parent_outcome_id: 'O-missing',
          },
        ],
        profile,
      ),
    ).toThrow(/unknown parent_outcome_id/i);
  });

  it('rejects cycles', () => {
    expect(() =>
      parseOutcomes(
        [
          { id: 'O-a', observable: 'a', proof: 'p', status: 'active', parent_outcome_id: 'O-b' },
          { id: 'O-b', observable: 'b', proof: 'p', status: 'active', parent_outcome_id: 'O-a' },
        ],
        profile,
      ),
    ).toThrow(/cycle/i);
  });
});

describe('SHA token parsing', () => {
  it('accepts 64-hex SHA tokens', () => {
    const cmd = parseImCommand(
      "/im verdict D-1 pass sha:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 'note'",
    );
    expect((cmd as { sha?: string }).sha).toBe('a'.repeat(64));
  });
});

describe('capsule decision filtering', () => {
  const intent: IntentSnapshot = {
    version: 1,
    purpose: 'p',
    end_state: 'e',
    outcomes: [
      {
        id: 'O-proj',
        definition_sha256: 'x',
        observable: 'o',
        proof: 'p',
        status: 'active',
        watch_paths: [],
      },
      {
        id: 'O-a',
        definition_sha256: 'x',
        observable: 'o',
        proof: 'p',
        status: 'active',
        watch_paths: [{ github_repo_id: 11, prefix: 'src/' }],
      },
      {
        id: 'O-b',
        definition_sha256: 'x',
        observable: 'o',
        proof: 'p',
        status: 'active',
        watch_paths: [{ github_repo_id: 22, prefix: 'src/' }],
      },
    ],
    constraints: [
      {
        id: 'C-b',
        definition_sha256: 'x',
        invariant: 'i',
        watch_paths: [{ github_repo_id: 22, prefix: 'src/' }],
        surface: 'owner_review',
        blocks_merge: true,
        status: 'active',
      },
    ],
    forbidden: [],
    unlocked: [],
  };

  const decisions: DecisionRecord[] = [
    {
      id: 'D-proj',
      outcome_id: 'O-proj',
      surface: 'owner_review',
      constraint_ids: [],
      status: 'open',
      question: 'q',
      budget: null,
      contenders: [],
      provisional_contender_id: null,
      verdict: null,
      triggers: [],
      supersedes_id: null,
      external_ref: null,
      version: 1,
    },
    {
      id: 'D-a',
      outcome_id: 'O-a',
      surface: 'owner_review',
      constraint_ids: [],
      status: 'open',
      question: 'q',
      budget: null,
      contenders: [],
      provisional_contender_id: null,
      verdict: null,
      triggers: [],
      supersedes_id: null,
      external_ref: null,
      version: 1,
    },
    {
      id: 'D-b',
      outcome_id: 'O-b',
      surface: 'owner_review',
      constraint_ids: [],
      status: 'open',
      question: 'q',
      budget: null,
      contenders: [],
      provisional_contender_id: null,
      verdict: null,
      triggers: [],
      supersedes_id: null,
      external_ref: null,
      version: 1,
    },
    {
      id: 'D-contender',
      outcome_id: 'O-proj',
      surface: 'owner_review',
      constraint_ids: [],
      status: 'open',
      question: 'q',
      budget: null,
      contenders: [
        {
          id: 'D-contender:opt-1',
          label: 'x',
          github_repo_id: 11,
          ref: 'a'.repeat(40),
          ref_verified: false,
        },
      ],
      provisional_contender_id: null,
      verdict: null,
      triggers: [],
      supersedes_id: null,
      external_ref: null,
      version: 1,
    },
    {
      id: 'D-constraint',
      outcome_id: 'O-proj',
      surface: 'owner_review',
      constraint_ids: ['C-b'],
      status: 'open',
      question: 'q',
      budget: null,
      contenders: [],
      provisional_contender_id: null,
      verdict: null,
      triggers: [],
      supersedes_id: null,
      external_ref: null,
      version: 1,
    },
  ];

  it('keeps relevant, drops irrelevant, always keeps project-wide', () => {
    const capsule = buildCapsule({
      request: { github_repo_id: 11 },
      intent,
      exceptions: [],
      branchScopes: [],
      decisions,
    });
    const ids = capsule.decisions.map((d) => d.id);
    expect(ids).toContain('D-proj');
    expect(ids).toContain('D-a');
    expect(ids).toContain('D-contender');
    expect(ids).not.toContain('D-b');
    expect(ids).not.toContain('D-constraint');
  });

  it('include_all_decisions returns all', () => {
    const capsule = buildCapsule({
      request: { github_repo_id: 11, include_all_decisions: true },
      intent,
      exceptions: [],
      branchScopes: [],
      decisions,
    });
    expect(capsule.decisions).toHaveLength(5);
  });
});
