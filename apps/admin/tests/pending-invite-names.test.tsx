import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch() {
  const pendingInvites = [
    {
      id: 'inv_a',
      project_id: 'prj_same',
      project_name: 'Same Project',
      github_login: 'alice',
      github_user_id: 7,
      role: 'worker',
      invited_by: 'own_1',
      created_at: '2026-01-01T00:00:00Z',
      expires_at: '2026-01-15T00:00:00Z',
    },
    {
      id: 'inv_b',
      project_id: 'prj_same',
      project_name: 'Same Project',
      github_login: 'alice',
      github_user_id: 7,
      role: 'worker',
      invited_by: 'own_1',
      created_at: '2026-01-01T00:00:00Z',
      expires_at: '2026-01-15T00:00:00Z',
    },
  ];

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
        return json({ projects: [], pending_invites: pendingInvites });
      }
      return json({}, 404);
    }),
  );
}

describe('pending invite action names', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('gives same-name invitations uniquely named accept/decline actions within each row', async () => {
    installFetch();
    openAdmin('/admin');

    const rowA = await screen.findByTestId('pending-invite-inv_a');
    const rowB = await screen.findByTestId('pending-invite-inv_b');

    const acceptA = within(rowA).getByRole('button', {
      name: 'ACCEPT Same Project (worker, inv_a)',
    });
    const declineA = within(rowA).getByRole('button', {
      name: 'DECLINE Same Project (worker, inv_a)',
    });
    const acceptB = within(rowB).getByRole('button', {
      name: 'ACCEPT Same Project (worker, inv_b)',
    });
    const declineB = within(rowB).getByRole('button', {
      name: 'DECLINE Same Project (worker, inv_b)',
    });

    expect(acceptA).toBeEnabled();
    expect(declineA).toBeEnabled();
    expect(acceptB).toBeEnabled();
    expect(declineB).toBeEnabled();

    // Visible labels remain the action.
    expect(acceptA).toHaveTextContent('ACCEPT');
    expect(declineA).toHaveTextContent('DECLINE');
    expect(acceptB).toHaveTextContent('ACCEPT');
    expect(declineB).toHaveTextContent('DECLINE');
  });
});
