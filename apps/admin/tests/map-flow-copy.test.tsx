import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const openClinXrState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 3 },
  viewer: { principal_id: 'wrk_engineer', role: 'worker' },
  intent: {
    purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
    constraints: [],
  },
  locked_constraints: [],
  bounded_contexts: [],
  personas: [],
  pull_requests: [],
  decisions: [],
  receipts: [],
};

const intentMeansState = {
  ...openClinXrState,
  project: { id: 'prj_intentmeans', name: 'IntentMeans', intent_version: 3 },
  intent: {
    purpose: 'Anchor parallel development to human-owned Intent.',
    constraints: [{ id: 'C-UX-ANTI-SLOP', invariant: 'No vanity KPIs.' }],
  },
  locked_constraints: [{ id: 'C-UX-ANTI-SLOP', invariant: 'No vanity KPIs.' }],
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderMap(state: unknown) {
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
          self_model: {
            project_id: 'prj_intentmeans',
            repo_full_name: 'simnova/intent-means',
            seed_key: 'intentmeans-self-model',
            owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'im-own' },
            engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'im-eng' },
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

describe('state map flow copy', () => {
  it('keeps clearance unsealed on the engineer flow and gates Signal Green on a SHA-pinned human verdict', async () => {
    renderMap(openClinXrState);

    const engineerFlow = await screen.findByText(/pinned handoff → gate cleared/);
    expect(engineerFlow).toHaveTextContent('A cleared gate alone carries no seal');
    expect(engineerFlow).toHaveTextContent(
      'Signal Green requires a SHA-pinned human verdict attached to that SHA',
    );

    // The map must not promise that a cleared gate alone turns green.
    expect(document.body.textContent ?? '').not.toMatch(/green cleared/i);
  });

  it('keeps the closer flow copy unchanged', async () => {
    renderMap(openClinXrState);

    await screen.findByText('FLOW 01 · ORG ENGINEER');
    expect(
      screen.getByText('Plain-language review → confirm + stale-head guard → struck receipt.'),
    ).toBeInTheDocument();
  });

  it('describes the owner preview and confirmation without promising a row count', async () => {
    renderMap(openClinXrState);

    const ownerFlow = await screen.findByText(/settlement diff preview/);
    expect(ownerFlow).toHaveTextContent('confirm & record in the Living Charter');
    expect(screen.getByText('FLOW 03 · PROJECT OWNER')).toBeInTheDocument();

    expect(document.body.textContent ?? '').not.toMatch(/\d+-row/i);
  });

  it('keeps the self-model card and omits the role flows for the IntentMeans project', async () => {
    sessionStorage.setItem('im-project', 'intentmeans');
    renderMap(intentMeansState);

    const kicker = await screen.findByText('SELF-MODEL · UX HARD CONSTRAINTS');
    const card = kicker.closest('.card');
    expect(card).not.toBeNull();
    expect(card ?? kicker).toHaveTextContent('C-UX-ANTI-SLOP');
    expect(card ?? kicker).toHaveTextContent('No vanity KPIs.');

    expect(screen.queryByText('FLOW 01 · ORG ENGINEER')).toBeNull();
    expect(screen.queryByText('FLOW 02 · DELEGATED CLOSER')).toBeNull();
    expect(screen.queryByText('FLOW 03 · PROJECT OWNER')).toBeNull();
    expect(screen.queryByText(/carries no seal/)).toBeNull();
  });
});
