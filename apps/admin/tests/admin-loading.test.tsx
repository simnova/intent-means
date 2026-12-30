import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderAdminPage() {
  return openAdmin('/admin');
}

const demoProject = { project_id: 'prj_demo', name: 'Demo', role: 'owner' };
const pendingInvite = {
  id: 'inv_1',
  project_id: 'prj_demo',
  project_name: 'Demo',
  github_login: 'owner',
  github_user_id: 1,
  role: 'owner',
  invited_by: 'own_1',
  created_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-01-15T00:00:00Z',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

  it('keeps loaded projects visible and drops the resolved invite when a refresh fails', async () => {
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
    expect(screen.getByTestId('admin-error')).toHaveTextContent(/decision succeeded/);
    expect(screen.getByTestId('admin-error')).toHaveTextContent(/could not be refreshed/);
    expect(screen.getByTestId('admin-retry')).toBeInTheDocument();
    expect(screen.getByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    // The write succeeded, so the resolved invite must not stay actionable.
    expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('accept-invite-inv_1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('decline-invite-inv_1')).not.toBeInTheDocument();
    expect(screen.getByText('No pending invites.')).toBeInTheDocument();
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-switcher')).toBeEnabled();
  });

  it('keeps the second invite locked when the first decision finishes', async () => {
    const user = userEvent.setup();
    const session = stubSessionAndBootstrap();
    const first = deferred<Response>();
    const second = deferred<Response>();
    const decisions: string[] = [];
    const invite2 = { ...pendingInvite, id: 'inv_2' };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        decisions.push(new URL(url, window.location.href).pathname);
        return url.includes('/inv_1/') ? first.promise : second.promise;
      }
      if (url.endsWith('/api/ui/admin/projects')) {
        return json({
          projects: [demoProject],
          pending_invites: decisions.length ? [invite2] : [pendingInvite, invite2],
        });
      }
      return session(url) ?? json({}, 404);
    });

    renderAdminPage();
    await user.click(await screen.findByTestId('accept-invite-inv_1'));
    await user.click(screen.getByTestId('decline-invite-inv_2'));
    expect(screen.getByTestId('accept-invite-inv_1')).toBeDisabled();
    first.resolve(json({}));
    await waitFor(() => expect(screen.queryByTestId('pending-invite-inv_1')).toBeNull());
    for (const action of ['accept', 'decline']) {
      const button = screen.getByTestId(`${action}-invite-inv_2`);
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(decisions).toEqual([
      '/api/ui/admin/invites/inv_1/accept',
      '/api/ui/admin/invites/inv_2/decline',
    ]);
    second.resolve(json({ message: 'try again' }, 500));
    await waitFor(() => expect(screen.getByTestId('decline-invite-inv_2')).toBeEnabled());
  });

  it.each(['accept', 'decline'] as const)(
    'guards %s by invite id: delayed response blocks repeated/opposite clicks, rejection re-enables retry, success refreshes',
    async (action) => {
      const user = userEvent.setup();
      const sessionOrBootstrap = stubSessionAndBootstrap();
      const opposite = action === 'accept' ? 'decline' : 'accept';
      let actionCalls = 0;
      let oppositeCalls = 0;
      let projectsCalls = 0;
      const firstDecision = deferred<Response>();
      const refresh = deferred<Response>();

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const sessionResponse = sessionOrBootstrap(url);
          if (sessionResponse) return sessionResponse;
          if (url.includes(`/api/ui/admin/invites/inv_1/${action}`) && init?.method === 'POST') {
            actionCalls += 1;
            if (actionCalls === 1) return firstDecision.promise;
            return json({});
          }
          if (url.includes(`/api/ui/admin/invites/inv_1/${opposite}`) && init?.method === 'POST') {
            oppositeCalls += 1;
            return json({});
          }
          if (url.endsWith('/api/ui/admin/projects')) {
            projectsCalls += 1;
            if (projectsCalls === 1) {
              return json({
                projects: [demoProject],
                pending_invites: [pendingInvite, { ...pendingInvite, id: 'inv_2' }],
              });
            }
            return refresh.promise;
          }
          return json({}, 404);
        }),
      );

      renderAdminPage();

      const actionButton = await screen.findByTestId(`${action}-invite-inv_1`);
      const oppositeButton = screen.getByTestId(`${opposite}-invite-inv_1`);

      await user.click(actionButton);

      // Only this invite's buttons are disabled while the request is in flight.
      expect(actionButton).toBeDisabled();
      expect(oppositeButton).toBeDisabled();
      expect(screen.getByTestId(`accept-invite-inv_2`)).toBeEnabled();
      expect(screen.getByTestId(`decline-invite-inv_2`)).toBeEnabled();

      // Repeated or opposite clicks send no second decision.
      fireEvent.click(actionButton);
      fireEvent.click(oppositeButton);
      expect(actionCalls).toBe(1);
      expect(oppositeCalls).toBe(0);

      // Rejection shows error and re-enables retry for that invite.
      firstDecision.resolve(json({ message: 'nope' }, 500));
      expect(await screen.findByTestId('admin-error')).toHaveTextContent('nope');
      await waitFor(() => {
        expect(screen.getByTestId(`${action}-invite-inv_1`)).toBeEnabled();
        expect(screen.getByTestId(`${opposite}-invite-inv_1`)).toBeEnabled();
      });

      // Retry succeeds: the resolved row is removed as soon as the write lands,
      // so no actionable button for it remains while the refresh is pending.
      await user.click(screen.getByTestId(`${action}-invite-inv_1`));
      await waitFor(() => {
        expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
      });
      expect(screen.queryByTestId(`${action}-invite-inv_1`)).not.toBeInTheDocument();
      expect(screen.queryByTestId(`${opposite}-invite-inv_1`)).not.toBeInTheDocument();
      expect(actionCalls).toBe(2);
      expect(screen.getByTestId('accept-invite-inv_2')).toBeEnabled();

      refresh.resolve(json({ projects: [demoProject], pending_invites: [] }));

      await waitFor(() => {
        expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
      });
      expect(screen.getByText('No pending invites.')).toBeInTheDocument();
      expect(projectsCalls).toBe(2);
    },
  );
});
