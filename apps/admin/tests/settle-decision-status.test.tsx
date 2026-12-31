import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FAIL_RATIONALE = 'Both builds dropped frames below the bar at the verified head.';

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

function contender(index: number, result: string | null, proven = false, decisionId = 'D-1') {
  return {
    id: `${decisionId}:opt-${index}`,
    label: `Build ${index}`,
    proof_attached: proven,
    automated_runs: [],
    human_verdict: result
      ? {
          result,
          head_sha: PROVEN_SHA,
          summary: `verdict ${index}`,
          review_surface: 'headset_worn',
        }
      : null,
  };
}

function decisionWith(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    version: 4,
    status: 'open',
    surface: 'quest3-webxr-runtime',
    question: `Which build for ${id}?`,
    constraint_ids: ['CON-CLIN-03'],
    current_head_sha: PR_SHA,
    proof_attached: false,
    settle_unlocked: false,
    settleable_contender_id: null,
    verified_head_sha: null,
    verdict: null,
    contenders: [contender(1, null, false, id), contender(2, null, false, id)],
    ...overrides,
  };
}

function stateWith(decision: Record<string, unknown>) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', constraints: [] },
    locked_constraints: [],
    profile: PROFILE,
    personas: [],
    pull_requests: [],
    decisions: [decisionWith('D-1', decision)],
    receipts: [],
  };
}

describe('Settle page decision status', () => {
  let consoleState: unknown;
  const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    toolCalls.length = 0;
    sessionStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
          return json(consoleState);
        }
        if (url.includes('/v1/')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          toolCalls.push({ name: url.split('/v1/')[1] ?? '', body });
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  it('names an open Decision an Open Cage Match with no before → after preview', async () => {
    consoleState = stateWith({ status: 'open' });
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Open Cage Match');
    expect(diff).not.toHaveTextContent('→');
    expect(diff).not.toHaveTextContent('Active Cage Match');
    expect(diff).toHaveTextContent('Human proof seal: Pending SHA-pinned human verdict');
    expect(screen.getByTestId('unsealed-socket')).toHaveTextContent(
      'Charter entry stays unsealed until human proof is attached.',
    );
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
  });

  it('previews Open Cage Match → Certified Means only while settlement can be submitted', async () => {
    consoleState = stateWith({
      status: 'awaiting_real_surface',
      proof_attached: true,
      settle_unlocked: true,
      settleable_contender_id: 'D-1:opt-2',
      verified_head_sha: PROVEN_SHA,
      contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
    });
    const user = userEvent.setup();
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Open Cage Match → Certified Means');
    expect(diff).not.toHaveTextContent('Active Cage Match');
    expect(diff).toHaveTextContent('Human proof seal: Sealed');
    // The confirm button behaves as before: locked until a surface is chosen,
    // then it records the settleable contender.
    const confirm = screen.getByTestId('confirm-record-charter');
    expect(confirm).toBeDisabled();
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(toolCalls).toHaveLength(1));
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-1',
        expected_version: 4,
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        kind: 'trace',
        review_surface: 'headset_worn',
      },
    });
    expect(await screen.findByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
  });

  it('shows a locked awaiting Decision as an Open Cage Match without the preview', async () => {
    consoleState = stateWith({
      status: 'awaiting_real_surface',
      contenders: [contender(1, 'fail'), contender(2, null)],
    });
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Open Cage Match');
    expect(diff).not.toHaveTextContent('→');
    expect(diff).not.toHaveTextContent('Certified Means');
    expect(diff).not.toHaveTextContent('Active Cage Match');
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
  });

  it('names a certified Decision Certified Means, never an Active Cage Match', async () => {
    consoleState = stateWith({
      status: 'certified',
      verdict: {
        winner_id: 'D-1:opt-2',
        result: 'pass',
        rationale: 'Sealed on a headset-worn verdict.',
        head_sha: PROVEN_SHA,
      },
      contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
    });
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Certified Means');
    expect(diff).not.toHaveTextContent('→');
    expect(diff).not.toHaveTextContent('Active Cage Match');
    expect(diff).toHaveTextContent('Human proof seal: Sealed');
    const stamp = screen.getByTestId('struck-verdict-stamp');
    expect(stamp).toHaveTextContent('SEALED · HUMAN VERDICT');
    expect(stamp).toHaveTextContent('D-1:opt-2');
    expect(stamp).toHaveTextContent(`SHA ${PROVEN_SHA.slice(0, 7)}`);
    expect(screen.getByTestId('review-surface-unspecified')).toHaveTextContent(
      'HUMAN VERDICT · SURFACE UNSPECIFIED',
    );
    expect(screen.queryByTestId('unsealed-socket')).toBeNull();
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(await screen.findByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
  });

  it('shows a certified Decision without a verdict head_sha as unavailable, not sealed', async () => {
    consoleState = stateWith({
      status: 'certified',
      verdict: {
        winner_id: 'D-1:opt-2',
        result: 'pass',
        rationale: 'Sealed on a headset-worn verdict.',
      },
      contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
    });
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Certified Means');
    expect(diff).not.toHaveTextContent('Human proof seal: Sealed');
    expect(screen.getByTestId('verdict-sha-unavailable')).toHaveTextContent(
      'Reviewed SHA is unavailable.',
    );
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.queryByTestId('unsealed-socket')).toBeNull();
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(await screen.findByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
  });

  it('shows a web_reviewed certified verdict as not headset-worn with its SHA', async () => {
    consoleState = stateWith({
      status: 'certified',
      verdict: {
        winner_id: 'D-1:opt-2',
        result: 'pass',
        rationale: 'Reviewed in browser.',
        head_sha: PROVEN_SHA,
        review_surface: 'web_reviewed',
      },
      contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
    });
    openAdmin('/owner/settle');
    const stamp = await screen.findByTestId('struck-verdict-stamp');
    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)');
    expect(stamp).toHaveTextContent('D-1:opt-2');
    expect(stamp).toHaveTextContent(`SHA ${PROVEN_SHA.slice(0, 7)}`);
    expect(screen.getByTestId('review-surface-web-reviewed')).toHaveTextContent(
      'WEB-REVIEWED VERDICT · BROWSER ONLY — NOT HEADSET-WORN',
    );
  });

  it('shows the ready-to-settle target SHA and review surface on the stamp', async () => {
    consoleState = stateWith({
      status: 'awaiting_real_surface',
      proof_attached: true,
      settle_unlocked: true,
      settleable_contender_id: 'D-1:opt-2',
      verified_head_sha: PROVEN_SHA,
      contenders: [
        contender(1, 'fail'),
        {
          ...contender(2, 'pass', true),
          human_verdict: {
            result: 'pass',
            head_sha: PROVEN_SHA,
            summary: 'verdict 2',
            review_surface: 'web_reviewed',
          },
        },
      ],
    });
    openAdmin('/owner/settle');
    const stamp = await screen.findByTestId('struck-verdict-stamp');
    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)');
    expect(stamp).toHaveTextContent('D-1:opt-2');
    expect(stamp).toHaveTextContent(`SHA ${PROVEN_SHA.slice(0, 7)}`);
    expect(screen.getByTestId('review-surface-web-reviewed')).toHaveTextContent(
      'WEB-REVIEWED VERDICT · BROWSER ONLY — NOT HEADSET-WORN',
    );
    // Full reviewed SHA is selectable/wrapping and uses the proven target head SHA.
    const disclosure = screen.getByTestId('sealed-reviewed-sha-disclosure');
    expect(disclosure).toHaveTextContent('Full reviewed SHA');
    const fullSha = screen.getByTestId('sealed-reviewed-sha');
    expect(fullSha).toHaveTextContent(PROVEN_SHA);
    expect(fullSha).toHaveStyle({ overflowWrap: 'anywhere', userSelect: 'all' });
  });

  it('shows only the selected full reviewed SHA when switching certified decisions sharing a 7-char prefix', async () => {
    const SHA_A = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const SHA_B = '6ffe6eebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    expect(SHA_A.slice(0, 7)).toBe(SHA_B.slice(0, 7));

    consoleState = {
      project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
      viewer: { principal_id: 'own_patrick', role: 'owner' },
      intent: { purpose: 'Practice.', constraints: [] },
      locked_constraints: [],
      profile: PROFILE,
      personas: [],
      pull_requests: [],
      decisions: [
        decisionWith('D-1', {
          status: 'certified',
          verdict: {
            winner_id: 'D-1:opt-2',
            result: 'pass',
            rationale: 'Certified A.',
            head_sha: SHA_A,
            review_surface: 'web_reviewed',
          },
          contenders: [contender(1, 'fail', false, 'D-1'), contender(2, 'pass', true, 'D-1')],
        }),
        decisionWith('D-2', {
          status: 'certified',
          verdict: {
            winner_id: 'D-2:opt-2',
            result: 'pass',
            rationale: 'Certified B.',
            head_sha: SHA_B,
            review_surface: 'web_reviewed',
          },
          contenders: [contender(1, 'fail', false, 'D-2'), contender(2, 'pass', true, 'D-2')],
        }),
      ],
      receipts: [],
    };

    const user = userEvent.setup();
    openAdmin('/owner/settle');

    const stampA = await screen.findByTestId('struck-verdict-stamp');
    expect(stampA).toHaveTextContent(`SHA ${SHA_A.slice(0, 7)}`);
    const fullShaA = screen.getByTestId('sealed-reviewed-sha');
    expect(fullShaA).toHaveTextContent(SHA_A);
    expect(fullShaA).toHaveStyle({ overflowWrap: 'anywhere', userSelect: 'all' });

    await user.selectOptions(screen.getByTestId('settle-decision-picker'), 'D-2');

    const stampB = await screen.findByTestId('struck-verdict-stamp');
    expect(stampB).toHaveTextContent(`SHA ${SHA_B.slice(0, 7)}`);
    const fullShaB = screen.getByTestId('sealed-reviewed-sha');
    expect(fullShaB).toHaveTextContent(SHA_B);
    expect(fullShaB).not.toHaveTextContent(SHA_A);
    expect(screen.getAllByTestId('sealed-reviewed-sha')).toHaveLength(1);
    expect(screen.getAllByTestId('sealed-reviewed-sha-disclosure')).toHaveLength(1);
  });

  it('shows a retired Decision and its recorded fail verdict as plain text', async () => {
    consoleState = stateWith({
      status: 'retired',
      verdict: { winner_id: 'D-1:opt-2', result: 'fail', rationale: FAIL_RATIONALE },
      contenders: [contender(1, 'fail'), contender(2, 'fail')],
    });
    const user = userEvent.setup();
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Retired');
    expect(diff).not.toHaveTextContent('Active Cage Match');
    expect(diff).not.toHaveTextContent('Pending');
    expect(diff).not.toHaveTextContent('→');
    expect(diff).toHaveTextContent(`Human verdict: FAIL · ${FAIL_RATIONALE}`);
    // Plain text only: no struck stamp, no Signal Green, no pending-proof claim.
    expect(diff).not.toHaveTextContent('Human proof seal');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.queryByTestId('unsealed-socket')).toBeNull();
    const entry = screen.getByTestId('charter-entry');
    expect(entry).not.toHaveClass('green');
    expect(diff).not.toHaveClass('green');
    const retired = screen.getByTestId('retired-verdict');
    expect(retired).toHaveTextContent('HUMAN VERDICT · FAIL');
    expect(retired).toHaveTextContent(FAIL_RATIONALE);
    // Settlement cannot be submitted for a retired Decision.
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(toolCalls).toHaveLength(0);
  });

  it('says a Decision retired without a verdict was retired, claiming nothing is pending', async () => {
    consoleState = stateWith({ status: 'retired', verdict: null });
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Retired');
    expect(diff).not.toHaveTextContent('Active Cage Match');
    expect(diff).not.toHaveTextContent('Pending');
    expect(diff).not.toHaveTextContent('→');
    expect(diff).not.toHaveTextContent('Human proof seal');
    expect(screen.getByTestId('retired-entry')).toHaveTextContent('This Decision was retired.');
    expect(screen.queryByTestId('retired-verdict')).toBeNull();
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.queryByTestId('unsealed-socket')).toBeNull();
    expect(screen.getByTestId('charter-entry')).not.toHaveClass('green');
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
  });

  it('names a revisit-flagged Decision Flagged for revisit, not pending settlement', async () => {
    consoleState = stateWith({
      status: 'revisit_flagged',
      verdict: {
        winner_id: 'D-1:opt-2',
        result: 'pass',
        rationale: 'Certified earlier; flagged for a fresh look.',
      },
    });
    openAdmin('/owner/settle');
    const diff = await screen.findByTestId('settlement-diff');
    expect(diff).toHaveTextContent('Decision status: Flagged for revisit');
    expect(diff).not.toHaveTextContent('Active Cage Match');
    expect(diff).not.toHaveTextContent('Certified Means');
    expect(diff).not.toHaveTextContent('→');
    // Proof stays requestable before a reopen, so the entry stays unsealed.
    expect(screen.getByTestId('unsealed-socket')).toHaveTextContent(
      'Charter entry stays unsealed until human proof is attached.',
    );
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
  });
});
