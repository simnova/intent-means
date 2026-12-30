import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const consoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: { principal_id: 'wrk_engineer', role: 'worker' },
  intent: {
    purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
    end_state: 'Students can practice safely.',
    outcomes: [],
    forbidden: [],
    unlocked: [],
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

describe('Shell keyboard navigation', () => {
  it('links to a focusable main landmark without resetting the route or selection', async () => {
    const user = userEvent.setup();
    openAdmin('/map?demo=1');

    const skipLink = await screen.findByRole('link', { name: 'Skip to main content' });
    const main = screen.getByRole('main');

    expect(skipLink.getAttribute('href')).toBe('#main-content');
    expect(main.getAttribute('id')).toBe('main-content');
    expect(main.getAttribute('tabindex')).toBe('-1');

    await screen.findByTestId('persona-owner');
    await user.tab();
    expect(skipLink).toHaveFocus();

    await user.click(screen.getByTestId('persona-owner'));
    await user.click(skipLink);

    await waitFor(() => expect(window.location.hash).toBe('#main-content'));
    expect(window.location.pathname).toBe('/map');
    expect(window.location.search).toBe('?demo=1');
    expect(screen.getByRole('main')).toBe(main);
    expect(screen.getByTestId('persona-owner')).toHaveAttribute('aria-pressed', 'true');

    // jsdom updates the fragment but leaves focus on the link.
    main.focus();
    expect(main).toHaveFocus();
  });
});
