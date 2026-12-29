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

describe('admin pages', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows sign-in prompt when unauthenticated', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({ authenticated: false, dogfood: false, oauth_configured: true });
        }
        if (url.includes('/api/dev/bootstrap')) return json({}, 404);
        return json({}, 404);
      }),
    );

    openAdmin('/admin');

    expect(await screen.findByTestId('admin-sign-in')).toHaveAttribute(
      'href',
      '/api/auth/github?redirect=%2Fadmin',
    );
  });

  it('guards duplicate token issuance: one call per submit, rejection keeps selection for retry', async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let issued = false;
    let rejectIssue: ((reason?: unknown) => void) | undefined;
    let issueAttempts = 0;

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
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: issued
              ? [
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
                ]
              : [],
          });
        }
        if (url.endsWith('/tokens') && method === 'POST') {
          issueAttempts += 1;
          if (issueAttempts === 1) {
            return await new Promise<Response>((_resolve, reject) => {
              rejectIssue = reject;
            });
          }
          issued = true;
          return json({
            token: 'PLAINTEXT_TOKEN_ONCE',
            token_record: {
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
            warning: 'This token is shown only once. Copy it now.',
          });
        }
        if (url.endsWith('/invites') && method === 'GET') {
          return json({ project_id: 'prj_demo', invites: [] });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');

    const principalSelect = await screen.findByTestId('issue-token-principal');
    await user.selectOptions(principalSelect, 'own_1');
    const submit = screen.getByTestId('issue-token-submit');

    // First submit: deferred so we can prove the double-submit guard.
    await user.click(submit);

    await waitFor(() => {
      expect(issueAttempts).toBe(1);
    });
    expect(submit).toBeDisabled();
    expect(principalSelect).toBeDisabled();

    // A second submit attempt while pending must not create another issuance call.
    fireEvent.click(submit);
    fireEvent.submit(submit.closest('form') as HTMLFormElement);
    expect(calls.filter((c) => c.url.endsWith('/tokens') && c.method === 'POST')).toHaveLength(1);

    // Reject the pending issuance: selection is retained, error shown, retry allowed.
    rejectIssue?.(new Error('boom'));
    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('boom');
    expect(principalSelect).toHaveValue('own_1');
    expect(submit).toBeEnabled();
    expect(principalSelect).toBeEnabled();

    // Retry succeeds and shows the secret once.
    await user.click(submit);
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent(
      'PLAINTEXT_TOKEN_ONCE',
    );
    expect(calls.filter((c) => c.url.endsWith('/tokens') && c.method === 'POST')).toHaveLength(2);
    expect(screen.getAllByTestId('issued-token-value')).toHaveLength(1);
  });

  it('shows project switcher and invite form, and shows issued token once', async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let issued = false;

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
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: issued
              ? [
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
                ]
              : [],
          });
        }
        if (url.endsWith('/tokens') && method === 'POST') {
          issued = true;
          return json({
            token: 'PLAINTEXT_TOKEN_ONCE',
            token_record: {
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
            warning: 'This token is shown only once. Copy it now.',
          });
        }
        if (url.endsWith('/invites') && method === 'GET') {
          return json({ project_id: 'prj_demo', invites: [] });
        }
        if (url.endsWith('/invites') && method === 'POST') {
          return json(
            {
              invite: {
                id: 'inv_1',
                project_id: 'prj_demo',
                github_login: body.github_login,
                github_user_id: 2,
                role: body.role,
                invited_by: 'own_1',
                created_at: '2026-01-01T00:00:00Z',
                expires_at: '2026-01-15T00:00:00Z',
                accepted_at: null,
                accepted_principal_id: null,
                revoked_at: null,
                status: 'pending',
              },
            },
            201,
          );
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin');

    expect(await screen.findByTestId('project-switcher')).toBeInTheDocument();
    await screen.findByRole('option', { name: /Demo \(owner\)/ });
    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_demo');

    expect(await screen.findByTestId('invite-login')).toBeInTheDocument();
    await user.type(screen.getByTestId('invite-login'), 'alice');
    await user.selectOptions(screen.getByTestId('invite-role'), 'worker');
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(
        calls.some((c) => {
          const body = c.body as { github_login?: string } | undefined;
          return (
            c.url.endsWith('/invites') && c.method === 'POST' && body?.github_login === 'alice'
          );
        }),
      ).toBe(true);
    });

    // token shown once
    await user.selectOptions(screen.getByTestId('issue-token-principal'), 'own_1');
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent(
      'PLAINTEXT_TOKEN_ONCE',
    );
    expect(screen.getByTestId('issued-token-panel')).toHaveTextContent('shown only once');
  });

  it('surfaces failed sign-out and allows retry without duplicate requests', async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; method: string }> = [];
    let deleteCount = 0;
    let resolveSecondDelete: ((value: Response) => void) | undefined;

    const originalLocation = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'http://localhost/admin',
        origin: 'http://localhost',
        protocol: 'http:',
        host: 'localhost',
        hostname: 'localhost',
        port: '',
        pathname: '/admin',
        search: '',
        hash: '',
        assign,
        replace: vi.fn(),
        reload: vi.fn(),
        toString: () => 'http://localhost/admin',
      },
    });

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = (init?.method ?? 'GET').toUpperCase();
          calls.push({ url, method });

          if (url.includes('/api/ui/session') && method === 'GET') {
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
          if (url.includes('/api/ui/session') && method === 'DELETE') {
            deleteCount += 1;
            if (deleteCount === 1) {
              return json({ message: 'Sign-out failed' }, 500);
            }
            return await new Promise<Response>((resolve) => {
              resolveSecondDelete = resolve;
            });
          }
          return json({}, 404);
        }),
      );

      openAdmin('/admin');

      const signOutButton = await screen.findByTestId('admin-sign-out');
      await user.click(signOutButton);

      const alert = await screen.findByTestId('admin-sign-out-error');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toHaveTextContent('Sign-out failed');
      expect(signOutButton).toBeEnabled();
      expect(assign).not.toHaveBeenCalled();
      expect(screen.getByTestId('admin-sign-out')).toHaveTextContent('SIGN OUT');
      expect(screen.queryByTestId('admin-retry')).not.toBeInTheDocument();

      await user.click(signOutButton);

      // Second DELETE is in flight (delayed). No duplicate request should be issued.
      expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);
      expect(signOutButton).toBeDisabled();
      await user.click(signOutButton);
      expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);

      resolveSecondDelete?.(json({}, 200));

      await waitFor(() => {
        expect(assign).toHaveBeenCalledWith('/admin');
      });
      expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it.each([
    ['an empty body', '', 200],
    ['an HTML page', '<!doctype html><html><body>SECRET</body></html>', 200],
    ['malformed JSON', '{"token":"SECRET', 200],
    ['JSON null', 'null', 200],
    ['no token', '{"token_record":{},"warning":"SECRET"}', 200],
    ['a non-string token', '{"token":123,"warning":"SECRET"}', 200],
    ['a blank token', '{"token":"  ","warning":"SECRET"}', 200],
    ['an HTTP error', '{"message":"Forbidden"}', 403],
  ])('shows an error and no token when issuing returns %s', async (_name, reply, status) => {
    const user = userEvent.setup();
    let posts = 0;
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
        if (url.endsWith('/api/ui/admin/projects')) {
          return json({
            projects: [
              {
                project_id: 'prj_demo',
                name: 'Demo',
                role: 'owner',
                principal_id: 'own_1',
                github_login: 'owner',
              },
            ],
            pending_invites: [],
          });
        }
        if (url.endsWith('/members')) {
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
        if (url.endsWith('/tokens') && method === 'POST') {
          posts += 1;
          return new Response(reply, { status });
        }
        if (url.endsWith('/tokens')) {
          return json({ project_id: 'prj_demo', viewer_role: 'owner', tokens: [] });
        }
        if (url.endsWith('/invites')) return json({ project_id: 'prj_demo', invites: [] });
        return json({}, 404);
      }),
    );

    openAdmin('/admin');
    await screen.findByRole('option', { name: /Demo \(owner\)/ });
    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_demo');
    await user.selectOptions(await screen.findByTestId('issue-token-principal'), 'own_1');
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(
      await screen.findByText(
        status === 200 ? /Check token inventory before issuing again/ : /Forbidden/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-panel')).toBeNull();
    expect(document.body.textContent).not.toContain('SECRET');
    expect(posts).toBe(1);
  });
});
