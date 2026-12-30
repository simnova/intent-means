import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// OAuth is configured and no local bootstrap exists, so the dogfood-only
// screens cannot load console state. The session decides which visitor opens them.
function stubNoDogfood(session: unknown) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/ui/session')) return json(session);
    if (url.includes('/api/dev/bootstrap')) return json({}, 404);
    if (url.includes('/api/ui/admin/projects')) {
      return json({
        projects: [{ project_id: 'prj_demo', name: 'Demo', role: 'owner' }],
        pending_invites: [],
      });
    }
    return json({}, 404);
  });
}

const signedInSession = {
  authenticated: true,
  dogfood: false,
  oauth_configured: true,
  user: { login: 'octo', github_user_id: 1 },
};

const signedOutSession = {
  authenticated: false,
  dogfood: false,
  oauth_configured: true,
};

describe('unavailable dogfood screens with OAuth configured', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['/', '/map'])(
    'on %s a signed-in user gets an Admin link for their projects, not another OAuth start',
    async (path) => {
      vi.stubGlobal('fetch', stubNoDogfood(signedInSession));
      openAdmin(path);

      const adminLink = await screen.findByTestId('admin-projects-link');
      expect(adminLink).toHaveAttribute('href', '/admin');
      expect(adminLink).toHaveTextContent('Open Admin');
      expect(screen.getByText(/You are signed in as octo/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /sign in with github/i })).not.toBeInTheDocument();
    },
  );

  it.each(['/', '/map'])(
    'on %s a signed-out user still gets the GitHub sign-in link',
    async (path) => {
      vi.stubGlobal('fetch', stubNoDogfood(signedOutSession));
      openAdmin(path);

      const signIn = await screen.findByRole('link', { name: /sign in with github/i });
      expect(signIn).toHaveAttribute('href', '/api/auth/github');
      expect(screen.queryByTestId('admin-projects-link')).not.toBeInTheDocument();
    },
  );

  it('follows the authenticated link from /map to the Admin project list', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', stubNoDogfood(signedInSession));
    openAdmin('/map');

    await user.click(await screen.findByTestId('admin-projects-link'));

    expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(screen.getByTestId('admin-user-login')).toHaveTextContent('octo');
    expect(screen.queryByTestId('admin-projects-link')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /sign in with github/i })).not.toBeInTheDocument();
  });
});
