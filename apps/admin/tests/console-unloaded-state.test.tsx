import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAdmin, openAdmin } from './helpers/open-admin.js';

const loadedEmptyState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: { principal_id: 'own_patrick', role: 'owner' },
  intent: {
    purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
    end_state: 'A deterministic, blueprint-driven encounter factory.',
    constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  },
  locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  bounded_contexts: [],
  ubiquitous_language: [],
  personas: [],
  pull_requests: [],
  decisions: [],
  receipts: [],
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubFetch(makeConsoleResponse: () => Response) {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/ui/session')) {
      return Promise.resolve(
        json({ authenticated: false, dogfood: true, oauth_configured: false }),
      );
    }
    if (url.includes('/api/dev/bootstrap')) {
      return Promise.resolve(
        json({
          enabled: true,
          project_id: 'prj_openclinxr',
          personas: {
            engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
            closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
            owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
          },
        }),
      );
    }
    if (url.includes('/v1/get_console_state')) {
      return Promise.resolve(makeConsoleResponse());
    }
    if (url.includes('/v1/')) {
      return Promise.resolve(json({ ok: true }));
    }
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderAt(path: string) {
  return openAdmin(path);
}

describe('console-unloaded state messaging', () => {
  beforeEach(() => {
    closeAdmin();
    vi.restoreAllMocks();
  });

  it('owner page shows a neutral heading and not-loaded message when console fetch fails', async () => {
    stubFetch(() => json({ message: 'boom' }, 500));
    renderAt('/owner');

    expect(
      await screen.findByRole('heading', { name: 'Cage Match decisions' }),
    ).toBeInTheDocument();
    expect(screen.queryAllByText('Console state has not loaded yet.').length).toBeGreaterThan(0);
    expect(screen.queryByText('No open Cage Match decisions')).not.toBeInTheDocument();
  });

  it('map page shows not-loaded message instead of no-records when console fetch fails', async () => {
    stubFetch(() => json({ message: 'boom' }, 500));
    renderAt('/map');

    expect(await screen.findByTestId('bounded-contexts')).toHaveTextContent(
      'Console state has not loaded yet.',
    );
    expect(
      screen.queryByText('No Bounded Contexts recorded for this project.'),
    ).not.toBeInTheDocument();
  });

  it('settle page shows not-loaded messages instead of no-records when console fetch fails', async () => {
    stubFetch(() => json({ message: 'boom' }, 500));
    renderAt('/owner/settle');

    const contexts = await screen.findByTestId('bounded-contexts');
    const language = screen.getByTestId('ubiquitous-language');
    expect(contexts).toHaveTextContent('Console state has not loaded yet.');
    expect(language).toHaveTextContent('Console state has not loaded yet.');
    expect(
      screen.queryByText('No Bounded Contexts recorded for this project.'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('No glossary terms recorded for this project.'),
    ).not.toBeInTheDocument();
  });

  it('owner page keeps empty-decision message when console state is loaded but empty', async () => {
    stubFetch(() => json(loadedEmptyState));
    renderAt('/owner');

    expect(
      await screen.findByRole('heading', { name: 'No open Cage Match decisions' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Cage Match decisions' })).not.toBeInTheDocument();
  });

  it('map and settle pages keep empty-record messages when console state is loaded but empty', async () => {
    stubFetch(() => json(loadedEmptyState));
    renderAt('/map');

    expect(await screen.findByTestId('bounded-contexts')).toHaveTextContent(
      'No Bounded Contexts recorded for this project.',
    );

    closeAdmin();
    stubFetch(() => json(loadedEmptyState));
    renderAt('/owner/settle');

    expect(await screen.findByTestId('bounded-contexts')).toHaveTextContent(
      'No Bounded Contexts recorded for this project.',
    );
    expect(screen.getByTestId('ubiquitous-language')).toHaveTextContent(
      'No glossary terms recorded for this project.',
    );
  });
});
