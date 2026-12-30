import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type InviteFixture = {
  id: string;
  github_login: string;
  role: string;
  closer_scope: unknown;
};

type RecordedCall = { url: string; method: string; body?: unknown };

function inviteResponse(fixture: InviteFixture) {
  return {
    id: fixture.id,
    project_id: 'prj_demo',
    github_login: fixture.github_login,
    github_user_id: 2,
    role: fixture.role,
    closer_scope: fixture.closer_scope,
    invited_by: 'own_1',
    created_at: '2026-01-01T00:00:00Z',
    expires_at: '2026-01-15T00:00:00Z',
    accepted_at: null,
    accepted_principal_id: null,
    revoked_at: null,
    status: 'pending',
  };
}

function installFetch(
  invites: InviteFixture[] = [],
  options?: { invitePost?: () => Promise<Response> },
) {
  const calls: RecordedCall[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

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
        return json({ project_id: 'prj_demo', invites: invites.map(inviteResponse) });
      }
      if (url.endsWith('/invites') && method === 'POST') {
        if (options?.invitePost) return options.invitePost();
        const posted = body as {
          github_login: string;
          role: string;
          closer_scope?: { constraint_ids: string[]; surfaces: string[] };
        };
        return json(
          {
            invite: inviteResponse({
              id: 'inv_new',
              github_login: posted.github_login,
              role: posted.role,
              closer_scope: posted.closer_scope ?? null,
            }),
          },
          201,
        );
      }
      return json({}, 404);
    }),
  );

  return calls;
}

function invitePosts(calls: RecordedCall[]) {
  return calls.filter((c) => c.url.endsWith('/invites') && c.method === 'POST');
}

async function renderProjectPage() {
  openAdmin('/admin/projects/prj_demo');
  return screen.findByTestId('invite-login');
}

describe('delegated closer invite scope', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('labels the invite role selector and blocks submit until closer scope is complete', async () => {
    installFetch();
    const user = userEvent.setup();
    await renderProjectPage();

    await user.type(screen.getByLabelText(/Invite by GitHub username/i), 'closer1');
    const roleSelect = screen.getByRole('combobox', { name: /Invite role/i });
    expect(roleSelect).toHaveValue('worker');

    await user.selectOptions(roleSelect, 'delegated_closer');

    expect(screen.getByLabelText(/Closer constraint IDs/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Closer surfaces/)).toBeInTheDocument();
    expect(screen.getByTestId('invite-submit')).toBeDisabled();
    expect(screen.getByTestId('invite-closer-scope-hint')).toHaveTextContent(
      'Both constraint IDs and surfaces are required',
    );
  });

  async function expectScopeBlocked(constraintIds: string, surfaces: string) {
    const calls = installFetch();
    const user = userEvent.setup();
    await renderProjectPage();

    await user.type(screen.getByTestId('invite-login'), 'closer1');
    await user.selectOptions(screen.getByTestId('invite-role'), 'delegated_closer');

    fireEvent.change(screen.getByLabelText(/Closer constraint IDs/), {
      target: { value: constraintIds },
    });
    fireEvent.change(screen.getByLabelText(/Closer surfaces/), {
      target: { value: surfaces },
    });

    const submit = screen.getByTestId('invite-submit');
    expect(submit).toBeDisabled();
    expect(screen.getByTestId('invite-closer-scope-hint')).toHaveTextContent(
      'Both constraint IDs and surfaces are required',
    );

    // Even a form submit that bypasses the disabled button must not POST.
    const form = submit.closest('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);
    expect(invitePosts(calls)).toHaveLength(0);
  }

  it('sends no POST when both scope inputs are blank', async () => {
    await expectScopeBlocked('', '');
  });

  it('sends no POST when scope inputs are comma-only', async () => {
    await expectScopeBlocked(' , ,', ',');
  });

  it('sends no POST when only constraint IDs are given', async () => {
    await expectScopeBlocked('C-1', '');
  });

  it('sends no POST when only surfaces are given', async () => {
    await expectScopeBlocked('', 'owner_review');
  });

  it('posts trimmed constraint_ids and surfaces for a valid scope', async () => {
    const calls = installFetch();
    const user = userEvent.setup();
    await renderProjectPage();

    await user.type(screen.getByTestId('invite-login'), 'closer1');
    await user.selectOptions(screen.getByTestId('invite-role'), 'delegated_closer');

    fireEvent.change(screen.getByLabelText(/Closer constraint IDs/), {
      target: { value: ' C-1 , , C-2 ' },
    });
    fireEvent.change(screen.getByLabelText(/Closer surfaces/), {
      target: { value: ' owner_review , admin , ' },
    });

    expect(screen.getByTestId('invite-submit')).toBeEnabled();
    expect(screen.queryByTestId('invite-closer-scope-hint')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(1);
    });
    expect(invitePosts(calls)[0]?.body).toEqual({
      github_login: 'closer1',
      role: 'delegated_closer',
      closer_scope: {
        constraint_ids: ['C-1', 'C-2'],
        surfaces: ['owner_review', 'admin'],
      },
    });
  });

  it.each(['worker', 'owner'] as const)('still sends a %s invite without scope', async (role) => {
    const calls = installFetch();
    const user = userEvent.setup();
    await renderProjectPage();

    await user.type(screen.getByTestId('invite-login'), 'alice');
    await user.selectOptions(screen.getByTestId('invite-role'), role);

    expect(screen.getByTestId('invite-submit')).toBeEnabled();
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(1);
    });
    expect(invitePosts(calls)[0]?.body).toEqual({ github_login: 'alice', role });
  });

  it('sends owner then worker without scope for consecutive invites without reselecting the role', async () => {
    const calls = installFetch();
    const user = userEvent.setup();
    await renderProjectPage();

    await user.type(screen.getByTestId('invite-login'), 'alice');
    await user.selectOptions(screen.getByTestId('invite-role'), 'owner');
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(1);
    });
    expect(invitePosts(calls)[0]?.body).toEqual({ github_login: 'alice', role: 'owner' });

    await waitFor(() => {
      expect(screen.getByTestId('invite-login')).toHaveValue('');
    });
    expect(screen.getByTestId('invite-role')).toHaveValue('worker');

    // The owner invites alice, then types bob's login without touching the
    // role selector: the second invite must not stay privileged.
    await user.type(screen.getByTestId('invite-login'), 'bob');
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(2);
    });
    expect(invitePosts(calls)[1]?.body).toEqual({ github_login: 'bob', role: 'worker' });
  });

  it('keeps the login and owner role after a failed invite POST', async () => {
    const calls = installFetch([], {
      invitePost: async () => json({ message: 'Invite failed' }, 500),
    });
    const user = userEvent.setup();
    await renderProjectPage();

    await user.type(screen.getByTestId('invite-login'), 'alice');
    await user.selectOptions(screen.getByTestId('invite-role'), 'owner');
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('admin-project-error')).toHaveTextContent('Invite failed');
    });

    // Failure preserves the draft so the owner can retry unchanged.
    expect(screen.getByTestId('invite-login')).toHaveValue('alice');
    expect(screen.getByTestId('invite-role')).toHaveValue('owner');
    expect(screen.getByTestId('invite-role')).not.toBeDisabled();
    expect(screen.getByTestId('invite-submit')).toBeEnabled();
  });

  it('renders scoped, unscoped and non-closer invites in the table', async () => {
    installFetch([
      {
        id: 'inv_scoped',
        github_login: 'scoped-closer',
        role: 'delegated_closer',
        closer_scope: {
          constraint_ids: ['C-1', 'C-2'],
          surfaces: ['owner_review'],
        },
      },
      {
        id: 'inv_unscoped',
        github_login: 'unscoped-closer',
        role: 'delegated_closer',
        closer_scope: null,
      },
      {
        id: 'inv_empty',
        github_login: 'empty-closer',
        role: 'delegated_closer',
        closer_scope: { constraint_ids: [], surfaces: [] },
      },
      {
        id: 'inv_worker',
        github_login: 'worker1',
        role: 'worker',
        closer_scope: null,
      },
    ]);
    await renderProjectPage();

    expect(screen.getByRole('columnheader', { name: 'Closer scope' })).toBeInTheDocument();

    const scopedRow = screen.getByText('scoped-closer').closest('tr');
    expect(scopedRow).not.toBeNull();
    expect(within(scopedRow as HTMLTableRowElement).getByText(/C-1, C-2/)).toBeInTheDocument();
    expect(within(scopedRow as HTMLTableRowElement).getByText(/owner_review/)).toBeInTheDocument();

    for (const login of ['unscoped-closer', 'empty-closer']) {
      const row = screen.getByText(login).closest('tr');
      expect(row).not.toBeNull();
      expect(within(row as HTMLTableRowElement).getByText('No scope')).toBeInTheDocument();
    }

    const workerRow = screen.getByText('worker1').closest('tr');
    expect(workerRow).not.toBeNull();
    expect(within(workerRow as HTMLTableRowElement).getByText('—')).toBeInTheDocument();
  });

  it('renders malformed partial closer scopes without breaking the table', async () => {
    installFetch([
      {
        id: 'inv_valid',
        github_login: 'valid-closer',
        role: 'delegated_closer',
        closer_scope: { constraint_ids: ['C-1'], surfaces: ['owner_review'] },
      },
      {
        id: 'inv_missing_constraints',
        github_login: 'missing-constraints',
        role: 'delegated_closer',
        closer_scope: { surfaces: ['owner_review', ' admin '] },
      },
      {
        id: 'inv_missing_surfaces',
        github_login: 'missing-surfaces',
        role: 'delegated_closer',
        closer_scope: { constraint_ids: [' C-2 ', '', '  '] },
      },
      {
        id: 'inv_nonarray',
        github_login: 'nonarray-scope',
        role: 'delegated_closer',
        closer_scope: { constraint_ids: 'C-1', surfaces: 42 },
      },
      {
        id: 'inv_both_bad',
        github_login: 'both-bad',
        role: 'delegated_closer',
        closer_scope: { constraint_ids: null, surfaces: {} },
      },
      {
        id: 'inv_empty_obj',
        github_login: 'empty-obj',
        role: 'delegated_closer',
        closer_scope: {},
      },
      {
        id: 'inv_worker',
        github_login: 'worker-still-dash',
        role: 'worker',
        closer_scope: { constraint_ids: ['C-1'], surfaces: ['owner_review'] },
      },
    ]);
    await renderProjectPage();

    const validRow = screen.getByText('valid-closer').closest('tr');
    expect(validRow).not.toBeNull();
    expect(
      within(validRow as HTMLTableRowElement).getByText(
        'Constraints: C-1 · Surfaces: owner_review',
      ),
    ).toBeInTheDocument();

    const missingConstraintsRow = screen.getByText('missing-constraints').closest('tr');
    expect(missingConstraintsRow).not.toBeNull();
    expect(
      within(missingConstraintsRow as HTMLTableRowElement).getByText(
        'Surfaces: owner_review, admin',
      ),
    ).toBeInTheDocument();

    const missingSurfacesRow = screen.getByText('missing-surfaces').closest('tr');
    expect(missingSurfacesRow).not.toBeNull();
    expect(
      within(missingSurfacesRow as HTMLTableRowElement).getByText('Constraints: C-2'),
    ).toBeInTheDocument();

    for (const login of ['nonarray-scope', 'both-bad', 'empty-obj']) {
      const row = screen.getByText(login).closest('tr');
      expect(row).not.toBeNull();
      expect(within(row as HTMLTableRowElement).getByText('No scope')).toBeInTheDocument();
    }

    const workerRow = screen.getByText('worker-still-dash').closest('tr');
    expect(workerRow).not.toBeNull();
    expect(within(workerRow as HTMLTableRowElement).getByText('—')).toBeInTheDocument();
  });
});
