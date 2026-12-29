import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function makeState({
  purpose,
  end_state,
  outcomes,
  forbidden,
  unlocked,
}: {
  purpose?: string;
  end_state?: string;
  outcomes?: Array<{ id: string; observable: string }>;
  forbidden?: string[];
  unlocked?: string[];
}) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      ...(purpose !== undefined ? { purpose } : {}),
      ...(end_state !== undefined ? { end_state } : {}),
      constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
      ...(outcomes !== undefined ? { outcomes } : {}),
      ...(forbidden !== undefined ? { forbidden } : {}),
      ...(unlocked !== undefined ? { unlocked } : {}),
    },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    bounded_contexts: [],
    personas: [],
    pull_requests: [],
    decisions: [],
    receipts: [],
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderMap(state: ReturnType<typeof makeState> | null, opts?: { hang?: boolean }) {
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
        if (opts?.hang) return new Promise<Response>(() => {});
        return json(state);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
  return openAdmin('/map');
}

describe('state map intent boundaries', () => {
  it('shows end state and separately labeled Forbidden/Unlocked lists in recorded order with distinct values', async () => {
    renderMap(
      makeState({
        purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
        end_state: 'A student can complete a repeatable exam without staff setup.',
        outcomes: [
          { id: 'O-EXAM-REPEATABLE', observable: 'A learner can repeat the same exam flow.' },
        ],
        forbidden: ['No silent grading', 'No unreviewed AI feedback'],
        unlocked: ['Self-serve practice', 'Instructor review queue'],
      }),
    );

    const endState = await screen.findByTestId('state-map-end-state');
    expect(endState).toHaveTextContent('DURABLE INTENT · END STATE');
    expect(endState).toHaveTextContent(
      'A student can complete a repeatable exam without staff setup.',
    );

    const forbidden = screen.getByTestId('state-map-forbidden');
    expect(forbidden).toHaveTextContent('DURABLE INTENT · FORBIDDEN');
    const forbiddenItems = within(forbidden).getAllByTestId('state-map-forbidden-item');
    expect(forbiddenItems.map((el) => el.textContent)).toEqual([
      'No silent grading',
      'No unreviewed AI feedback',
    ]);

    const unlocked = screen.getByTestId('state-map-unlocked');
    expect(unlocked).toHaveTextContent('DURABLE INTENT · UNLOCKED');
    const unlockedItems = within(unlocked).getAllByTestId('state-map-unlocked-item');
    expect(unlockedItems.map((el) => el.textContent)).toEqual([
      'Self-serve practice',
      'Instructor review queue',
    ]);

    // Distinct values are not conflated across sections.
    expect(forbidden).not.toHaveTextContent('Self-serve practice');
    expect(unlocked).not.toHaveTextContent('No silent grading');
    expect(endState).not.toHaveTextContent('No silent grading');

    // Appears alongside purpose and outcomes on the State Map.
    expect(screen.getByTestId('state-map-purpose')).toHaveTextContent(
      'OpenClinXR gives medical students repeatable, formative practice.',
    );
    expect(screen.getByTestId('state-map-outcomes')).toHaveTextContent('O-EXAM-REPEATABLE');
  });

  it('renders partial data independently (end state + unlocked only)', async () => {
    renderMap(
      makeState({
        end_state: 'Only the destination is known.',
        unlocked: ['Ship the narrow slice'],
      }),
    );

    expect(await screen.findByTestId('state-map-end-state')).toHaveTextContent(
      'Only the destination is known.',
    );
    const unlocked = screen.getByTestId('state-map-unlocked');
    expect(
      within(unlocked)
        .getAllByTestId('state-map-unlocked-item')
        .map((el) => el.textContent),
    ).toEqual(['Ship the narrow slice']);

    expect(screen.queryByTestId('state-map-purpose')).toBeNull();
    expect(screen.queryByTestId('state-map-outcomes')).toBeNull();
    expect(screen.queryByTestId('state-map-forbidden')).toBeNull();
  });

  it('omits each absent or empty section independently', async () => {
    renderMap(
      makeState({
        purpose: 'Purpose remains.',
        end_state: '',
        outcomes: [],
        forbidden: [],
        // unlocked absent
      }),
    );

    expect(await screen.findByTestId('state-map-purpose')).toHaveTextContent('Purpose remains.');
    expect(screen.queryByTestId('state-map-end-state')).toBeNull();
    expect(screen.queryByTestId('state-map-outcomes')).toBeNull();
    expect(screen.queryByTestId('state-map-forbidden')).toBeNull();
    expect(screen.queryByTestId('state-map-unlocked')).toBeNull();
  });

  it('omits sections during loading (state not yet available)', async () => {
    renderMap(null, { hang: true });

    // Page shell renders, but no intent sections are shown while loading.
    expect(await screen.findByRole('heading', { name: /how work moves/i })).toBeInTheDocument();
    expect(screen.queryByTestId('state-map-purpose')).toBeNull();
    expect(screen.queryByTestId('state-map-end-state')).toBeNull();
    expect(screen.queryByTestId('state-map-outcomes')).toBeNull();
    expect(screen.queryByTestId('state-map-forbidden')).toBeNull();
    expect(screen.queryByTestId('state-map-unlocked')).toBeNull();
  });
});
