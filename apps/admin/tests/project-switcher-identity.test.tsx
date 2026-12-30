import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const sameNameProjects = [
  { project_id: 'prj_alpha', name: 'Acme', role: 'owner' },
  { project_id: 'prj_beta', name: 'Acme', role: 'owner' },
];

function installFetch() {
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
        return json({ projects: sameNameProjects, pending_invites: [] });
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
}

describe('project switcher identity', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    installFetch();
  });

  it('gives same-name same-role projects distinct accessible option names on /admin and switches by project ID', async () => {
    const user = userEvent.setup();
    openAdmin('/admin');

    const switcher = await screen.findByLabelText('Project switcher');
    const alpha = await within(switcher).findByRole('option', {
      name: 'Acme (owner) — prj_alpha',
    });
    const beta = within(switcher).getByRole('option', {
      name: 'Acme (owner) — prj_beta',
    });
    const options = within(switcher).getAllByRole('option');
    // placeholder + 2 projects
    expect(options).toHaveLength(3);

    expect(alpha).toHaveValue('prj_alpha');
    expect(beta).toHaveValue('prj_beta');
    expect(alpha).not.toBe(beta);

    await user.selectOptions(switcher, beta);
    expect(window.location.pathname).toBe('/admin/projects/prj_beta');

    // After navigation the project detail page renders; its switcher should also be distinct.
    const detailSwitcher = await screen.findByLabelText('Project switcher');
    const detailAlpha = await within(detailSwitcher).findByRole('option', {
      name: 'Acme (owner) — prj_alpha',
    });
    const detailBeta = within(detailSwitcher).getByRole('option', {
      name: 'Acme (owner) — prj_beta',
    });
    expect(detailSwitcher).toHaveValue('prj_beta');
    expect(detailAlpha).toHaveValue('prj_alpha');
    expect(detailBeta).toHaveValue('prj_beta');

    await user.selectOptions(detailSwitcher, detailAlpha);
    expect(window.location.pathname).toBe('/admin/projects/prj_alpha');
    const switchedDetail = await screen.findByLabelText('Project switcher');
    expect(switchedDetail).toHaveValue('prj_alpha');
  });

  it('keeps encoded routing for project IDs selected from the switcher', async () => {
    const user = userEvent.setup();
    // Use an ID that needs encoding to prove routing preserves encoding.
    vi.restoreAllMocks();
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
          return json({
            projects: [
              { project_id: 'prj/a', name: 'Acme', role: 'owner' },
              { project_id: 'prj/b', name: 'Acme', role: 'owner' },
            ],
            pending_invites: [],
          });
        }
        const membersMatch = url.match(/\/api\/ui\/admin\/projects\/([^/]+)\/members$/);
        if (membersMatch && method === 'GET') {
          const projectId = decodeURIComponent(membersMatch[1] ?? '');
          return json({ project_id: projectId, viewer_role: 'owner', members: [] });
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

    openAdmin('/admin');
    const switcher = await screen.findByLabelText('Project switcher');
    const option = await within(switcher).findByRole('option', { name: 'Acme (owner) — prj/a' });
    expect(option).toHaveValue('prj/a');
    await user.selectOptions(switcher, option);
    // encodeURIComponent('prj/a') => 'prj%2Fa'
    expect(window.location.pathname).toBe('/admin/projects/prj%2Fa');

    const detailSwitcher = await screen.findByLabelText('Project switcher');
    expect(detailSwitcher).toHaveValue('prj/a');
  });
});
