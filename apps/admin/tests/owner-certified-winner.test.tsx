import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const CERTIFIED_SHA = 'abc1234def5678aaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_SHA = 'deadbeefaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeState(decisionOverrides: Record<string, unknown>, contenders: unknown[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', constraints: [] },
    locked_constraints: [],
    profile: { surfaces: [] },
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
        current_head_sha: CERTIFIED_SHA,
        proof_attached: true,
        settle_unlocked: false,
        settleable_contender_id: null,
        verified_head_sha: CERTIFIED_SHA,
        verdict: {
          winner_id: 'D-1:opt-2',
          rationale: 'Human certified the winner on the real headset.',
          head_sha: CERTIFIED_SHA,
          review_surface: 'web_reviewed',
          environment_tier: 'real_device',
        },
        contenders,
        ...decisionOverrides,
      },
    ],
    receipts: [],
  };
}

function mockFetch(state: unknown) {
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
        return json(state);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
}

describe('Owner certified winner verdict', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('shows the decision verdict and certified SHA on the winner only', async () => {
    mockFetch(
      makeState({}, [
        {
          id: 'D-1:opt-1',
          label: 'Build 1',
          proof_attached: false,
          current_head_sha: OTHER_SHA,
          automated_runs: [],
          human_verdict: null,
        },
        {
          id: 'D-1:opt-2',
          label: 'Build 2',
          proof_attached: false,
          current_head_sha: CERTIFIED_SHA,
          automated_runs: [],
          human_verdict: null,
        },
      ]),
    );

    openAdmin('/owner');

    expect(await screen.findByText('Build 2')).toBeInTheDocument();
    expect(screen.getByText('Build 1')).toBeInTheDocument();

    const stamps = screen.getAllByTestId('struck-verdict-stamp');
    expect(stamps).toHaveLength(1);
    const stamp = stamps[0];
    expect(stamp).toHaveTextContent('Human certified the winner on the real headset.');
    expect(stamp).toHaveTextContent(`SHA ${CERTIFIED_SHA.slice(0, 7)}`);
    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)');
    expect(stamp).not.toHaveTextContent(OTHER_SHA.slice(0, 7));

    const winnerCard = screen.getByText('Build 2').closest('.card');
    expect(winnerCard).not.toBeNull();
    expect(winnerCard?.className).toContain('green');
    expect(
      within(winnerCard as HTMLElement).getByTestId('review-surface-web-reviewed'),
    ).toBeInTheDocument();

    const loserCard = screen.getByText('Build 1').closest('.card');
    expect(loserCard).not.toBeNull();
    expect(loserCard?.className).not.toContain('green');
    expect(within(loserCard as HTMLElement).queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(
      within(loserCard as HTMLElement).getByText(
        'AUTOMATED · UNSEALED — harness evidence cannot certify this Contender',
      ),
    ).toBeInTheDocument();
  });

  it('shows no stamp or green when the certified verdict SHA is missing', async () => {
    mockFetch(
      makeState(
        {
          verdict: {
            winner_id: 'D-1:opt-2',
            rationale: 'Human certified the winner but SHA was not recorded.',
            head_sha: '   ',
            review_surface: 'web_reviewed',
            environment_tier: 'real_device',
          },
        },
        [
          {
            id: 'D-1:opt-1',
            label: 'Build 1',
            proof_attached: false,
            current_head_sha: OTHER_SHA,
            automated_runs: [],
            human_verdict: null,
          },
          {
            id: 'D-1:opt-2',
            label: 'Build 2',
            proof_attached: false,
            current_head_sha: CERTIFIED_SHA,
            automated_runs: [],
            human_verdict: null,
          },
        ],
      ),
    );

    openAdmin('/owner');

    expect(await screen.findByText('Build 2')).toBeInTheDocument();
    expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);

    const winnerCard = screen.getByText('Build 2').closest('.card');
    expect(winnerCard).not.toBeNull();
    expect(winnerCard?.className).not.toContain('green');
    const unavailable = within(winnerCard as HTMLElement).getByTestId(
      'certified-winner-sha-unavailable',
    );
    expect(unavailable).toHaveTextContent('SHA UNAVAILABLE');
    expect(unavailable).toHaveTextContent(
      'Reviewed SHA unavailable; verdict cannot be pinned to a head.',
    );
    expect(unavailable).toHaveTextContent('Human certified the winner but SHA was not recorded.');
  });

  it('shows no green when the current head differs from the certified SHA', async () => {
    mockFetch(
      makeState({}, [
        {
          id: 'D-1:opt-1',
          label: 'Build 1',
          proof_attached: false,
          current_head_sha: OTHER_SHA,
          automated_runs: [],
          human_verdict: null,
        },
        {
          id: 'D-1:opt-2',
          label: 'Build 2',
          proof_attached: false,
          current_head_sha: OTHER_SHA,
          automated_runs: [],
          human_verdict: null,
        },
      ]),
    );

    openAdmin('/owner');

    expect(await screen.findByText('Build 2')).toBeInTheDocument();
    expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);

    const winnerCard = screen.getByText('Build 2').closest('.card');
    expect(winnerCard).not.toBeNull();
    expect(winnerCard?.className).not.toContain('green');
    const mismatch = within(winnerCard as HTMLElement).getByTestId(
      'certified-winner-head-mismatch',
    );
    expect(mismatch).toHaveTextContent('CURRENT HEAD DIFFERS');
    expect(mismatch).toHaveTextContent('Human certified the winner on the real headset.');
    expect(mismatch).toHaveTextContent(CERTIFIED_SHA);
    expect(mismatch).toHaveTextContent(OTHER_SHA);
  });

  it('shows no seal for a revisit_flagged decision that still carries an old verdict', async () => {
    mockFetch(
      makeState({ status: 'revisit_flagged' }, [
        {
          id: 'D-1:opt-1',
          label: 'Build 1',
          proof_attached: false,
          current_head_sha: OTHER_SHA,
          automated_runs: [],
          human_verdict: null,
        },
        {
          id: 'D-1:opt-2',
          label: 'Build 2',
          proof_attached: false,
          current_head_sha: CERTIFIED_SHA,
          automated_runs: [],
          human_verdict: null,
        },
      ]),
    );

    openAdmin('/owner');

    expect(await screen.findByText('Build 2')).toBeInTheDocument();
    expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);

    const winnerCard = screen.getByText('Build 2').closest('.card');
    expect(winnerCard).not.toBeNull();
    expect(winnerCard?.className).not.toContain('green');
    expect(
      within(winnerCard as HTMLElement).queryByTestId('certified-winner-sha-unavailable'),
    ).toBeNull();
    expect(
      within(winnerCard as HTMLElement).queryByTestId('certified-winner-head-mismatch'),
    ).toBeNull();
    expect(
      within(winnerCard as HTMLElement).getByText(
        'AUTOMATED · UNSEALED — harness evidence cannot certify this Contender',
      ),
    ).toBeInTheDocument();
  });
});
