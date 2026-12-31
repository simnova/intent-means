import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const consoleState = {
  project: { id: 'prj_demo', name: 'Demo' },
  viewer: { principal_id: 'own_1', role: 'owner' },
  intent: { purpose: 'Demo purpose', constraints: [] },
  locked_constraints: [],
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
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({
          authenticated: true,
          dogfood: false,
          oauth_configured: true,
          user: { login: 'owner', github_user_id: 1 },
        });
      }
      if (url.includes('/api/dev/bootstrap')) return json({}, 404);
      if (url.endsWith('/api/ui/admin/projects') && !url.includes('/projects/')) {
        return json({
          projects: [{ project_id: 'prj_demo', name: 'Demo', role: 'owner' }],
          pending_invites: [],
        });
      }
      if (url.endsWith('/api/ui/admin/projects/prj_intentmeans/console')) {
        return json({ ...consoleState, project: { id: 'prj_intentmeans', name: 'IntentMeans' } });
      }
      if (url.includes('/api/ui/admin/projects/prj_demo/members')) {
        return json({
          project_id: 'prj_demo',
          viewer_role: 'owner',
          members: [
            {
              principal_id: 'own_1',
              project_id: 'prj_demo',
              role: 'owner',
              github_user_id: 1,
              github_login: 'owner',
              frozen_at: null,
              revoked_at: null,
              status: 'active',
            },
          ],
        });
      }
      if (url.includes('/api/ui/admin/projects/prj_demo/tokens')) {
        return json({ project_id: 'prj_demo', viewer_role: 'owner', tokens: [] });
      }
      if (url.includes('/api/ui/admin/projects/prj_demo')) {
        return json({ project_id: 'prj_demo', name: 'Demo', role: 'owner' });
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

function currentLinks() {
  const nav = screen.getByRole('navigation', { name: 'Admin screens' });
  return within(nav)
    .getAllByRole('link')
    .filter((link) => link.getAttribute('aria-current') === 'page');
}

describe('current section navigation', () => {
  it('marks only State map on a member deep link and after Back', async () => {
    const user = userEvent.setup();
    openAdmin('/map/?project=prj_intentmeans');

    const expectMap = async () => {
      await screen.findByText('Demo purpose');
      expect(document.title).toBe('IntentMeans · State map');
      expect(window.location.search).toBe('?project=prj_intentmeans');
      expect(currentLinks()).toEqual([screen.getByRole('link', { name: 'State map' })]);
    };
    await expectMap();

    const brand = screen.getByRole('link', { name: 'Brand' });
    await user.click(brand);
    await waitFor(() => expect(currentLinks()).toEqual([brand]));

    act(() => window.history.back());
    await expectMap();
  });

  it('marks no link on an unknown path', async () => {
    openAdmin('/unknown/');
    await screen.findByRole('navigation', { name: 'Admin screens' });
    expect(currentLinks()).toEqual([]);
  });

  it('marks Admin as the only current link on a project detail route', async () => {
    openAdmin('/admin/projects/prj_demo');

    const nav = await screen.findByRole('navigation', { name: 'Admin screens' });
    const admin = within(nav).getByRole('link', { name: 'Admin' });

    expect(admin).toHaveAttribute('aria-current', 'page');
    expect(currentLinks()).toEqual([admin]);
  });

  it('marks Admin as the only current link on /admin', async () => {
    openAdmin('/admin');

    const nav = await screen.findByRole('navigation', { name: 'Admin screens' });
    const admin = within(nav).getByRole('link', { name: 'Admin' });

    expect(admin).toHaveAttribute('aria-current', 'page');
    expect(currentLinks()).toEqual([admin]);
  });

  it('marks Confirm as the only current link on /closer/confirm', async () => {
    openAdmin('/closer/confirm');

    const nav = await screen.findByRole('navigation', { name: 'Admin screens' });
    const confirm = within(nav).getByRole('link', { name: 'Confirm' });

    expect(confirm).toHaveAttribute('aria-current', 'page');
    expect(currentLinks()).toEqual([confirm]);
  });
});
