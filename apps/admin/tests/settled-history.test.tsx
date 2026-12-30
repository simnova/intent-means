import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stateWith(settledDecisions: unknown[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 3 },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', end_state: 'Safe.', constraints: [] },
    locked_constraints: [{ id: 'CON-1', invariant: 'No silent drift.' }],
    profile: { surfaces: [] },
    personas: [],
    pull_requests: [],
    decisions: [],
    settled_decisions: settledDecisions,
    receipts: [],
  };
}

describe('settled decision history', () => {
  let consoleState: unknown;

  beforeEach(() => {
    sessionStorage.clear();
    consoleState = stateWith([]);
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
        return json({}, 404);
      }),
    );
  });

  it('shows question and settlement source for each distinct settled row', async () => {
    consoleState = stateWith([
      {
        id: 'D-1',
        original_question: 'Which renderer?',
        settled_choice: 'WebXR path',
        settled_by: 'owner:patrick',
      },
      {
        id: 'D-2',
        original_question: 'Which asset flow?',
        settled_choice: 'Pipeline B',
        settled_by: 'review:maya',
      },
    ]);

    openAdmin('/owner/settle');

    const history = await screen.findByTestId('settled-decisions');
    const rows = within(history).getAllByTestId(/^settled-decision-/);
    expect(rows).toHaveLength(2);

    const first = within(history).getByTestId('settled-decision-D-1');
    expect(first).toHaveTextContent('D-1');
    expect(first).toHaveTextContent('WebXR path');
    expect(first).toHaveTextContent('Question: Which renderer?');
    expect(first).toHaveTextContent('Settlement source: owner:patrick');

    const second = within(history).getByTestId('settled-decision-D-2');
    expect(second).toHaveTextContent('D-2');
    expect(second).toHaveTextContent('Pipeline B');
    expect(second).toHaveTextContent('Question: Which asset flow?');
    expect(second).toHaveTextContent('Settlement source: review:maya');

    // Distinct rows keep their own fields (no cross-row bleed).
    expect(first).not.toHaveTextContent('Pipeline B');
    expect(second).not.toHaveTextContent('WebXR path');
  });

  it('omits missing or whitespace-only optional fields', async () => {
    consoleState = stateWith([
      {
        id: 'D-3',
        original_question: '   ',
        settled_choice: 'Keep current',
        settled_by: '',
      },
      {
        id: 'D-4',
        settled_choice: 'Use fallback',
      },
    ]);

    openAdmin('/owner/settle');

    const history = await screen.findByTestId('settled-decisions');
    const rows = within(history).getAllByTestId(/^settled-decision-/);
    expect(rows).toHaveLength(2);

    const d3 = within(history).getByTestId('settled-decision-D-3');
    expect(d3).toHaveTextContent('D-3');
    expect(d3).toHaveTextContent('Keep current');
    expect(d3).not.toHaveTextContent('Question:');
    expect(d3).not.toHaveTextContent('Settlement source:');

    const d4 = within(history).getByTestId('settled-decision-D-4');
    expect(d4).toHaveTextContent('D-4');
    expect(d4).toHaveTextContent('Use fallback');
    expect(d4).not.toHaveTextContent('Question:');
    expect(d4).not.toHaveTextContent('Settlement source:');
  });

  it('renders no settled history when there are no settled decisions', async () => {
    consoleState = stateWith([]);

    openAdmin('/owner/settle');

    // The charter still renders; the settled history block does not.
    expect(await screen.findByTestId('openclinxr-charter')).toBeInTheDocument();
    expect(screen.queryByTestId('settled-decisions')).not.toBeInTheDocument();
  });
});
