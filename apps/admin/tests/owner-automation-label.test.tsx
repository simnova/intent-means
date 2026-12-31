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
              id: 'run-opt1-smoke',
              result: 'pass',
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
              id: 'run-opt2-latency',
              result: 'pass',
              summary: 'latency trace captured on the candidate',
              persona: { display_name: 'Maya' },
            },
            {
              id: 'run-opt2-fallback',
              result: 'fail',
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
      'AUTOMATED · UNSEALED · Org Engineer · smoke suite passed on the preview build · reported result: pass',
    );
    expect(runSockets[1]).toHaveTextContent(
      'AUTOMATED · UNSEALED · Maya · latency trace captured on the candidate · reported result: pass',
    );
    // Agent fallback preserved when persona is missing.
    expect(runSockets[2]).toHaveTextContent(
      'AUTOMATED · UNSEALED · agent · fallback run without a named persona · reported result: fail',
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
                  id: 'run-missing-pin-smoke',
                  result: 'pass',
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

  it('shows each nonblank environment tier inside its own automated socket and keeps an unproven contender unsealed', async () => {
    const tieredState = {
      ...consoleState,
      decisions: [
        {
          ...consoleState.decisions[0],
          current_head_sha: PR_SHA,
          verified_head_sha: null,
          proof_attached: false,
          settle_unlocked: false,
          settleable_contender_id: null,
          contenders: [
            {
              id: 'D-1:opt-tiered',
              label: 'Build Tiered',
              proof_attached: false,
              current_head_sha: PR_SHA,
              automated_runs: [
                {
                  id: 'run-offline-ci',
                  result: 'pass',
                  summary: 'checks green',
                  environment_tier: 'offline_ci',
                  persona: { display_name: 'Org Engineer' },
                },
                {
                  id: 'run-headset-live',
                  result: 'pass',
                  summary: 'fps stable',
                  environment_tier: 'headset_live',
                  persona: { display_name: 'Org Engineer' },
                },
                {
                  id: 'run-untagged',
                  result: 'fail',
                  summary: 'no tier recorded',
                  environment_tier: null,
                  persona: { display_name: 'Org Engineer' },
                },
              ],
              human_verdict: null,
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
          return json(tieredState);
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/owner');

    expect(await screen.findByText('Build Tiered')).toBeInTheDocument();

    const sockets = screen.getAllByTestId('unsealed-socket');
    const runSockets = sockets.filter((el) => el.textContent?.includes('· Org Engineer'));
    expect(runSockets).toHaveLength(3);

    // Correct per-run association: each nonblank tier is plain text inside its own socket.
    expect(runSockets[0]).toHaveTextContent(
      'AUTOMATED · UNSEALED · offline_ci · Org Engineer · checks green · reported result: pass',
    );
    expect(runSockets[1]).toHaveTextContent(
      'AUTOMATED · UNSEALED · headset_live · Org Engineer · fps stable · reported result: pass',
    );
    // Untagged run omits tier (no inference, no empty marker).
    expect(runSockets[2]).toHaveTextContent(
      'AUTOMATED · UNSEALED · Org Engineer · no tier recorded · reported result: fail',
    );
    expect(runSockets[2]).not.toHaveTextContent('offline_ci');
    expect(runSockets[2]).not.toHaveTextContent('headset_live');
    expect(runSockets[2]).not.toHaveTextContent('local_gpu');

    for (const run of runSockets) {
      expect(run.closest('[data-testid="struck-verdict-stamp"]')).toBeNull();
    }

    // No green stamp / no human-sealed card.
    expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);
    const card = screen.getByText('Build Tiered').closest('.card');
    expect(card).not.toBeNull();
    expect(card?.className).not.toContain('green');

    // Settlement stays locked (no human proof).
    expect(screen.getByTestId('settle-decision-locked')).toBeDisabled();
  });

  it('distinguishes same-persona pass and fail runs sharing a summary or null summary after refresh', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const runs: Array<{
        id: string;
        result: string;
        summary: string | null;
        persona: { display_name: string };
      }> = [
        {
          id: 'run-shared-pass',
          result: 'pass',
          summary: 'shared smoke summary',
          persona: { display_name: 'Org Engineer' },
        },
        {
          id: 'run-shared-fail',
          result: 'fail',
          summary: 'shared smoke summary',
          persona: { display_name: 'Org Engineer' },
        },
        {
          id: 'run-null-pass',
          result: 'pass',
          summary: null,
          persona: { display_name: 'Org Engineer' },
        },
        {
          id: 'run-null-fail',
          result: 'fail',
          summary: null,
          persona: { display_name: 'Org Engineer' },
        },
        {
          // A summary saying "passed" must never be read as a pass result.
          id: 'run-blank-result',
          result: '',
          summary: 'smoke suite passed on the preview build',
          persona: { display_name: 'Org Engineer' },
        },
      ];
      const pairState = (orderedRuns: typeof runs) => ({
        ...consoleState,
        decisions: [
          {
            id: 'D-1',
            version: 4,
            status: 'awaiting_real_surface',
            surface: 'quest3-webxr-runtime',
            question: 'Which build for D-1?',
            constraint_ids: ['CON-CLIN-03'],
            current_head_sha: PR_SHA,
            proof_attached: false,
            settle_unlocked: false,
            settleable_contender_id: null,
            verified_head_sha: null,
            contenders: [
              {
                id: 'D-1:opt-pair',
                label: 'Build Pair',
                proof_attached: false,
                automated_runs: orderedRuns,
                human_verdict: null,
              },
            ],
          },
        ],
      });
      let currentState = pairState(runs);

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
            return json(currentState);
          }
          if (url.includes('/v1/')) {
            return json({ ok: true });
          }
          return json({}, 404);
        }),
      );

      const expectedTexts = [
        'AUTOMATED · UNSEALED · Org Engineer · shared smoke summary · reported result: pass run-shared-pass',
        'AUTOMATED · UNSEALED · Org Engineer · shared smoke summary · reported result: fail run-shared-fail',
        'AUTOMATED · UNSEALED · Org Engineer · reported result: pass run-null-pass',
        'AUTOMATED · UNSEALED · Org Engineer · reported result: fail run-null-fail',
        'AUTOMATED · UNSEALED · Org Engineer · smoke suite passed on the preview build · reported result: unavailable run-blank-result',
      ];
      const orgEngineerRunTexts = () =>
        screen
          .getAllByTestId('unsealed-socket')
          .filter((el) => el.textContent?.includes('· Org Engineer'))
          .map((el) => el.textContent?.replace(/\s+/g, ' ').trim());

      openAdmin('/owner');
      expect(await screen.findByText('Build Pair')).toBeInTheDocument();
      // Each pair shows its pass and fail exactly once, still hollow and unsealed.
      expect(orgEngineerRunTexts()).toEqual(expectedTexts);
      expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);

      // Refresh with the runs in the opposite order: each reported result must
      // stay associated with its own run (keyed by run id), not its old position.
      currentState = pairState([...runs].reverse());
      openAdmin('/owner');
      expect(await screen.findByText('Build Pair')).toBeInTheDocument();
      expect(orgEngineerRunTexts()).toEqual([...expectedTexts].reverse());
      expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);

      const keyWarnings = errorSpy.mock.calls.filter((call) =>
        call.some(
          (arg) => typeof arg === 'string' && (arg.includes('same key') || arg.includes('unique')),
        ),
      );
      expect(keyWarnings).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('distinguishes otherwise identical automated runs by surface and exposes selectable evidence IDs', async () => {
    const state = {
      ...consoleState,
      decisions: [
        {
          ...consoleState.decisions[0],
          current_head_sha: PR_SHA,
          verified_head_sha: null,
          proof_attached: false,
          settle_unlocked: false,
          settleable_contender_id: null,
          contenders: [
            {
              id: 'D-1:opt-surface',
              label: 'Build Surface',
              proof_attached: false,
              current_head_sha: PR_SHA,
              automated_runs: [
                {
                  id: 'run-surface-web-11111111111111111111111111111111',
                  result: 'pass',
                  summary: 'smoke suite passed on the preview build',
                  environment_tier: 'preview',
                  review_surface: 'quest3-webxr-runtime',
                  persona: { display_name: 'Org Engineer' },
                },
                {
                  id: 'run-surface-desktop-22222222222222222222222222222',
                  result: 'pass',
                  summary: 'smoke suite passed on the preview build',
                  environment_tier: 'preview',
                  review_surface: 'desktop-browser',
                  persona: { display_name: 'Org Engineer' },
                },
                {
                  id: 'run-surface-none-3333333333333333333333333333333',
                  result: 'pass',
                  summary: 'smoke suite passed on the preview build',
                  environment_tier: 'preview',
                  review_surface: null,
                  persona: { display_name: 'Org Engineer' },
                },
              ],
              human_verdict: null,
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
          return json(state);
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/owner');

    expect(await screen.findByText('Build Surface')).toBeInTheDocument();

    const runSockets = screen
      .getAllByTestId('unsealed-socket')
      .filter((el) => el.textContent?.includes('· Org Engineer'));
    expect(runSockets).toHaveLength(3);

    // Distinct surfaces are exposed within the existing unsealed socket.
    expect(runSockets[0]).toHaveTextContent('· quest3-webxr-runtime ·');
    expect(runSockets[1]).toHaveTextContent('· desktop-browser ·');
    // Blank/missing surface leaves no empty label (no dangling separators).
    expect(runSockets[2]).not.toHaveTextContent('quest3-webxr-runtime');
    expect(runSockets[2]).not.toHaveTextContent('desktop-browser');
    expect(runSockets[2]).toHaveTextContent(
      'AUTOMATED · UNSEALED · preview · Org Engineer · smoke suite passed on the preview build · reported result: pass',
    );
    expect(runSockets[2]!.textContent?.replace(/\s+/g, ' ')).not.toMatch(/·\s*·/);

    // Full evidence IDs are distinguishable and selectable.
    const ids = screen.getAllByTestId('automated-run-evidence-id');
    expect(ids).toHaveLength(3);
    expect(ids[0]).toHaveTextContent('run-surface-web-11111111111111111111111111111111');
    expect(ids[1]).toHaveTextContent('run-surface-desktop-22222222222222222222222222222');
    expect(ids[2]).toHaveTextContent('run-surface-none-3333333333333333333333333333333');
    for (const idEl of ids) {
      expect(idEl).toHaveClass('automated-run-evidence-id');
      expect(idEl.closest('[data-testid="struck-verdict-stamp"]')).toBeNull();
    }

    // Still unsealed, no human stamps, no green badge.
    for (const run of runSockets) {
      expect(run).toHaveTextContent('AUTOMATED · UNSEALED');
      expect(run.closest('[data-testid="struck-verdict-stamp"]')).toBeNull();
    }
    expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);
    const card = screen.getByText('Build Surface').closest('.card');
    expect(card?.className).not.toContain('green');
  });
});
