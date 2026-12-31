import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const invite1 = {
  id: 'inv_1',
  project_id: 'prj_demo',
  project_name: 'Demo',
  github_login: 'owner',
  github_user_id: 1,
  role: 'worker',
  invited_by: 'own_1',
  created_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-01-15T00:00:00Z',
};
const invite2 = {
  ...invite1,
  id: 'inv_2',
  project_id: 'prj_other',
  project_name: 'Other',
};
const demoProject = { project_id: 'prj_demo', name: 'Demo', role: 'worker' };

type Action = 'accept' | 'decline';

/**
 * Fake server state:
 * - initial GET returns no projects and both pending invites;
 * - a successful POST removes inv_1 from pending (and, for accept, adds the
 *   Demo membership); it is counted so tests can prove writes are not repeated;
 * - optionally the first GET after a decision fails ('refresh failed'), and
 * - optionally the first POST fails ('decision failed').
 */
function installFetch(
  action: Action,
  opts: { failRefreshOnce?: boolean; failWriteOnce?: boolean },
) {
  const state = {
    projects: [] as (typeof demoProject)[],
    pending: [invite1, invite2],
    writes: 0,
    projectGets: 0,
    // Armed by the first write, so the initial load succeeds.
    failRefreshOnce: false,
    failWriteOnce: opts.failWriteOnce ?? false,
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/api/ui/session')) {
        return json({
          authenticated: true,
          dogfood: false,
          oauth_configured: true,
          user: { login: 'owner', github_user_id: 1 },
        });
      }
      if (url.includes('/api/dev/bootstrap')) return json({}, 404);
      if (url.endsWith('/api/ui/admin/projects') && method === 'GET') {
        state.projectGets += 1;
        if (state.failRefreshOnce) {
          state.failRefreshOnce = false;
          return json({ message: 'refresh failed' }, 500);
        }
        return json({
          projects: state.projects,
          pending_invites: state.pending,
        });
      }
      if (url.includes(`/api/ui/admin/invites/inv_1/${action}`) && method === 'POST') {
        state.writes += 1;
        if (opts.failRefreshOnce) state.failRefreshOnce = true;
        if (!state.pending.includes(invite1)) return json({ message: 'invite expired' }, 409);
        if (state.failWriteOnce) {
          state.failWriteOnce = false;
          return json({ message: 'decision failed' }, 500);
        }
        state.pending = state.pending.filter((inv) => inv.id !== 'inv_1');
        if (action === 'accept') state.projects = [demoProject];
        return json({});
      }
      return json({}, 404);
    }),
  );
  return state;
}

describe('personal invite decision with a failed refresh', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['accept', 'decline'] as const)(
    '%s: removes the resolved row, explains the saved decision, and RETRY refreshes without repeating the write',
    async (action) => {
      const user = userEvent.setup();
      const state = installFetch(action, { failRefreshOnce: true });

      openAdmin('/admin');
      expect(await screen.findByTestId('pending-invite-inv_1')).toBeInTheDocument();
      expect(screen.getByTestId('pending-invite-inv_2')).toBeInTheDocument();

      await user.click(screen.getByTestId(`${action}-invite-inv_1`));

      // Decision succeeded but refresh failed: row is gone (not actionable),
      // unrelated invite preserved and enabled, error explains both facts.
      const error = await screen.findByTestId('admin-error');
      expect(error).toHaveTextContent(/decision succeeded/);
      expect(error).toHaveTextContent(/could not be refreshed/);
      expect(error).toHaveTextContent('refresh failed');
      expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
      expect(screen.queryByTestId(`${action}-invite-inv_1`)).not.toBeInTheDocument();
      expect(screen.getByTestId('pending-invite-inv_2')).toBeInTheDocument();
      expect(screen.getByTestId(`accept-invite-inv_2`)).toBeEnabled();
      expect(screen.getByTestId(`decline-invite-inv_2`)).toBeEnabled();
      if (action === 'accept') {
        // A saved first-membership acceptance means inventory is stale; do not
        // claim "no memberships" while refresh failed or is still pending.
        expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
      } else {
        expect(screen.getByText('No active project memberships.')).toBeInTheDocument();
      }
      expect(state.writes).toBe(1);
      expect(screen.getByTestId('admin-retry')).toBeInTheDocument();

      const getsBeforeRetry = state.projectGets;
      await user.click(screen.getByTestId('admin-retry'));

      // RETRY only refreshes inventory: no second write, updated memberships.
      await waitFor(() => {
        expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument();
      });
      expect(state.writes).toBe(1);
      expect(state.projectGets).toBe(getsBeforeRetry + 1);
      expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
      expect(screen.getByTestId('pending-invite-inv_2')).toBeInTheDocument();
      if (action === 'accept') {
        expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
        expect(screen.getByTestId('project-link-prj_demo')).toHaveTextContent('worker');
      } else {
        expect(screen.queryByTestId('project-link-prj_demo')).not.toBeInTheDocument();
        expect(screen.getByText('No active project memberships.')).toBeInTheDocument();
      }
    },
  );

  it.each(['accept', 'decline'] as const)(
    '%s: a failed write leaves the invite actionable and retrying the decision recovers',
    async (action) => {
      const user = userEvent.setup();
      const state = installFetch(action, { failWriteOnce: true });

      openAdmin('/admin');
      await screen.findByTestId('pending-invite-inv_1');
      const initialReads = state.projectGets;

      await user.click(screen.getByTestId(`${action}-invite-inv_1`));

      expect(await screen.findByTestId('admin-error')).toHaveTextContent('decision failed');
      expect(screen.getByTestId('admin-error')).not.toHaveTextContent(/decision succeeded/);
      expect(screen.getByTestId('pending-invite-inv_1')).toBeInTheDocument();
      expect(screen.getByTestId(`accept-invite-inv_1`)).toBeEnabled();
      expect(screen.getByTestId(`decline-invite-inv_1`)).toBeEnabled();
      expect(state.writes).toBe(1);

      expect(state.projectGets).toBe(initialReads + 1);

      // The same invite can be decided again; this time it succeeds and refreshes.
      await user.click(screen.getByTestId(`${action}-invite-inv_1`));

      await waitFor(() => {
        expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
      });
      expect(state.writes).toBe(2);
      expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('pending-invite-inv_2')).toBeInTheDocument();
      if (action === 'accept') {
        expect(await screen.findByTestId('project-link-prj_demo')).toBeInTheDocument();
      }
    },
  );

  it.each(['accept', 'decline'] as const)(
    '%s: reconciles an expired invite and preserves the rejection',
    async (action) => {
      const user = userEvent.setup();
      const state = installFetch(action, {});
      openAdmin('/admin');
      const button = await screen.findByTestId(`${action}-invite-inv_1`);
      state.pending = [invite2];

      await user.click(button);

      await waitFor(() => expect(button).not.toBeInTheDocument());
      expect(screen.getByTestId('admin-error')).toHaveTextContent('invite expired');
      expect(screen.getByTestId('accept-invite-inv_2')).toBeEnabled();
      expect(state.writes).toBe(1);
    },
  );

  it('offers an inventory-only retry when both decision and refresh fail', async () => {
    const user = userEvent.setup();
    const state = installFetch('accept', { failRefreshOnce: true });
    openAdmin('/admin');
    const button = await screen.findByTestId('accept-invite-inv_1');
    state.pending = [invite2];

    await user.click(button);
    const error = await screen.findByTestId('admin-error');
    await waitFor(() => expect(error).toHaveTextContent('refresh failed'));
    expect(error).toHaveTextContent('invite expired');
    expect(state.writes).toBe(1);

    await user.click(screen.getByTestId('admin-retry'));
    await waitFor(() => expect(button).not.toBeInTheDocument());
    expect(state.writes).toBe(1);
  });

  it('accept: suppresses the false empty-memberships claim while refresh is pending, then shows the project after retry', async () => {
    const user = userEvent.setup();
    let resolveRefresh: ((value: Response) => void) | undefined;
    let refreshRequested: (() => void) | undefined;
    const refreshRequestedPromise = new Promise<void>((resolve) => {
      refreshRequested = resolve;
    });
    const state = { writes: 0, projectGets: 0, accepted: false };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/api/ui/session')) {
          return json({
            authenticated: true,
            dogfood: false,
            oauth_configured: true,
            user: { login: 'owner', github_user_id: 1 },
          });
        }
        if (url.includes('/api/dev/bootstrap')) return json({}, 404);
        if (url.endsWith('/api/ui/admin/projects') && method === 'GET') {
          state.projectGets += 1;
          if (state.accepted && state.projectGets === 2) {
            refreshRequested?.();
            return await new Promise<Response>((resolve) => {
              resolveRefresh = resolve;
            });
          }
          if (state.accepted && state.projectGets === 3) {
            return json({ projects: [demoProject], pending_invites: [invite2] });
          }
          return json({ projects: [], pending_invites: [invite1, invite2] });
        }
        if (url.includes('/api/ui/admin/invites/inv_1/accept') && method === 'POST') {
          state.writes += 1;
          state.accepted = true;
          return json({});
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin');
    await screen.findByTestId('pending-invite-inv_1');
    await user.click(screen.getByTestId('accept-invite-inv_1'));

    // While the post-accept refresh is still pending, no false empty claim.
    await refreshRequestedPromise;
    await waitFor(() => {
      expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
    });
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-loading')).toBeInTheDocument();

    // The refresh fails: still no false empty claim, and the saved decision is explained.
    resolveRefresh!(json({ message: 'refresh failed' }, 500));
    const error = await screen.findByTestId('admin-error');
    expect(error).toHaveTextContent(/decision succeeded/);
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
    expect(state.writes).toBe(1);

    // RETRY refreshes inventory only and shows the new project.
    await user.click(screen.getByTestId('admin-retry'));
    expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(state.writes).toBe(1);
    expect(screen.queryByText('No active project memberships.')).not.toBeInTheDocument();
  });
});
