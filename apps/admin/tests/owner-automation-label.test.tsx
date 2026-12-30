import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const consoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: { principal_id: 'own_patrick', role: 'owner' },
  intent: { purpose: 'Practice.', constraints: [] },
  locked_constraints: [],
  profile: { surfaces: [] },
  personas: [],
  pull_requests: [
    {
      pr_number: 13,
      head_sha: PR_SHA,
      head_sha_short: '2a5c992',
      head_branch: 'feat/one',
      github_repo_id: 1,
      amber: false,
      cleared: false,
      path_group_limit: 2,
      path_groups: [],
      triggered_constraints: [],
      changed_files: [],
    },
  ],
  decisions: [
    {
      id: 'D-1',
      version: 4,
      status: 'awaiting_real_surface',
      surface: 'quest3-webxr-runtime',
      question: 'Which build for D-1?',
      constraint_ids: ['CON-CLIN-03'],
      current_head_sha: PR_SHA,
      proof_attached: true,
      settle_unlocked: true,
      settleable_contender_id: 'D-1:opt-2',
      verified_head_sha: PROVEN_SHA,
      contenders: [
        {
          id: 'D-1:opt-1',
          label: 'Build 1',
          proof_attached: false,
          automated_runs: [
            {
              summary: 'smoke suite passed on the preview build',
              persona: { display_name: 'Org Engineer' },
            },
          ],
          human_verdict: null,
        },
        {
          id: 'D-1:opt-2',
          label: 'Build 2',
          proof_attached: true,
          automated_runs: [
            {
              summary: 'latency trace captured on the candidate',
              persona: { display_name: 'Maya' },
            },
            {
              summary: 'fallback run without a named persona',
              persona: null,
            },
          ],
          human_verdict: {
            result: 'pass',
            head_sha: PROVEN_SHA,
            summary: 'Headset motion stayed smooth.',
            review_surface: 'headset_worn',
          },
        },
      ],
    },
  ],
  receipts: [],
};

describe('Owner automation run labeling', () => {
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
          return json(consoleState);
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  it('labels every automation run as unsealed and keeps human stamps separate', async () => {
    openAdmin('/owner');

    // Both contenders render: one without human proof, one with attached human proof.
    expect(await screen.findByText('Build 1')).toBeInTheDocument();
    expect(screen.getByText('Build 2')).toBeInTheDocument();

    // Every actual automated run carries the AUTOMATED · UNSEALED label,
    // preserves persona/agent fallback and summary, and is never a stamp.
    const sockets = screen.getAllByTestId('unsealed-socket');
    const runSockets = sockets.filter(
      (el) =>
        el.textContent?.includes('· Org Engineer') ||
        el.textContent?.includes('· Maya') ||
        el.textContent?.includes('· agent'),
    );
    expect(runSockets).toHaveLength(3);

    expect(runSockets[0]).toHaveTextContent(
      'AUTOMATED · UNSEALED · Org Engineer · smoke suite passed on the preview build',
    );
    expect(runSockets[1]).toHaveTextContent(
      'AUTOMATED · UNSEALED · Maya · latency trace captured on the candidate',
    );
    // Agent fallback preserved when persona is missing.
    expect(runSockets[2]).toHaveTextContent(
      'AUTOMATED · UNSEALED · agent · fallback run without a named persona',
    );

    for (const run of runSockets) {
      expect(run).toHaveTextContent('AUTOMATED · UNSEALED');
      expect(run.closest('[data-testid="struck-verdict-stamp"]')).toBeNull();
      expect(run.querySelector('[data-testid="struck-verdict-stamp"]')).toBeNull();
    }

    // The human verdict stamp remains separate (only the proven contender).
    const stamps = screen.getAllByTestId('struck-verdict-stamp');
    expect(stamps).toHaveLength(1);
    expect(stamps[0]).toHaveTextContent('Headset motion stayed smooth.');
    expect(stamps[0]).not.toHaveTextContent('AUTOMATED · UNSEALED');
    // Stamp caption names the contender and the trimmed reviewed (verdict) SHA only.
    expect(stamps[0]).toHaveTextContent('D-1:opt-2');
    expect(stamps[0]).toHaveTextContent(`SHA ${PROVEN_SHA.slice(0, 7)}`);
    expect(stamps[0]).not.toHaveTextContent(PR_SHA.slice(0, 7));

    // The unproven contender still shows the placeholder socket, not a stamp.
    const placeholder = sockets.find((el) =>
      el.textContent?.includes('harness evidence cannot certify this Contender'),
    );
    expect(placeholder).toBeTruthy();
    expect(screen.queryByTestId('unproven-human-verdict')).toBeNull();
  });

  it('shows a neutral unavailable message without green card or stamp when verdict SHA is missing or blank', async () => {
    const missingPinState = {
      ...consoleState,
      decisions: [
        {
          ...consoleState.decisions[0],
          current_head_sha: PR_SHA,
          verified_head_sha: null,
          proof_attached: true,
          settle_unlocked: false,
          settleable_contender_id: null,
          contenders: [
            {
              id: 'D-1:opt-missing',
              label: 'Build Missing Pin',
              proof_attached: true,
              automated_runs: [
                {
                  summary: 'smoke suite passed on the preview build',
                  persona: { display_name: 'Org Engineer' },
                },
              ],
              human_verdict: {
                result: 'pass',
                head_sha: '   ',
                summary: 'Should not be sealed.',
                review_surface: 'headset_worn',
              },
            },
          ],
        },
      ],
    };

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
          return json(missingPinState);
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/owner');

    expect(await screen.findByText('Build Missing Pin')).toBeInTheDocument();

    expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);
    const card = screen.getByText('Build Missing Pin').closest('.card');
    expect(card).not.toBeNull();
    expect(card?.className).not.toContain('green');

    const unavailable = screen.getByTestId('verdict-sha-unavailable');
    expect(unavailable).toHaveTextContent('SHA UNAVAILABLE');
    expect(unavailable).toHaveTextContent('Reviewed SHA unavailable');

    const sockets = screen.getAllByTestId('unsealed-socket');
    expect(
      sockets.some((el) => el.textContent?.includes('AUTOMATED · UNSEALED · Org Engineer')),
    ).toBe(true);
  });
});
