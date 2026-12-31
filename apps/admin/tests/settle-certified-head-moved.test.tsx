import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CERTIFIED_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MOVED_SHA = 'deadbeefaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const PROFILE = {
  surfaces: [
    {
      id: 'quest3-webxr-runtime',
      accepted_kinds: ['screenshot', 'trace', 'benchmark', 'unit_test'],
      metrics_schema: [],
    },
  ],
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function contender(
  index: number,
  opts: {
    decisionId?: string;
    result?: string | null;
    currentHeadSha?: string | null;
  } = {},
) {
  const decisionId = opts.decisionId ?? 'D-1';
  const result = opts.result ?? null;
  return {
    id: `${decisionId}:opt-${index}`,
    label: `Build ${index}`,
    proof_attached: result === 'pass',
    automated_runs: [],
    current_head_sha: opts.currentHeadSha ?? null,
    human_verdict: result
      ? {
          result,
          head_sha: CERTIFIED_SHA,
          summary: `verdict ${index}`,
          review_surface: 'headset_worn',
        }
      : null,
  };
}

function stateWith(overrides: Record<string, unknown> = {}) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', constraints: [] },
    locked_constraints: [],
    profile: PROFILE,
    personas: [],
    pull_requests: [],
    decisions: [
      {
        id: 'D-1',
        version: 4,
        status: 'certified',
        surface: 'quest3-webxr-runtime',
        question: 'Which build for D-1?',
        constraint_ids: ['CON-CLIN-03'],
        current_head_sha: PR_SHA,
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: null,
        verified_head_sha: CERTIFIED_SHA,
        verdict: {
          winner_id: 'D-1:opt-2',
          result: 'pass',
          rationale: 'Sealed on a headset-worn verdict.',
          head_sha: CERTIFIED_SHA,
          review_surface: 'web_reviewed',
        },
        contenders: [
          contender(1, { result: 'fail', currentHeadSha: CERTIFIED_SHA }),
          contender(2, { result: 'pass', currentHeadSha: CERTIFIED_SHA }),
        ],
        ...overrides,
      },
    ],
    receipts: [],
  };
}

describe('Settle page certified winner head moved', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({ authenticated: false, dogfood: true, oauth_configured: false });
        }
        if (url.includes('/api/dev/bootstrap')) {
          return json({
            enabled: true,
            project_id: 'prj_openclinxr',
            personas: {
              engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
              closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
              owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
            },
          });
        }
        if (url.includes('/v1/get_console_state')) {
          return json((globalThis as { __settleState?: unknown }).__settleState);
        }
        return json({}, 404);
      }),
    );
  });

  it('drops the green seal when the certified winner head differs', async () => {
    (globalThis as { __settleState?: unknown }).__settleState = stateWith({
      contenders: [
        contender(1, { result: 'fail', currentHeadSha: CERTIFIED_SHA }),
        contender(2, { result: 'pass', currentHeadSha: MOVED_SHA }),
      ],
    });

    openAdmin('/owner/settle?decision=D-1');

    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Certified Means');
    expect(diff).not.toHaveTextContent('Human proof seal: Sealed');
    expect(diff).toHaveTextContent('certified SHA');
    expect(diff).toHaveTextContent('not the current head');

    const entry = screen.getByTestId('charter-entry');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(entry).toHaveTextContent('HUMAN VERDICT');
    expect(entry).toHaveTextContent('CERTIFIED WINNER');
    expect(entry).toHaveTextContent('CURRENT HEAD DIFFERS');
    expect(entry).toHaveTextContent('Sealed on a headset-worn verdict.');
    expect(entry).toHaveTextContent(CERTIFIED_SHA);
    expect(entry).toHaveTextContent(MOVED_SHA);
    expect(screen.getByTestId('review-surface-web-reviewed')).toHaveTextContent(
      'WEB-REVIEWED VERDICT · BROWSER ONLY — NOT HEADSET-WORN',
    );
  });

  it('keeps the green seal when the certified winner head is unchanged', async () => {
    (globalThis as { __settleState?: unknown }).__settleState = stateWith({
      contenders: [
        contender(1, { result: 'fail', currentHeadSha: CERTIFIED_SHA }),
        contender(2, { result: 'pass', currentHeadSha: CERTIFIED_SHA }),
      ],
    });

    openAdmin('/owner/settle?decision=D-1');

    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Human proof seal: Sealed');
    const stamp = await screen.findByTestId('struck-verdict-stamp');
    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)');
    expect(stamp).toHaveTextContent('Sealed on a headset-worn verdict.');
  });

  it('keeps the green seal when the certified winner current head is unknown', async () => {
    (globalThis as { __settleState?: unknown }).__settleState = stateWith({
      contenders: [
        contender(1, { result: 'fail', currentHeadSha: CERTIFIED_SHA }),
        contender(2, { result: 'pass', currentHeadSha: null }),
      ],
    });

    openAdmin('/owner/settle?decision=D-1');

    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Human proof seal: Sealed');
    const stamp = await screen.findByTestId('struck-verdict-stamp');
    expect(stamp).toBeTruthy();
  });

  it('keeps the green seal when only the loser head or decision.current_head_sha differs', async () => {
    // loser head differs, winner matches
    (globalThis as { __settleState?: unknown }).__settleState = stateWith({
      current_head_sha: MOVED_SHA, // must be ignored (describes first contender / not winner)
      contenders: [
        contender(1, { result: 'fail', currentHeadSha: MOVED_SHA }),
        contender(2, { result: 'pass', currentHeadSha: CERTIFIED_SHA }),
      ],
    });

    openAdmin('/owner/settle?decision=D-1');

    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Human proof seal: Sealed');
    const stamp = await screen.findByTestId('struck-verdict-stamp');
    expect(stamp).toBeTruthy();
    expect(screen.queryByText('CURRENT HEAD DIFFERS')).toBeNull();
  });
});
