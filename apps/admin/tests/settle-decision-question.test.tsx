import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAdmin, openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const BOOTSTRAP = {
  enabled: true,
  project_id: 'prj_openclinxr',
  personas: {
    engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
    closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
    owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
  },
};

function makeDecision(overrides: Record<string, unknown> = {}) {
  return {
    id: 'D-1',
    version: 1,
    status: 'awaiting_real_surface',
    question: 'Which live lip-sync tier should ship first?',
    proof_attached: false,
    settle_unlocked: false,
    current_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    constraint_ids: ['CON-CLIN-03'],
    contenders: [
      {
        id: 'D-1:opt-1',
        label: 'Cached turns candidate',
        proof_attached: false,
        automated_runs: [],
        human_verdict: null,
      },
    ],
    ...overrides,
  };
}

function baseState(decisions: unknown[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 9 },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', end_state: 'Practice safely.', constraints: [] },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    profile: { surfaces: [{ id: 'owner_review', accepted_kinds: ['trace'] }] },
    personas: [],
    pull_requests: [],
    decisions,
    settled_decisions: [],
    bounded_contexts: [],
    ubiquitous_language: [],
    receipts: [],
  };
}

describe('settle decision question', () => {
  let consoleState: unknown;

  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem('im-persona', 'owner');
    sessionStorage.setItem('im-project', 'openclinxr');
    consoleState = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({ authenticated: false, dogfood: true, oauth_configured: false });
        }
        if (url.includes('/api/dev/bootstrap')) {
          return json(BOOTSTRAP);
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

  afterEach(() => {
    closeAdmin();
    vi.unstubAllGlobals();
  });

  it('shows the question for a single-decision direct link without a picker', async () => {
    consoleState = baseState([makeDecision()]);

    openAdmin('/owner/settle?decision=D-1');

    await waitFor(() => {
      expect(screen.getByTestId('settlement-diff')).toBeInTheDocument();
    });
    expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
      'Which live lip-sync tier should ship first?',
    );
    expect(screen.queryByTestId('settle-decision-picker')).toBeNull();
    // The preview remains actionable for the selected decision.
    expect(screen.getByTestId('confirm-record-charter')).toBeInTheDocument();
  });

  it('replaces the preview question when switching decisions', async () => {
    const user = userEvent.setup();
    consoleState = baseState([
      makeDecision({ id: 'D-1', question: 'Which live lip-sync tier should ship first?' }),
      makeDecision({
        id: 'D-2',
        question: 'Which capture path should be used?',
        contenders: [
          {
            id: 'D-2:opt-1',
            label: 'Phone capture candidate',
            proof_attached: false,
            automated_runs: [],
            human_verdict: null,
          },
        ],
      }),
    ]);

    openAdmin('/owner/settle?decision=D-1');

    await waitFor(() => {
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'Which live lip-sync tier should ship first?',
      );
    });

    await user.selectOptions(screen.getByTestId('settle-decision-picker'), 'D-2');

    await waitFor(() => {
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'Which capture path should be used?',
      );
    });
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('(D-2)');
    expect(screen.queryByText('Which live lip-sync tier should ship first?')).toBeNull();
  });

  it('shows no fallback question for an unavailable explicit selection', async () => {
    consoleState = baseState([
      makeDecision({ id: 'D-1', question: 'Which live lip-sync tier should ship first?' }),
    ]);

    openAdmin('/owner/settle?decision=D-MISSING');

    await waitFor(() => {
      expect(screen.getByTestId('settle-decision-unavailable')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('settlement-diff')).toBeNull();
    expect(screen.queryByTestId('settlement-decision-question')).toBeNull();
    expect(screen.queryByText('Which live lip-sync tier should ship first?')).toBeNull();
  });
});
