import { screen, waitFor } from '@testing-library/react';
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
