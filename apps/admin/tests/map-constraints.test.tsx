import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function makeState({
  projectId = 'prj_openclinxr',
  intentVersion,
  lockedConstraints,
}: {
  projectId?: string;
  intentVersion?: number;
  lockedConstraints?: Array<{ id: string; invariant: string }>;
}) {
  return {
    project: { id: projectId, name: 'OpenClinXR', intent_version: intentVersion },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
      constraints: lockedConstraints ?? [],
    },
    locked_constraints: lockedConstraints,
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

function renderMap(state: ReturnType<typeof makeState>) {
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
  return openAdmin('/map');
}

describe('state map locked constraints', () => {
  it('shows two locked constraint invariants for a non-self project with a recorded charter', async () => {
    renderMap(
      makeState({
        intentVersion: 3,
        lockedConstraints: [
          { id: 'CON-CLIN-03', invariant: 'No PII in logs.' },
          { id: 'CON-CLIN-07', invariant: 'Exam prompts stay versioned.' },
        ],
      }),
    );

    const card = await screen.findByTestId('state-map-locked-constraints');
    expect(card).toHaveTextContent('LOCKED CONSTRAINTS');
    expect(card).not.toHaveTextContent('SELF-MODEL');

    const items = within(card).getAllByTestId('state-map-locked-constraint');
    expect(items).toHaveLength(2);
    const [first, second] = items as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent('CON-CLIN-03');
    expect(first).toHaveTextContent('No PII in logs.');
    expect(second).toHaveTextContent('CON-CLIN-07');
    expect(second).toHaveTextContent('Exam prompts stay versioned.');

    // Role flows remain present for non-self projects.
    expect(screen.getByText('FLOW 01 · ORG ENGINEER')).toBeInTheDocument();
    expect(screen.getByText('FLOW 02 · DELEGATED CLOSER')).toBeInTheDocument();
    expect(screen.getByText('FLOW 03 · PROJECT OWNER')).toBeInTheDocument();
  });

  it('omits the section when locked constraints are empty', async () => {
    renderMap(
      makeState({
        intentVersion: 3,
        lockedConstraints: [],
      }),
    );

    await screen.findByTestId('state-map-purpose');
    expect(screen.queryByTestId('state-map-locked-constraints')).toBeNull();
    // Role flows still render.
    expect(screen.getByText('FLOW 01 · ORG ENGINEER')).toBeInTheDocument();
  });

  it('omits the section when charter version is zero', async () => {
    renderMap(
      makeState({
        intentVersion: 0,
        lockedConstraints: [{ id: 'CON-CLIN-03', invariant: 'No PII in logs.' }],
      }),
    );

    await screen.findByTestId('state-map-purpose');
    expect(screen.queryByTestId('state-map-locked-constraints')).toBeNull();
  });

  it('omits the section when charter data is absent', async () => {
    renderMap(
      makeState({
        intentVersion: undefined,
        lockedConstraints: undefined,
      }),
    );

    await screen.findByTestId('state-map-purpose');
    expect(screen.queryByTestId('state-map-locked-constraints')).toBeNull();
  });
});
