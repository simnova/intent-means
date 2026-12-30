import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const demoProject = { project_id: 'prj_demo', name: 'Demo', role: 'owner' };

describe('AdminPage signed-in identity', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the real login and github_user_id when the session includes user identity', async () => {
    let projectsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({
            authenticated: true,
            dogfood: false,
            oauth_configured: true,
            user: { login: 'octocat', github_user_id: 42 },
          });
        }
        if (url.includes('/api/dev/bootstrap')) return json({}, 404);
        if (url.endsWith('/api/ui/admin/projects')) {
          projectsCalls += 1;
          return json({ projects: [demoProject], pending_invites: [] });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin');

    expect(await screen.findByTestId('admin-user-login')).toHaveTextContent('octocat');
    expect(screen.getByText('(github_user_id 42)')).toBeInTheDocument();
    expect(screen.queryByText('GitHub user')).not.toBeInTheDocument();

    // Project loading still works.
    expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(projectsCalls).toBeGreaterThanOrEqual(1);

    // Sign-out access is preserved.
    expect(screen.getByTestId('admin-sign-out')).toBeEnabled();
  });

  it('shows a GitHub user fallback and omits the id annotation when the session omits user identity', async () => {
    let projectsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({
            authenticated: true,
            dogfood: false,
            oauth_configured: true,
          });
        }
        if (url.includes('/api/dev/bootstrap')) return json({}, 404);
        if (url.endsWith('/api/ui/admin/projects')) {
          projectsCalls += 1;
          return json({ projects: [demoProject], pending_invites: [] });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin');

    expect(await screen.findByTestId('admin-user-login')).toHaveTextContent('GitHub user');
    expect(screen.queryByText(/github_user_id/)).not.toBeInTheDocument();

    // Project loading still works.
    expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(projectsCalls).toBeGreaterThanOrEqual(1);

    // Sign-out access is preserved.
    expect(screen.getByTestId('admin-sign-out')).toBeEnabled();
  });
});
