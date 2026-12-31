import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('project detail project switcher list failures', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows a scoped switcher error when the project list fails, keeps members usable, retries in place, and recovers without remounting', async () => {
    let projectListShouldFail = true;
    const projects = [
      { project_id: 'prj_alpha', name: 'Acme', role: 'owner' },
      { project_id: 'prj_beta', name: 'Beta', role: 'owner' },
    ];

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
          if (projectListShouldFail) {
            return json({ message: 'project list exploded' }, 500);
          }
          return json({ projects, pending_invites: [] });
        }

        const membersMatch = url.match(/\/api\/ui\/admin\/projects\/([^/]+)\/members$/);
        if (membersMatch && method === 'GET') {
          const projectId = decodeURIComponent(membersMatch[1] ?? '');
          return json({
            project_id: projectId,
            viewer_role: 'owner',
            members: [
              {
                principal_id: 'own_1',
                project_id: projectId,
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

        const tokensMatch = url.match(/\/api\/ui\/admin\/projects\/([^/]+)\/tokens$/);
        if (tokensMatch && method === 'GET') {
          const projectId = decodeURIComponent(tokensMatch[1] ?? '');
          return json({ project_id: projectId, viewer_role: 'owner', tokens: [] });
        }

        const invitesMatch = url.match(/\/api\/ui\/admin\/projects\/([^/]+)\/invites$/);
        if (invitesMatch && method === 'GET') {
          const projectId = decodeURIComponent(invitesMatch[1] ?? '');
          return json({ project_id: projectId, invites: [] });
        }

        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_alpha');

    // Members still load successfully.
    expect(await screen.findByText('own_1')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Project members' })).toBeInTheDocument();

    // Switcher shows a scoped accessible failure and is disabled.
    const switcher = screen.getByTestId('project-switcher');
    const alert = await screen.findByTestId('project-switcher-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('project list exploded');
    expect(switcher).toBeDisabled();
    expect(switcher).toHaveAttribute('aria-describedby', 'project-switcher-error');

    // Existing option label is preserved.
    expect(within(switcher).getByRole('option', { name: 'Select a project…' })).toBeInTheDocument();

    // The page-level project error is not used for this scoped failure.
    expect(screen.queryByTestId('admin-project-error')).toBeNull();

    // A repeated failure stays retryable in place.
    projectListShouldFail = true;
    fireEvent.click(screen.getByTestId('project-switcher-retry'));
    expect(await screen.findByTestId('project-switcher-error')).toHaveTextContent(
      'project list exploded',
    );
    expect(screen.getByTestId('project-switcher')).toBeDisabled();
    expect(screen.getByTestId('project-switcher-retry')).toBeEnabled();
    expect(screen.getByRole('table', { name: 'Project members' })).toBeInTheDocument();
    expect(screen.getByText('own_1')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-project-error')).toBeNull();

    // Successful retry clears the warning and restores the picker without remounting.
    projectListShouldFail = false;
    fireEvent.click(screen.getByTestId('project-switcher-retry'));

    const reloadedSwitcher = screen.getByTestId('project-switcher');
    await waitFor(() => {
      expect(reloadedSwitcher).not.toBeDisabled();
    });
    expect(screen.queryByTestId('project-switcher-error')).toBeNull();
    expect(reloadedSwitcher).not.toHaveAttribute('aria-describedby');

    // Preserved option labels after successful reload.
    expect(
      await within(reloadedSwitcher).findByRole('option', {
        name: 'Acme (owner) — prj_alpha',
      }),
    ).toBeInTheDocument();
    expect(
      within(reloadedSwitcher).getByRole('option', {
        name: 'Beta (owner) — prj_beta',
      }),
    ).toBeInTheDocument();
    expect(reloadedSwitcher).toHaveValue('prj_alpha');
  });

  it('shows no warning for a genuinely empty successful project list', async () => {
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
          return json({ projects: [], pending_invites: [] });
        }

        const membersMatch = url.match(/\/api\/ui\/admin\/projects\/([^/]+)\/members$/);
        if (membersMatch && method === 'GET') {
          const projectId = decodeURIComponent(membersMatch[1] ?? '');
          return json({
            project_id: projectId,
            viewer_role: 'owner',
            members: [
              {
                principal_id: 'own_1',
                project_id: projectId,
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

        const tokensMatch = url.match(/\/api\/ui\/admin\/projects\/([^/]+)\/tokens$/);
        if (tokensMatch && method === 'GET') {
          const projectId = decodeURIComponent(tokensMatch[1] ?? '');
          return json({ project_id: projectId, viewer_role: 'owner', tokens: [] });
        }

        const invitesMatch = url.match(/\/api\/ui\/admin\/projects\/([^/]+)\/invites$/);
        if (invitesMatch && method === 'GET') {
          const projectId = decodeURIComponent(invitesMatch[1] ?? '');
          return json({ project_id: projectId, invites: [] });
        }

        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_alpha');

    expect(await screen.findByText('own_1')).toBeInTheDocument();
    const switcher = screen.getByTestId('project-switcher');
    await waitFor(() => {
      // load finished: members rendered and busy gone; switcher should be enabled
      expect(switcher).not.toBeDisabled();
    });
    expect(screen.queryByTestId('project-switcher-error')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    // Only placeholder option.
    const options = within(switcher).getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('Select a project…');
  });
});
