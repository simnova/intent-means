import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('document title', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.title = 'IntentMeans · Field Instrument';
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
          return json({
            project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
            viewer: { principal_id: 'wrk_engineer', role: 'worker' },
            intent: { constraints: [] },
            locked_constraints: [],
            bounded_contexts: [],
            ubiquitous_language: [],
            personas: [],
            pull_requests: [],
            decisions: [],
            receipts: [],
          });
        }
        return json({}, 404);
      }),
    );
  });

  afterEach(() => {
    document.title = 'IntentMeans · Field Instrument';
  });

  it('tracks the active screen and ignores query values', async () => {
    const user = userEvent.setup();
    openAdmin('/map?token=secret123&decision=dec_hidden');

    await waitFor(() => expect(document.title).toBe('IntentMeans · State map'));

    await user.click(await screen.findByRole('link', { name: 'Handoff' }));
    await waitFor(() => expect(document.title).toBe('IntentMeans · Handoff'));

    act(() => window.history.back());
    await waitFor(() => expect(document.title).toBe('IntentMeans · State map'));
  });

  it.each([
    ['/map/?project=prj_intentmeans', 'State map'],
    ['/', 'Brand'],
    ['/unknown/', 'Field Instrument'],
  ])('sets the title for %s', async (path, label) => {
    openAdmin(path);
    await waitFor(() => expect(document.title).toBe(`IntentMeans · ${label}`));
  });

  it('uses the Admin title for project details', async () => {
    openAdmin('/admin/projects/prj_demo');
    await waitFor(() => expect(document.title).toBe('IntentMeans · Admin'));
  });
});
