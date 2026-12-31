import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('project viewer access', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows 403 inventory errors for a non-owner without hiding members or exposing owner controls', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);

        if (url.includes('/api/ui/session')) {
          return json({
            authenticated: true,
            dogfood: false,
            oauth_configured: true,
            user: { login: 'viewer', github_user_id: 7 },
          });
        }
        if (url.includes('/api/dev/bootstrap')) return json({}, 404);
        if (url.endsWith('/api/ui/admin/projects')) {
          return json({
            projects: [{ project_id: 'prj_demo', name: 'Demo', role: 'worker' }],
            pending_invites: [],
          });
        }
        if (url.endsWith('/projects/prj_demo/members')) {
          return json({
            project_id: 'prj_demo',
            viewer_role: 'worker',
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
        if (url.endsWith('/projects/prj_demo/tokens')) {
          return json({ message: 'forbidden: owner role required to list project tokens' }, 403);
        }
        if (url.endsWith('/projects/prj_demo/invites')) {
          return json({ message: 'forbidden: owner role required to list project invites' }, 403);
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');

    // Member remains visible.
    expect(await screen.findByText('own_1')).toBeInTheDocument();
    expect(screen.getByTestId('members-table')).toBeInTheDocument();

    // Distinct 403 messages are visible.
    const tokensError = await screen.findByTestId('tokens-owner-only');
    const invitesError = await screen.findByTestId('invites-owner-only');
    expect(tokensError).toHaveTextContent('forbidden: owner role required to list project tokens');
    expect(invitesError).toHaveTextContent(
      'forbidden: owner role required to list project invites',
    );
    expect(tokensError.textContent).not.toBe(invitesError.textContent);

    // No misleading empty inventories.
    expect(screen.queryByTestId('tokens-table')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invites-table')).not.toBeInTheDocument();

    // Owner-only controls are absent.
    expect(screen.queryByTestId('issue-token-principal')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issue-token-submit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invite-login')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invite-role')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invite-submit')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /REVOKE member/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /REVOKE token/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /REVOKE invite/i })).not.toBeInTheDocument();
  });

  it('shows owner controls when token and invite inventories load successfully', async () => {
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
        if (url.endsWith('/api/ui/admin/projects')) {
          return json({
            projects: [{ project_id: 'prj_demo', name: 'Demo', role: 'owner' }],
            pending_invites: [],
          });
        }
        if (url.endsWith('/projects/prj_demo/members')) {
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
        if (url.endsWith('/projects/prj_demo/tokens')) {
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
        if (url.endsWith('/projects/prj_demo/invites')) {
          return json({
            project_id: 'prj_demo',
            invites: [
              {
                id: 'inv_1',
                project_id: 'prj_demo',
                github_login: 'alice',
                github_user_id: 42,
                role: 'worker',
                status: 'pending',
                expires_at: '2027-01-01T00:00:00Z',
                closer_scope: null,
              },
            ],
          });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');

    // Active rows are visible.
    expect(await screen.findByText('own_1')).toBeInTheDocument();
    expect(screen.getByText('tok_1')).toBeInTheDocument();
    expect(screen.getByText('inv_1')).toBeInTheDocument();
    expect(screen.getByTestId('members-table')).toBeInTheDocument();
    expect(screen.getByTestId('tokens-table')).toBeInTheDocument();
    expect(screen.getByTestId('invites-table')).toBeInTheDocument();

    // Owner controls are discoverable.
    expect(screen.getByTestId('issue-token-principal')).toBeInTheDocument();
    expect(screen.getByTestId('issue-token-submit')).toBeInTheDocument();
    expect(screen.getByTestId('invite-login')).toBeInTheDocument();
    expect(screen.getByTestId('invite-role')).toBeInTheDocument();
    expect(screen.getByTestId('invite-submit')).toBeInTheDocument();
    // Sole owner cannot be revoked: explanation is shown instead of a REVOKE button.
    expect(screen.getByTestId('revoke-member-blocked-own_1')).toHaveTextContent(
      'Another owner required',
    );
    expect(screen.queryByTestId('revoke-member-own_1')).not.toBeInTheDocument();
    expect(screen.getByTestId('revoke-token-tok_1')).toBeInTheDocument();
    expect(screen.getByTestId('revoke-invite-inv_1')).toBeInTheDocument();

    // No 403 inventory errors.
    expect(screen.queryByTestId('tokens-owner-only')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invites-owner-only')).not.toBeInTheDocument();
    expect(screen.queryByTestId('owner-only-message')).not.toBeInTheDocument();
  });
});
