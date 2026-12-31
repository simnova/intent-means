import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Two invitations to the same GitHub login, from different principals.
// The invitee must see who sent each one before accepting or declining.
const invites = [
  {
    id: 'inv_from_alpha',
    project_id: 'prj_alpha',
    project_name: 'Alpha',
    github_login: 'alice',
    github_user_id: 7,
    role: 'worker',
    invited_by: 'prn_owner_alpha',
    created_at: '2026-01-01T00:00:00Z',
    expires_at: '2026-01-15T00:00:00Z',
  },
  {
    id: 'inv_from_beta',
    project_id: 'prj_beta',
    project_name: 'Beta',
    github_login: 'alice',
    github_user_id: 7,
    role: 'delegated_closer',
    invited_by: 'prn_owner_beta',
    created_at: '2026-01-02T00:00:00Z',
    expires_at: '2026-01-16T00:00:00Z',
  },
  {
    id: 'inv_missing_sender',
    project_id: 'prj_gamma',
    project_name: 'Gamma',
    github_login: 'alice',
    github_user_id: 7,
    role: 'worker',
    invited_by: '   ',
    created_at: '2026-01-03T00:00:00Z',
    expires_at: '2026-01-17T00:00:00Z',
  },
];

function installFetch(pendingInvites: unknown[] = invites) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({
          authenticated: true,
          dogfood: false,
          oauth_configured: true,
          user: { login: 'alice', github_user_id: 7 },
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

describe('personal pending invites', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps review scope with the matching role before a decision', async () => {
    const alpha = { constraint_ids: ['C-1', 'C-2'], surfaces: ['owner_review'] };
    const beta = { constraint_ids: ['C-3'], surfaces: ['device', 'lab'] };
    installFetch([
      { ...invites[0], role: 'delegated_closer', closer_scope: alpha },
      { ...invites[1], closer_scope: beta },
      { ...invites[2], closer_scope: alpha },
      { ...invites[1], id: 'missing', closer_scope: null },
    ]);
    openAdmin('/admin');

    const first = await screen.findByTestId('pending-invite-inv_from_alpha');
    const second = screen.getByTestId('pending-invite-inv_from_beta');
    expect(within(first).getAllByRole('cell')[1]).toHaveTextContent(
      'Constraints: C-1, C-2 · Surfaces: owner_review',
    );
    expect(first).not.toHaveTextContent('C-3');
    expect(within(second).getAllByRole('cell')[1]).toHaveTextContent(
      'Constraints: C-3 · Surfaces: device, lab',
    );
    expect(second).not.toHaveTextContent('C-1');
    expect(screen.getByTestId('pending-invite-missing')).toHaveTextContent('Scope unavailable');
    expect(screen.getByTestId('pending-invite-inv_missing_sender')).not.toHaveTextContent(
      /Constraints:|Surfaces:|Scope unavailable/,
    );
  });

  it('shows the inviter principal ID and recipient login for each invite before a decision', async () => {
    installFetch();
    openAdmin('/admin');

    const rowAlpha = await screen.findByTestId('pending-invite-inv_from_alpha');
    const rowBeta = await screen.findByTestId('pending-invite-inv_from_beta');

    // Each row identifies its own sender (principal ID) and recipient (login).
    expect(
      within(rowAlpha).getByTestId('pending-invite-invited-by-inv_from_alpha'),
    ).toHaveTextContent('prn_owner_alpha');
    expect(
      within(rowBeta).getByTestId('pending-invite-invited-by-inv_from_beta'),
    ).toHaveTextContent('prn_owner_beta');
    expect(within(rowAlpha).getByText('alice')).toBeInTheDocument();
    expect(within(rowBeta).getByText('alice')).toBeInTheDocument();

    // Sender IDs are not crossed between rows.
    expect(within(rowAlpha).queryByText('prn_owner_beta')).not.toBeInTheDocument();
    expect(within(rowBeta).queryByText('prn_owner_alpha')).not.toBeInTheDocument();

    // The column is labeled "Invited by" and is distinct from "Invited as".
    const table = screen.getByRole('table', { name: 'Personal pending invites' });
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent?.trim());
    expect(headers).toContain('Invited by');
    expect(headers).toContain('Invited as');
    expect(headers.indexOf('Invited as')).toBeLessThan(headers.indexOf('Invited by'));

    // Actions are still available (decision not made).
    expect(within(rowAlpha).getByTestId('accept-invite-inv_from_alpha')).toBeEnabled();
    expect(within(rowBeta).getByTestId('accept-invite-inv_from_beta')).toBeEnabled();
  });

  it('shows Unavailable when the inviter principal ID is missing or blank', async () => {
    installFetch();
    openAdmin('/admin');

    const row = await screen.findByTestId('pending-invite-inv_missing_sender');
    expect(
      within(row).getByTestId('pending-invite-invited-by-inv_missing_sender'),
    ).toHaveTextContent('Unavailable');
    // Does not render a blank cell or imply a handle.
    expect(
      within(row).getByTestId('pending-invite-invited-by-inv_missing_sender'),
    ).not.toHaveTextContent('@');
  });
});
