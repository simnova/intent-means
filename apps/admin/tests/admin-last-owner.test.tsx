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

type Member = {
  principal_id: string;
  project_id: string;
  role: string;
  github_user_id: number | null;
  github_login: string | null;
  frozen_at: string | null;
  revoked_at: string | null;
  status: 'active' | 'revoked' | 'frozen';
};

function setup(options: { viewerRole: 'owner' | 'worker'; members: Member[] }) {
  const calls: Array<{ url: string; method: string }> = [];
  // Mutable copy so DELETE + refetch reflects the real post-revoke state.
  let members = options.members.map((m) => ({ ...m }));

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });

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
          projects: [{ project_id: 'prj_demo', name: 'Demo', role: options.viewerRole }],
          pending_invites: [],
        });
      }
      if (url.endsWith('/members') && method === 'GET') {
        return json({
          project_id: 'prj_demo',
          viewer_role: options.viewerRole,
          members,
        });
      }
      if (url.endsWith('/tokens') && method === 'GET') {
        if (options.viewerRole !== 'owner') return json({ message: 'Forbidden' }, 403);
        return json({ project_id: 'prj_demo', viewer_role: options.viewerRole, tokens: [] });
      }
      if (url.endsWith('/invites') && method === 'GET') {
        if (options.viewerRole !== 'owner') return json({ message: 'Forbidden' }, 403);
        return json({ project_id: 'prj_demo', invites: [] });
      }
      const revokeMatch = url.match(/\/members\/([^/]+)$/);
      if (revokeMatch?.[1] && method === 'DELETE') {
        const id = decodeURIComponent(revokeMatch[1]);
        members = members.map((m) =>
          m.principal_id === id
            ? { ...m, status: 'revoked', revoked_at: m.revoked_at ?? '2026-01-02T00:00:00Z' }
            : m,
        );
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );

  return { calls };
}

describe('admin project members - last owner protection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows explanation instead of REVOKE for the sole non-revoked owner and issues no DELETE', async () => {
    const { calls } = setup({
      viewerRole: 'owner',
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
        {
          principal_id: 'wrk_1',
          project_id: 'prj_demo',
          role: 'worker',
          github_user_id: 2,
          github_login: 'worker',
          frozen_at: null,
          revoked_at: null,
          status: 'active',
        },
      ],
    });

    openAdmin('/admin/projects/prj_demo');

    const table = await screen.findByTestId('members-table');
    // Wait for member rows to load (header + 2 members).
    await screen.findByTestId('revoke-member-blocked-own_1');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);

    // Sole owner: no REVOKE button, visible explanation.
    expect(screen.queryByTestId('revoke-member-own_1')).not.toBeInTheDocument();
    const blocked = screen.getByTestId('revoke-member-blocked-own_1');
    expect(blocked).toHaveTextContent('Another owner required');

    // Non-owner member action remains unchanged (still revocable).
    expect(screen.getByTestId('revoke-member-wrk_1')).toBeEnabled();

    // No DELETE was issued (there is no button to click for the sole owner).
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });

  it('permits revocation when two non-revoked owners exist, including a frozen owner, then blocks the last remaining owner', async () => {
    const user = userEvent.setup();
    const { calls } = setup({
      viewerRole: 'owner',
      members: [
        {
          principal_id: 'own_active',
          project_id: 'prj_demo',
          role: 'owner',
          github_user_id: 1,
          github_login: 'owner-active',
          frozen_at: null,
          revoked_at: null,
          status: 'active',
        },
        {
          principal_id: 'own_frozen',
          project_id: 'prj_demo',
          role: 'owner',
          github_user_id: 3,
          github_login: 'owner-frozen',
          frozen_at: '2026-01-01T00:00:00Z',
          revoked_at: null,
          status: 'frozen',
        },
        {
          principal_id: 'wrk_1',
          project_id: 'prj_demo',
          role: 'worker',
          github_user_id: 2,
          github_login: 'worker',
          frozen_at: null,
          revoked_at: null,
          status: 'active',
        },
      ],
    });

    openAdmin('/admin/projects/prj_demo');

    await screen.findByTestId('members-table');

    // Both non-revoked owners (active + frozen) are revocable.
    const revokeActive = await screen.findByTestId('revoke-member-own_active');
    const revokeFrozen = await screen.findByTestId('revoke-member-own_frozen');
    expect(revokeActive).toBeEnabled();
    expect(revokeFrozen).toBeEnabled();
    expect(screen.queryByTestId('revoke-member-blocked-own_active')).not.toBeInTheDocument();
    expect(screen.queryByTestId('revoke-member-blocked-own_frozen')).not.toBeInTheDocument();

    // Non-owner action unchanged.
    expect(screen.getByTestId('revoke-member-wrk_1')).toBeEnabled();

    // Revoking one owner is allowed (sends DELETE).
    await user.click(revokeFrozen);
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/members/own_frozen'))).toBe(
      true,
    );

    // After update, remaining owner becomes the sole non-revoked owner and is blocked.
    await waitFor(() => {
      expect(screen.getByTestId('revoke-member-blocked-own_active')).toHaveTextContent(
        'Another owner required',
      );
    });
    expect(screen.queryByTestId('revoke-member-own_active')).not.toBeInTheDocument();
    // Worker action still unchanged.
    expect(screen.getByTestId('revoke-member-wrk_1')).toBeEnabled();
  });

  it('keeps non-owner member actions unchanged for owner viewer and shows no actions for non-owner viewer', async () => {
    // Non-owner viewer: no revoke controls at all.
    setup({
      viewerRole: 'worker',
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
        {
          principal_id: 'wrk_1',
          project_id: 'prj_demo',
          role: 'worker',
          github_user_id: 2,
          github_login: 'worker',
          frozen_at: null,
          revoked_at: null,
          status: 'active',
        },
      ],
    });

    openAdmin('/admin/projects/prj_demo');
    const table = await screen.findByTestId('members-table');
    // Wait for member rows to load.
    await within(table).findByText('own_1');
    // No revoke buttons or blocked explanations for a non-owner viewer.
    expect(within(table).queryByRole('button', { name: /REVOKE member/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('revoke-member-blocked-own_1')).not.toBeInTheDocument();
    // Action column shows dashes.
    const rows = within(table).getAllByRole('row').slice(1);
    for (const row of rows) {
      const cells = within(row).getAllByRole('cell');
      expect(cells[cells.length - 1]).toHaveTextContent('—');
    }
  });
});
