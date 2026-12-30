import { screen } from '@testing-library/react';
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
  it('moves focus to the main landmark with Tab then Enter without changing route or selection', async () => {
    const user = userEvent.setup();
    openAdmin('/map?demo=1');

    const skipLink = await screen.findByRole('link', { name: 'Skip to main content' });
    const main = screen.getByRole('main');

    expect(skipLink.getAttribute('href')).toBe('#main-content');
    expect(main.getAttribute('id')).toBe('main-content');
    expect(main.getAttribute('tabindex')).toBe('-1');

    // first focusable in the shell
    await user.tab();
    expect(skipLink).toHaveFocus();

    const before = {
      pathname: window.location.pathname,
      search: window.location.search,
      persona: sessionStorage.getItem('im-persona'),
      project: sessionStorage.getItem('im-project'),
    };

    await user.keyboard('{Enter}');

    expect(main).toHaveFocus();
    expect(window.location.pathname).toBe(before.pathname);
    expect(window.location.search).toBe(before.search);
    expect(sessionStorage.getItem('im-persona')).toBe(before.persona);
    expect(sessionStorage.getItem('im-project')).toBe(before.project);
  });
});
