import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('admin table accessible names', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('names the populated personal pending invites table on /admin', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({
            authenticated: true,
            dogfood: false,
            oauth_configured: true,
            user: { login: 'alice', github_user_id: 2 },
          });
        }
        if (url.includes('/api/dev/bootstrap')) return json({}, 404);
        if (url.endsWith('/api/ui/admin/projects')) {
          return json({
            projects: [],
            pending_invites: [
              {
                id: 'inv_personal_1',
                project_id: 'prj_demo',
                project_name: 'Demo',
                github_login: 'alice',
                github_user_id: 2,
                role: 'worker',
                closer_scope: null,
                invited_by: 'own_1',
                created_at: '2026-01-01T00:00:00Z',
                expires_at: '2026-01-15T00:00:00Z',
                accepted_at: null,
                accepted_principal_id: null,
                revoked_at: null,
                status: 'pending',
              },
            ],
          });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin');

    const table = await screen.findByRole('table', { name: 'Personal pending invites' });
    expect(table).toBeInTheDocument();
    // Populated: the invite row is present.
    expect(screen.getByTestId('pending-invite-inv_personal_1')).toBeInTheDocument();
  });

  it('names the populated project members, tokens, and invites tables on /admin/project', async () => {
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
            projects: [{ project_id: 'prj_demo', name: 'Demo', role: 'owner' }],
            pending_invites: [],
          });
        }
        if (url.endsWith('/members') && method === 'GET') {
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
        if (url.endsWith('/tokens') && method === 'GET') {
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: [
              {
                id: 'tok_1',
                project_id: 'prj_demo',
                principal_id: 'own_1',
                principal_role: 'owner',
                github_login: 'owner',
                github_user_id: 1,
                expires_at: '2027-01-01T00:00:00Z',
                revoked_at: null,
                status: 'active',
              },
            ],
          });
        }
        if (url.endsWith('/invites') && method === 'GET') {
          return json({
            project_id: 'prj_demo',
            invites: [
              {
                id: 'inv_1',
                project_id: 'prj_demo',
                github_login: 'alice',
                github_user_id: 2,
                role: 'worker',
                closer_scope: null,
                invited_by: 'own_1',
                created_at: '2026-01-01T00:00:00Z',
                expires_at: '2026-01-15T00:00:00Z',
                accepted_at: null,
                accepted_principal_id: null,
                revoked_at: null,
                status: 'pending',
              },
            ],
          });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');

    // Wait for data to populate, then query each table by role + unique accessible name.
    await screen.findByText('own_1');
    expect(screen.getByRole('table', { name: 'Project members' })).toBeInTheDocument();

    await screen.findByText('tok_1');
    expect(screen.getByRole('table', { name: 'Project tokens' })).toBeInTheDocument();

    await screen.findByText('inv_1');
    expect(screen.getByRole('table', { name: 'Project invites' })).toBeInTheDocument();
  });
});
