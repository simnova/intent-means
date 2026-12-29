import { App } from '@intentmeans/admin';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderAdminPage() {
  return render(
    <MemoryRouter initialEntries={['/admin']}>
      <App />
    </MemoryRouter>,
  );
}

const demoProject = { project_id: 'prj_demo', name: 'Demo', role: 'owner' };

function stubSessionAndBootstrap() {
  return (url: string) => {
    if (url.includes('/api/ui/session')) {
      return json({
        authenticated: true,
        dogfood: false,
        oauth_configured: true,
        user: { login: 'owner', github_user_id: 1 },
      });
    }
    if (url.includes('/api/dev/bootstrap')) return json({}, 404);
    return null;
  };
}

describe('AdminPage loading states', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows only the loading message while the first load is pending', async () => {
    const sessionOrBootstrap = stubSessionAndBootstrap();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const sessionResponse = sessionOrBootstrap(url);
        if (sessionResponse) return sessionResponse;
        if (url.endsWith('/api/ui/admin/projects')) {
          return new Promise<Response>(() => {});
        }
        return json({}, 404);
      }),
    );

    renderAdminPage();

    expect(await screen.findByTestId('admin-loading')).toHaveTextContent('Loading…');
    expect(screen.queryByText('No pending invites.')).not.toBeInTheDocument();
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toBeDisabled();
  });

  it('shows the error with a Retry button and no empty states when the first load fails', async () => {
    const sessionOrBootstrap = stubSessionAndBootstrap();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const sessionResponse = sessionOrBootstrap(url);
        if (sessionResponse) return sessionResponse;
        if (url.endsWith('/api/ui/admin/projects')) {
          return json({ message: 'boom' }, 500);
        }
        return json({}, 404);
      }),
    );

    renderAdminPage();

    expect(await screen.findByTestId('admin-error')).toHaveTextContent('boom');
    expect(screen.getByTestId('admin-retry')).toHaveTextContent('RETRY');
    expect(screen.queryByText('No pending invites.')).not.toBeInTheDocument();
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-loading')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toBeDisabled();
  });

  it('reloads via Retry and shows the loaded data after a successful retry', async () => {
    const user = userEvent.setup();
    const sessionOrBootstrap = stubSessionAndBootstrap();
    let projectsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const sessionResponse = sessionOrBootstrap(url);
        if (sessionResponse) return sessionResponse;
        if (url.endsWith('/api/ui/admin/projects')) {
          projectsCalls += 1;
          if (projectsCalls === 1) return json({ message: 'boom' }, 500);
          return json({ projects: [demoProject], pending_invites: [] });
        }
        return json({}, 404);
      }),
    );

    renderAdminPage();

    await screen.findByTestId('admin-error');
    await user.click(screen.getByTestId('admin-retry'));

    expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument();
    expect(screen.getByText('No pending invites.')).toBeInTheDocument();
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toBeEnabled();
    expect(projectsCalls).toBeGreaterThanOrEqual(2);
  });

  it('shows both empty messages after a successful empty response', async () => {
    const sessionOrBootstrap = stubSessionAndBootstrap();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const sessionResponse = sessionOrBootstrap(url);
        if (sessionResponse) return sessionResponse;
        if (url.endsWith('/api/ui/admin/projects')) {
          return json({ projects: [], pending_invites: [] });
        }
        return json({}, 404);
      }),
    );

    renderAdminPage();

    expect(await screen.findByText('No pending invites.')).toBeInTheDocument();
    expect(screen.getByText('No active project memberships.')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-loading')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toBeEnabled();
  });

  it('keeps loaded rows visible with the error when a refresh fails', async () => {
    const user = userEvent.setup();
    const sessionOrBootstrap = stubSessionAndBootstrap();
    let projectsCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const sessionResponse = sessionOrBootstrap(url);
        if (sessionResponse) return sessionResponse;
        if (url.includes('/api/ui/admin/invites/') && url.includes('/accept')) {
          return json({});
        }
        if (url.endsWith('/api/ui/admin/projects')) {
          projectsCalls += 1;
          if (projectsCalls === 1) {
            return json({
              projects: [demoProject],
              pending_invites: [
                {
                  id: 'inv_1',
                  project_id: 'prj_demo',
                  project_name: 'Demo',
                  github_login: 'owner',
                  github_user_id: 1,
                  role: 'owner',
                  invited_by: 'own_1',
                  created_at: '2026-01-01T00:00:00Z',
                  expires_at: '2026-01-15T00:00:00Z',
                },
              ],
            });
          }
          return json({ message: 'refresh failed' }, 500);
        }
        return json({}, 404);
      }),
    );

    renderAdminPage();

    expect(await screen.findByTestId('project-link-prj_demo')).toBeInTheDocument();
    expect(screen.getByTestId('pending-invite-inv_1')).toBeInTheDocument();

    await user.click(screen.getByTestId('accept-invite-inv_1'));

    expect(await screen.findByTestId('admin-error')).toHaveTextContent('refresh failed');
    expect(screen.getByTestId('admin-retry')).toBeInTheDocument();
    expect(screen.getByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(screen.getByTestId('pending-invite-inv_1')).toBeInTheDocument();
    expect(screen.queryByText('No pending invites.')).not.toBeInTheDocument();
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toBeEnabled();
  });
});
