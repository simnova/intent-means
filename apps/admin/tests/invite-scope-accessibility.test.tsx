import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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
        return json({ project_id: 'prj_demo', viewer_role: 'owner', tokens: [] });
      }
      if (url.endsWith('/invites') && method === 'GET') {
        return json({ project_id: 'prj_demo', invites: [] });
      }
      return json({}, 404);
    }),
  );
}

async function renderCloserInviteForm() {
  openAdmin('/admin/projects/prj_demo');
  await screen.findByTestId('invite-login');
  const user = userEvent.setup();
  await user.selectOptions(
    screen.getByRole('combobox', { name: /Invite role/i }),
    'delegated_closer',
  );
  return user;
}

const HINT = 'Both constraint IDs and surfaces are required for a Delegated Closer.';

describe('invite closer scope accessibility', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes the incomplete-scope hint as an accessible description for blank scope', async () => {
    installFetch();
    await renderCloserInviteForm();

    const constraintIds = screen.getByLabelText(/Closer constraint IDs/);
    const surfaces = screen.getByLabelText(/Closer surfaces/);

    expect(constraintIds).toBeRequired();
    expect(surfaces).toBeRequired();
    expect(constraintIds).toHaveAccessibleDescription(HINT);
    expect(surfaces).toHaveAccessibleDescription(HINT);
    expect(screen.getByTestId('invite-closer-scope-hint')).toHaveAttribute(
      'id',
      'invite-closer-scope-hint',
    );
  });

  it('exposes the incomplete-scope hint as an accessible description for comma-only scope', async () => {
    installFetch();
    await renderCloserInviteForm();

    const constraintIds = screen.getByLabelText(/Closer constraint IDs/);
    const surfaces = screen.getByLabelText(/Closer surfaces/);

    fireEvent.change(constraintIds, { target: { value: ' , , ' } });
    fireEvent.change(surfaces, { target: { value: ',' } });

    expect(constraintIds).toBeRequired();
    expect(surfaces).toBeRequired();
    expect(constraintIds).toHaveAccessibleDescription(HINT);
    expect(surfaces).toHaveAccessibleDescription(HINT);
    expect(screen.getByTestId('invite-closer-scope-hint')).toBeInTheDocument();
  });

  it('removes the hint and leaves no dangling aria-describedby once both lists are valid', async () => {
    installFetch();
    await renderCloserInviteForm();

    const constraintIds = screen.getByLabelText(/Closer constraint IDs/);
    const surfaces = screen.getByLabelText(/Closer surfaces/);

    fireEvent.change(constraintIds, { target: { value: 'C-UX-ANTI-SLOP' } });
    fireEvent.change(surfaces, { target: { value: 'owner_review' } });

    expect(screen.queryByTestId('invite-closer-scope-hint')).not.toBeInTheDocument();
    expect(constraintIds).not.toHaveAttribute('aria-describedby');
    expect(surfaces).not.toHaveAttribute('aria-describedby');
    // Still required for assistive technology even when valid.
    expect(constraintIds).toBeRequired();
    expect(surfaces).toBeRequired();
  });

  it('removes scope fields when switching back to worker', async () => {
    installFetch();
    const user = await renderCloserInviteForm();

    expect(screen.getByLabelText(/Closer constraint IDs/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Closer surfaces/)).toBeInTheDocument();

    await user.selectOptions(screen.getByRole('combobox', { name: /Invite role/i }), 'worker');

    expect(screen.queryByLabelText(/Closer constraint IDs/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Closer surfaces/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('invite-closer-scope-hint')).not.toBeInTheDocument();
  });
});
