import { describe, expect, it } from 'vitest';
import {
  classicBlocksDirectPushes,
  evaluateDefaultBranchProtection,
  parseBranchRules,
  parseClassicBranchProtection,
  parseRepositoryRulesets,
  requiredCheckPinned,
  rulesBlockDirectPushes,
  rulesetTargetsDefaultBranch,
  rulesFromRulesets,
} from './protection';

describe('classic vs ruleset protection parsing', () => {
  it('treats classic required pull request reviews as blocking direct pushes', () => {
    const classic = parseClassicBranchProtection({
      required_pull_request_reviews: { required_approving_review_count: 1 },
      lock_branch: { enabled: false },
    });
    expect(classicBlocksDirectPushes(classic)).toBe(true);
    const result = evaluateDefaultBranchProtection({
      classic: { kind: 'ok', value: classic },
      rules: { kind: 'ok', value: [] },
      defaultBranch: 'main',
      checkedAt: '2026-12-21T00:00:00.000Z',
    });
    expect(result.status).toBe('protected');
    expect(result.sources).toEqual(['classic']);
  });

  it('treats classic protection without PR requirement as unprotected', () => {
    const classic = parseClassicBranchProtection({
      required_status_checks: { strict: true, checks: [] },
      required_pull_request_reviews: null,
      lock_branch: { enabled: false },
    });
    expect(classicBlocksDirectPushes(classic)).toBe(false);
    const result = evaluateDefaultBranchProtection({
      classic: { kind: 'ok', value: classic },
      rules: { kind: 'ok', value: [] },
      defaultBranch: 'main',
    });
    expect(result.status).toBe('unprotected');
  });

  it('parses repository rulesets and effective branch rules for pull_request', () => {
    const rulesets = parseRepositoryRulesets([
      {
        id: 9,
        name: 'default-branch',
        target: 'branch',
        enforcement: 'active',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 0 } }],
      },
      {
        id: 10,
        name: 'evaluate-only',
        target: 'branch',
        enforcement: 'evaluate',
        conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
        rules: [{ type: 'pull_request' }],
      },
    ]);
    expect(rulesetTargetsDefaultBranch(rulesets[0]!, 'main')).toBe(true);
    expect(rulesetTargetsDefaultBranch(rulesets[1]!, 'main')).toBe(false);
    const rules = [
      ...parseBranchRules([{ type: 'deletion' }, { type: 'pull_request', ruleset_id: 9 }]),
      ...rulesFromRulesets(rulesets, 'main'),
    ];
    expect(rulesBlockDirectPushes(rules)).toBe(true);
    const result = evaluateDefaultBranchProtection({
      classic: { kind: 'missing' },
      rules: { kind: 'ok', value: parseBranchRules([{ type: 'pull_request', ruleset_id: 9 }]) },
      rulesets: { kind: 'ok', value: rulesets },
      defaultBranch: 'main',
    });
    expect(result.status).toBe('protected');
    expect(result.sources).toEqual(['ruleset']);
  });

  it('fails closed to unknown when GitHub protection APIs are unavailable', () => {
    const result = evaluateDefaultBranchProtection({
      classic: { kind: 'unavailable', status: 503 },
      rules: { kind: 'unavailable', status: 503 },
      defaultBranch: 'main',
    });
    expect(result.status).toBe('unknown');
  });

  it('detects Scope Gate pin from classic checks or ruleset required_status_checks', () => {
    expect(
      requiredCheckPinned({
        classic: {
          required_status_checks: {
            checks: [{ context: 'IntentMeans / Scope Gate', app_id: 99 }],
          },
        },
        rules: [],
        checkName: 'IntentMeans / Scope Gate',
        appId: 99,
      }),
    ).toBe(true);
    expect(
      requiredCheckPinned({
        classic: null,
        rules: [
          {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [{ context: 'IntentMeans / Scope Gate', integration_id: 99 }],
            },
          },
        ],
        checkName: 'IntentMeans / Scope Gate',
        appId: 99,
      }),
    ).toBe(true);
  });
});
