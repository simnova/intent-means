import { act, render, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';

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
    const router = createMemoryRouter([{ path: '*', element: <App /> }], {
      initialEntries: ['/map?token=secret123&decision=dec_hidden'],
    });
    render(<RouterProvider router={router} />);

    await waitFor(() => {
      expect(document.title).toBe('IntentMeans · State map');
    });
    expect(document.title).not.toContain('secret123');
    expect(document.title).not.toContain('dec_hidden');
    expect(document.title).not.toContain('token=');
    expect(document.title).not.toContain('?');

    await act(async () => {
      await router.navigate('/engineer/handoff');
    });
    await waitFor(() => {
      expect(document.title).toBe('IntentMeans · Handoff');
    });

    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => {
      expect(document.title).toBe('IntentMeans · State map');
    });
  });
});
