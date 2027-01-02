import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(
  opts: {
    failMembersOnce?: boolean;
    failOnce?: string[];
    viewerRole?: string;
    ownerOnlyForbidden?: boolean;
  } = {},
) {
  const state = {
    gets: { members: 0, projects: 0, tokens: 0, invites: 0 },
    writes: [] as string[],
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') state.writes.push(`${method} ${url}`);

      if (url.includes('/api/ui/session')) {
        return json({
          authenticated: true,
          dogfood: false,
          oauth_configured: true,
          user: { login: 'owner', github_user_id: 1 },
        });
      }
      if (url.includes('/api/dev/bootstrap')) return json({}, 404);

      if (method === 'GET' && url.endsWith('/api/ui/admin/projects')) {
        state.gets.projects += 1;
        return json({
          projects: [{ project_id: 'prj_demo', name: 'Demo', role: 'owner' }],
          pending_invites: [],
        });
      }

      const inventoryMatch = url.match(
        /^\/api\/ui\/admin\/projects\/([^/]+)\/(members|tokens|invites)$/,
      );
      if (inventoryMatch && method === 'GET') {
        const projectId = decodeURIComponent(inventoryMatch[1] ?? '');
        const kind = inventoryMatch[2] ?? '';
        const viewerRole = opts.viewerRole ?? 'owner';
        if (kind === 'members') {
          state.gets.members += 1;
          if (opts.failMembersOnce && state.gets.members === 1) {
            return json({ message: 'members boom' }, 500);
          }
          return json({
            project_id: projectId,
            viewer_role: viewerRole,
            members: [
              {
                principal_id: 'own_1',
                project_id: projectId,
                role: viewerRole,
                github_user_id: 1,
                github_login: 'owner',
                frozen_at: null,
                revoked_at: null,
                status: 'active',
              },
            ],
          });
        }
        if (kind === 'tokens') {
          state.gets.tokens += 1;
          if (opts.failOnce?.includes(kind) && state.gets.tokens === 1) {
            return json({ message: 'tokens unavailable' }, 500);
          }
          if (opts.ownerOnlyForbidden) {
            return json({ message: 'Owner role required for tokens' }, 403);
          }
          return json({
            project_id: projectId,
            viewer_role: viewerRole,
            tokens: [
              {
                project_id: projectId,
                id: 'inventory-row',
                principal_id: 'other',
                principal_role: 'owner',
                status: 'active',
              },
            ],
          });
        }
        state.gets.invites += 1;
        if (opts.failOnce?.includes(kind) && state.gets.invites === 1) {
          return json({ message: 'invites unavailable' }, 500);
        }
        if (opts.ownerOnlyForbidden) {
          return json({ message: 'Owner role required for invites' }, 403);
        }
        return json({
          project_id: projectId,
          invites: [{ project_id: projectId, id: 'invite-row', role: 'worker', status: 'pending' }],
        });
      }

      return json({}, 404);
    }),
  );

  return state;
}

describe('project page load retry', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('initial members GET failure offers a read-only RETRY that re-runs the GETs and clears the error with no POST', async () => {
    const state = installFetch({ failMembersOnce: true });
    const user = userEvent.setup();

    openAdmin('/admin/projects/prj_demo');

    const error = await screen.findByTestId('admin-project-error');
    expect(error).toHaveTextContent('members boom');
    expect(error).toHaveTextContent(
      'RETRY re-reads the members, tokens, invites, and project list.',
    );
    const retry = screen.getByTestId('admin-project-retry');
    expect(retry).toHaveTextContent('RETRY');
    expect(retry).toBeEnabled();
    // The members failure stops load() before the tokens/invites reads.
    expect(state.gets).toEqual({ members: 1, projects: 1, tokens: 0, invites: 0 });
    expect(state.writes).toEqual([]);

    await user.click(retry);

    await waitFor(() => {
      expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
    });
    expect(await screen.findByText('own_1')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-project-retry')).not.toBeInTheDocument();
    expect(state.gets).toEqual({ members: 2, projects: 2, tokens: 1, invites: 1 });
    expect(state.writes).toEqual([]);
  });

  it.each([['tokens'], ['invites'], ['tokens', 'invites']].map((failOnce) => ({ failOnce })))(
    'offers one read-only owner retry after $failOnce fails',
    async ({ failOnce }) => {
      const state = installFetch({ failOnce });
      const user = userEvent.setup();
      openAdmin('/admin/projects/prj_demo');

      const retry = await screen.findByRole('button', { name: 'RETRY' });
      expect(screen.getByText('own_1')).toBeInTheDocument();
      const rows = { tokens: 'inventory-row', invites: 'invite-row' };
      for (const [kind, row] of Object.entries(rows)) {
        expect(
          screen.getByText(failOnce.includes(kind) ? `${kind} unavailable` : row),
        ).toBeInTheDocument();
      }

      await user.click(retry);
      for (const row of Object.values(rows)) {
        expect(await screen.findByText(row)).toBeInTheDocument();
      }
      expect(screen.queryByText(/(tokens|invites) unavailable/)).not.toBeInTheDocument();
      expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'RETRY' })).not.toBeInTheDocument();
      expect(state.gets).toEqual({ members: 2, projects: 2, tokens: 2, invites: 2 });
      expect(state.writes).toEqual([]);
    },
  );

  it('offers no retry on the non-owner 403 tokens/invites messages', async () => {
    const state = installFetch({ viewerRole: 'worker', ownerOnlyForbidden: true });

    openAdmin('/admin/projects/prj_demo');

    expect(await screen.findByText('own_1')).toBeInTheDocument();
    const tokensMessage = await screen.findByTestId('tokens-owner-only');
    expect(tokensMessage).toHaveTextContent('Owner role required for tokens');
    expect(within(tokensMessage).queryByRole('button')).not.toBeInTheDocument();

    const invitesMessage = await screen.findByTestId('invites-owner-only');
    expect(invitesMessage).toHaveTextContent('Owner role required for invites');
    expect(within(invitesMessage).queryByRole('button')).not.toBeInTheDocument();

    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-project-retry')).not.toBeInTheDocument();
    expect(state.writes).toEqual([]);
  });
});
