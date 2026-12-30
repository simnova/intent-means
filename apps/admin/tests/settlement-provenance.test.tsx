import { screen, waitFor } from '@testing-library/react';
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
  self_model: {
    project_id: 'prj_intentmeans',
    repo_full_name: 'simnova/intent-means',
    seed_key: 'intentmeans-self-model',
    owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'im-own' },
    engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'im-eng' },
  },
};

function baseState(project: { id: string; name: string; intent_version?: number }) {
  return {
    project,
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', constraints: [] },
    locked_constraints: [{ id: 'C-UX-ANTI-SLOP', invariant: 'No vanity KPIs.' }],
    profile: { surfaces: [] },
    personas: [],
    pull_requests: [],
    decisions: [],
    settled_decisions: [],
    bounded_contexts: [],
    ubiquitous_language: [],
    receipts: [],
  };
}

describe('settlement provenance', () => {
  let consoleState: unknown;

  beforeEach(() => {
    sessionStorage.clear();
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

  it('shows self-model project provenance without seed labels', async () => {
    sessionStorage.setItem('im-persona', 'owner');
    sessionStorage.setItem('im-project', 'intentmeans');
    consoleState = baseState({ id: 'prj_intentmeans', name: 'IntentMeans', intent_version: 7 });

    openAdmin('/owner/settle');

    await waitFor(() => {
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent(
        'project prj_intentmeans',
      );
    });
    const drawer = screen.getByTestId('provenance-drawer-body');
    expect(drawer).toHaveTextContent('intent v7');
    expect(drawer).not.toHaveTextContent('seed');
    expect(drawer).not.toHaveTextContent('undefined');
    expect(drawer).not.toHaveTextContent('prj_openclinxr');
    expect(drawer).not.toHaveTextContent('openclinxr-model');
  });

  it('shows a third project provenance with no inferred seed or missing-field text', async () => {
    sessionStorage.setItem('im-persona', 'owner');
    sessionStorage.setItem('im-project', 'openclinxr');
    consoleState = baseState({ id: 'prj_third', name: 'Third Project' });

    openAdmin('/owner/settle');

    await waitFor(() => {
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('project prj_third');
    });
    const drawer = screen.getByTestId('provenance-drawer-body');
    expect(drawer).not.toHaveTextContent('seed');
    expect(drawer).not.toHaveTextContent('undefined');
    expect(drawer).not.toHaveTextContent('intent v');
    expect(drawer).not.toHaveTextContent('prj_intentmeans');
    expect(drawer).not.toHaveTextContent('prj_openclinxr');
  });
});
