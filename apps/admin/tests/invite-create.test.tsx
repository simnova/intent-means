import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type RecordedCall = { url: string; method: string; body?: unknown };

function inviteResponse(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'inv_new',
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
    ...overrides,
  };
}

function installFetch(options?: { invitePost?: () => Promise<Response> }) {
  const calls: RecordedCall[] = [];
  const invites: Array<ReturnType<typeof inviteResponse>> = [];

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
        return json({ project_id: 'prj_demo', invites });
      }
      if (url.endsWith('/invites') && method === 'POST') {
        if (options?.invitePost) return options.invitePost();
        const posted = body as {
          github_login: string;
          role: string;
          closer_scope?: { constraint_ids: string[]; surfaces: string[] };
        };
        const created = inviteResponse({
          github_login: posted.github_login,
          role: posted.role,
          closer_scope: posted.closer_scope ?? null,
        });
        invites.push(created);
        return json({ invite: created }, 201);
      }
      return json({}, 404);
    }),
  );

  return calls;
}

function invitePosts(calls: RecordedCall[]) {
  return calls.filter((c) => c.url.endsWith('/invites') && c.method === 'POST');
}

function inviteListGets(calls: RecordedCall[]) {
  return calls.filter((c) => c.url.endsWith('/invites') && c.method === 'GET');
}

async function renderProjectPage() {
  openAdmin('/admin/projects/prj_demo');
  return screen.findByTestId('invite-login');
}

describe('project invite creation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('issues one POST for repeated submissions while the request is pending', async () => {
    let resolvePost!: (value: Response) => void;
    const postPromise = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    const calls = installFetch({ invitePost: () => postPromise });
    const user = userEvent.setup();
    await renderProjectPage();

    const login = screen.getByTestId('invite-login');
    await user.type(login, 'alice');
    const submit = screen.getByTestId('invite-submit');
    const form = submit.closest('form');
    expect(form).not.toBeNull();

    // First submit starts the request; second arrives while it is still pending.
    fireEvent.submit(form as HTMLFormElement);
    fireEvent.submit(form as HTMLFormElement);

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(1);
    });

    expect(screen.getByTestId('invite-login')).toBeDisabled();
    expect(screen.getByTestId('invite-role')).toBeDisabled();
    expect(screen.getByTestId('invite-submit')).toBeDisabled();

    resolvePost(json({ invite: inviteResponse() }, 201));

    await waitFor(() => {
      expect(screen.getByTestId('invite-login')).toHaveValue('');
    });
    expect(invitePosts(calls)).toHaveLength(1);
  });

  it('clears the draft and refreshes once after a successful create', async () => {
    const calls = installFetch();
    const user = userEvent.setup();
    await renderProjectPage();

    const inviteGetsBefore = inviteListGets(calls).length;

    await user.type(screen.getByTestId('invite-login'), 'alice');
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('invite-login')).toHaveValue('');
    });
    // The post-success reload fetches the invites list once.
    await waitFor(() => {
      expect(inviteListGets(calls).length).toBe(inviteGetsBefore + 1);
    });

    expect(screen.getByTestId('invite-submit')).toBeDisabled(); // empty login
    expect(screen.getByTestId('invite-login')).not.toBeDisabled();
    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
  });

  it('shows the error, retains the draft, and allows retry after a failed create', async () => {
    let attempts = 0;
    const calls = installFetch({
      invitePost: async () => {
        attempts += 1;
        if (attempts === 1) {
          return json({ message: 'Invite failed' }, 500);
        }
        const posted = { github_login: 'alice', role: 'worker' };
        return json(
          { invite: inviteResponse({ github_login: posted.github_login, role: posted.role }) },
          201,
        );
      },
    });
    const user = userEvent.setup();
    await renderProjectPage();

    const inviteGetsBefore = inviteListGets(calls).length;

    await user.type(screen.getByTestId('invite-login'), 'alice');
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('admin-project-error')).toHaveTextContent('Invite failed');
    });

    // Draft retained and form re-enabled for retry.
    expect(screen.getByTestId('invite-login')).toHaveValue('alice');
    expect(screen.getByTestId('invite-login')).not.toBeDisabled();
    expect(screen.getByTestId('invite-role')).not.toBeDisabled();
    expect(screen.getByTestId('invite-submit')).not.toBeDisabled();
    // Failure should not trigger a post-success reload.
    expect(inviteListGets(calls).length).toBe(inviteGetsBefore);

    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(2);
    });
    await waitFor(() => {
      expect(screen.getByTestId('invite-login')).toHaveValue('');
    });
    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
  });

  it('rejects direct whitespace submission and trims the login before posting', async () => {
    const calls = installFetch();
    const user = userEvent.setup();
    await renderProjectPage();

    const submit = screen.getByTestId('invite-submit');
    const form = submit.closest('form');
    expect(form).not.toBeNull();

    // Whitespace-only: bypass the disabled button via direct form submission.
    await user.type(screen.getByTestId('invite-login'), '   ');
    fireEvent.submit(form as HTMLFormElement);

    expect(invitePosts(calls)).toHaveLength(0);
    expect(screen.getByTestId('invite-login')).toHaveValue('   ');
    expect(screen.getByTestId('invite-login')).not.toBeDisabled();
    expect(screen.getByTestId('invite-submit')).toBeDisabled();

    // Padded real username: handler trims before POST and preserves case.
    await user.clear(screen.getByTestId('invite-login'));
    await user.type(screen.getByTestId('invite-login'), '  Alice-Smith  ');
    fireEvent.submit(form as HTMLFormElement);

    await waitFor(() => {
      expect(invitePosts(calls)).toHaveLength(1);
    });
    expect(invitePosts(calls)[0]?.body).toMatchObject({
      github_login: 'Alice-Smith',
      role: 'worker',
    });
    await waitFor(() => {
      expect(screen.getByTestId('invite-login')).toHaveValue('');
    });
  });
});
