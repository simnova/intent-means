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

  it('names each destructive REVOKE action by target and revokes the selected row', async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; method: string }> = [];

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
              {
                principal_id: 'own_2',
                project_id: 'prj_demo',
                role: 'owner',
                github_user_id: 3,
                github_login: 'owner2',
                frozen_at: null,
                revoked_at: null,
                status: 'active',
              },
              {
                principal_id: 'mem_2',
                project_id: 'prj_demo',
                role: 'member',
                github_user_id: 2,
                github_login: 'alice',
                frozen_at: null,
                revoked_at: null,
                status: 'active',
              },
            ],
          });
        }
        if (url.endsWith('/members/mem_2') && method === 'DELETE') {
          return json({ ok: true });
        }
        if (url.endsWith('/tokens') && method === 'GET') {
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: [
              {
                id: 'tok_aaa',
                project_id: 'prj_demo',
                principal_id: 'own_1',
                principal_role: 'owner',
                github_login: 'owner',
                github_user_id: 1,
                issued_by: 'own_1',
                expires_at: '2027-01-01T00:00:00Z',
                revoked_at: null,
                status: 'active',
              },
              {
                id: 'tok_bbb',
                project_id: 'prj_demo',
                principal_id: 'mem_2',
                principal_role: 'member',
                github_login: 'alice',
                github_user_id: 2,
                issued_by: 'own_1',
                expires_at: '2027-02-01T00:00:00Z',
                revoked_at: null,
                status: 'active',
              },
            ],
          });
        }
        if (url.endsWith('/tokens/tok_bbb') && method === 'DELETE') {
          return json({ ok: true });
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
                role: 'member',
                invited_by: 'owner',
                created_at: '2026-01-01T00:00:00Z',
                expires_at: '2026-02-01T00:00:00Z',
                accepted_at: null,
                declined_at: null,
                revoked_at: null,
                status: 'pending',
              },
              {
                id: 'inv_2',
                project_id: 'prj_demo',
                github_login: 'bob',
                github_user_id: 3,
                role: 'member',
                invited_by: 'owner',
                created_at: '2026-01-01T00:00:00Z',
                expires_at: '2026-02-01T00:00:00Z',
                accepted_at: null,
                declined_at: null,
                revoked_at: null,
                status: 'pending',
              },
            ],
          });
        }
        if (url.endsWith('/invites/inv_2') && method === 'DELETE') {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');

    // Multi-row role/name assertions: each destructive action names its target.
    const revokeMemberOwn1 = await screen.findByRole('button', { name: 'REVOKE member own_1' });
    const revokeMemberMem2 = screen.getByRole('button', { name: 'REVOKE member mem_2' });
    expect(revokeMemberOwn1).toBeInTheDocument();
    expect(revokeMemberMem2).toBeInTheDocument();

    const revokeTokenA = screen.getByRole('button', { name: 'REVOKE token tok_aaa' });
    const revokeTokenB = screen.getByRole('button', { name: 'REVOKE token tok_bbb' });
    expect(revokeTokenA).toBeInTheDocument();
    expect(revokeTokenB).toBeInTheDocument();

    const revokeInvite1 = screen.getByRole('button', { name: 'REVOKE invite inv_1 (alice)' });
    const revokeInvite2 = screen.getByRole('button', { name: 'REVOKE invite inv_2 (bob)' });
    expect(revokeInvite1).toBeInTheDocument();
    expect(revokeInvite2).toBeInTheDocument();

    // Selected action targets the correct ID (not another row).
    await user.click(revokeMemberMem2);
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/members/mem_2'))).toBe(
        true,
      );
    });
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/members/own_1'))).toBe(
      false,
    );

    await user.click(revokeTokenB);
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/tokens/tok_bbb'))).toBe(
        true,
      );
    });
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/tokens/tok_aaa'))).toBe(
      false,
    );

    await user.click(revokeInvite2);
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/invites/inv_2'))).toBe(
        true,
      );
    });
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/invites/inv_1'))).toBe(
      false,
    );
  });

  it('clears a stale revoked selection and only issues for an eligible member', async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let memberARevoked = false;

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
        if (url.endsWith('/members/mem_a') && method === 'DELETE') {
          memberARevoked = true;
          return json({ ok: true });
        }
        if (url.endsWith('/members') && method === 'GET') {
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            members: [
              {
                principal_id: 'mem_a',
                project_id: 'prj_demo',
                role: 'worker',
                github_user_id: 10,
                github_login: 'alice',
                frozen_at: null,
                revoked_at: memberARevoked ? '2026-12-29T00:00:00Z' : null,
                status: memberARevoked ? 'revoked' : 'active',
              },
              {
                principal_id: 'mem_b',
                project_id: 'prj_demo',
                role: 'worker',
                github_user_id: 11,
                github_login: 'bob',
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
        if (url.endsWith('/tokens') && method === 'POST') {
          return json({
            token: 'TOKEN_FOR_B',
            token_record: {
              id: 'tok_b',
              project_id: 'prj_demo',
              principal_id: 'mem_b',
              principal_role: 'worker',
              github_login: 'bob',
              github_user_id: 11,
              expires_at: '2027-01-01T00:00:00Z',
              revoked_at: null,
              status: 'active',
            },
            warning: 'This token is shown only once. Copy it now.',
          });
        }
        if (url.endsWith('/invites')) return json({ project_id: 'prj_demo', invites: [] });
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');

    const picker = await screen.findByTestId('issue-token-principal');
    await user.selectOptions(picker, 'mem_a');
    expect(picker).toHaveValue('mem_a');

    // Revoke A and refresh inventory (onRevokeMember reloads project state).
    await user.click(screen.getByTestId('revoke-member-mem_a'));

    await waitFor(() => {
      expect(picker).toHaveValue('');
    });
    expect(screen.getByRole('option', { name: 'Select member…' })).toBeInTheDocument();
    const submit = screen.getByTestId('issue-token-submit');
    expect(submit).toBeDisabled();
    expect(screen.queryByRole('option', { name: /mem_a/ })).toBeNull();

    // Even an explicit form submit must not issue for the stale selection.
    fireEvent.submit(submit.closest('form') as HTMLFormElement);
    await waitFor(() => {
      expect(calls.filter((c) => c.url.endsWith('/tokens') && c.method === 'POST')).toHaveLength(0);
    });

    // Selecting an eligible member issues once for that member.
    await user.selectOptions(picker, 'mem_b');
    await user.click(submit);

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('TOKEN_FOR_B');
    const posts = calls.filter((c) => c.url.endsWith('/tokens') && c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ principal_id: 'mem_b' });
  });

  function installRevokeFlowFetch(
    options: { failFirstDelete?: boolean; failRefreshAfterDelete?: boolean } = {},
  ) {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let memberARevoked = false;
    let revokeAttempts = 0;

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
        if (url.endsWith('/members/mem_a') && method === 'DELETE') {
          revokeAttempts += 1;
          if (options.failFirstDelete && revokeAttempts === 1) {
            return json({ message: 'Revoke failed' }, 500);
          }
          memberARevoked = true;
          return json({ ok: true });
        }
        if (url.endsWith('/members') && method === 'GET') {
          if (options.failRefreshAfterDelete && memberARevoked) {
            return json({ message: 'Members refresh failed' }, 500);
          }
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            members: [
              {
                principal_id: 'mem_a',
                project_id: 'prj_demo',
                role: 'worker',
                github_user_id: 10,
                github_login: 'alice',
                frozen_at: null,
                revoked_at: memberARevoked ? '2026-12-29T00:00:00Z' : null,
                status: memberARevoked ? 'revoked' : 'active',
              },
              {
                principal_id: 'mem_b',
                project_id: 'prj_demo',
                role: 'worker',
                github_user_id: 11,
                github_login: 'bob',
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
        if (url.endsWith('/tokens') && method === 'POST') {
          return json({
            token: 'TOKEN_FOR_B',
            token_record: {
              id: 'tok_b',
              project_id: 'prj_demo',
              principal_id: 'mem_b',
              principal_role: 'worker',
              github_login: 'bob',
              github_user_id: 11,
              expires_at: '2027-01-01T00:00:00Z',
              revoked_at: null,
              status: 'active',
            },
            warning: 'This token is shown only once. Copy it now.',
          });
        }
        if (url.endsWith('/invites')) return json({ project_id: 'prj_demo', invites: [] });
        return json({}, 404);
      }),
    );

    return {
      calls,
      get revokeAttempts() {
        return revokeAttempts;
      },
    };
  }

  it('owner flow: keeps a member revoked, clears selection, and blocks token POST when refresh after revoke fails', async () => {
    const user = userEvent.setup();
    const { calls } = installRevokeFlowFetch({ failRefreshAfterDelete: true });

    openAdmin('/admin/projects/prj_demo');

    const picker = await screen.findByTestId('issue-token-principal');
    await user.selectOptions(picker, 'mem_a');
    expect(picker).toHaveValue('mem_a');

    await user.click(screen.getByTestId('revoke-member-mem_a'));

    // Refresh error is shown, but the confirmed revocation is kept locally.
    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent(
      'Members refresh failed',
    );
    await waitFor(() => {
      expect(picker).toHaveValue('');
    });
    expect(screen.queryByTestId('revoke-member-mem_a')).toBeNull();
    expect(screen.queryByRole('option', { name: /mem_a/ })).toBeNull();

    // No token can be submitted for the revoked member.
    const submit = screen.getByTestId('issue-token-submit');
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest('form') as HTMLFormElement);
    expect(calls.filter((c) => c.url.endsWith('/tokens') && c.method === 'POST')).toHaveLength(0);

    // Other eligible members are preserved and can still be issued for.
    expect(screen.getByRole('option', { name: /mem_b/ })).toBeInTheDocument();
    expect(screen.getByTestId('revoke-member-mem_b')).toBeInTheDocument();
    await user.selectOptions(picker, 'mem_b');
    await user.click(submit);
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('TOKEN_FOR_B');
    const posts = calls.filter((c) => c.url.endsWith('/tokens') && c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toEqual({ principal_id: 'mem_b' });
  });

  it('keeps a member active and retryable when the revoke DELETE itself fails', async () => {
    const user = userEvent.setup();
    const flow = installRevokeFlowFetch({ failFirstDelete: true });

    openAdmin('/admin/projects/prj_demo');

    const picker = await screen.findByTestId('issue-token-principal');
    await user.selectOptions(picker, 'mem_a');
    expect(picker).toHaveValue('mem_a');

    await user.click(screen.getByTestId('revoke-member-mem_a'));

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('Revoke failed');
    // Nothing was confirmed revoked: selection, option, and retry button remain.
    expect(picker).toHaveValue('mem_a');
    expect(screen.getByRole('option', { name: /mem_a/ })).toBeInTheDocument();
    const retry = screen.getByTestId('revoke-member-mem_a');
    expect(retry).not.toBeDisabled();
    expect(screen.getByTestId('issue-token-submit')).not.toBeDisabled();

    // Retry succeeds and then applies the revocation.
    await user.click(retry);
    await waitFor(() => {
      expect(flow.revokeAttempts).toBe(2);
      expect(picker).toHaveValue('');
    });
    expect(screen.queryByTestId('revoke-member-mem_a')).toBeNull();
    expect(screen.queryByRole('option', { name: /mem_a/ })).toBeNull();
    expect(screen.getByRole('option', { name: /mem_b/ })).toBeInTheDocument();
    expect(flow.calls.filter((c) => c.url.endsWith('/tokens') && c.method === 'POST')).toHaveLength(
      0,
    );
  });

  function stubRevokeInventory() {
    const scenario = {
      calls: [] as Array<{ url: string; method: string }>,
      failMembersRefresh: false,
      tokenDeleteFailures: 0,
      inviteDeleteFailures: 0,
      revokedTokenIds: new Set<string>(),
      revokedInviteIds: new Set<string>(),
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        scenario.calls.push({ url, method });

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
          if (scenario.failMembersRefresh) {
            return json({ message: 'Members refresh failed' }, 500);
          }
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
        if (url.includes('/tokens/') && method === 'DELETE') {
          if (scenario.tokenDeleteFailures > 0) {
            scenario.tokenDeleteFailures -= 1;
            return json({ message: 'Token revoke failed' }, 500);
          }
          scenario.revokedTokenIds.add(decodeURIComponent(url.split('/tokens/')[1] ?? ''));
          return json({ ok: true });
        }
        if (url.endsWith('/tokens') && method === 'GET') {
          const token = (
            id: string,
            principal_id: string,
            principal_role: string,
            github_login: string,
            github_user_id: number,
            expires_at: string,
          ) => ({
            id,
            project_id: 'prj_demo',
            principal_id,
            principal_role,
            github_login,
            github_user_id,
            issued_by: 'own_1',
            expires_at,
            revoked_at: scenario.revokedTokenIds.has(id) ? '2026-12-29T00:00:00Z' : null,
            status: scenario.revokedTokenIds.has(id) ? 'revoked' : 'active',
          });
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: [
              token('tok_aaa', 'own_1', 'owner', 'owner', 1, '2027-01-01T00:00:00Z'),
              token('tok_bbb', 'mem_2', 'member', 'alice', 2, '2027-02-01T00:00:00Z'),
            ],
          });
        }
        if (url.includes('/invites/') && method === 'DELETE') {
          if (scenario.inviteDeleteFailures > 0) {
            scenario.inviteDeleteFailures -= 1;
            return json({ message: 'Invite revoke failed' }, 500);
          }
          scenario.revokedInviteIds.add(decodeURIComponent(url.split('/invites/')[1] ?? ''));
          return json({ ok: true });
        }
        if (url.endsWith('/invites') && method === 'GET') {
          const invite = (id: string, github_login: string, github_user_id: number) => ({
            id,
            project_id: 'prj_demo',
            github_login,
            github_user_id,
            role: 'member',
            invited_by: 'owner',
            created_at: '2026-01-01T00:00:00Z',
            expires_at: '2026-02-01T00:00:00Z',
            accepted_at: null,
            declined_at: null,
            accepted_principal_id: null,
            revoked_at: scenario.revokedInviteIds.has(id) ? '2026-12-29T00:00:00Z' : null,
            status: scenario.revokedInviteIds.has(id) ? 'revoked' : 'pending',
          });
          return json({
            project_id: 'prj_demo',
            invites: [invite('inv_1', 'alice', 2), invite('inv_2', 'bob', 3)],
          });
        }
        return json({}, 404);
      }),
    );

    return scenario;
  }

  it('keeps a revoked token and invite non-actionable when the post-revoke refresh fails', async () => {
    const user = userEvent.setup();
    const scenario = stubRevokeInventory();

    openAdmin('/admin/projects/prj_demo');

    await screen.findByTestId('revoke-token-tok_bbb');
    await screen.findByTestId('revoke-invite-inv_2');

    // The DELETEs below succeed, but the refresh they trigger fails on members.
    scenario.failMembersRefresh = true;

    await user.click(screen.getByTestId('revoke-token-tok_bbb'));

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent(
      'Members refresh failed',
    );
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-token-tok_bbb')).not.toBeInTheDocument();
    });
    expect(screen.getByText('tok_bbb')).toBeInTheDocument();
    expect(screen.getByTestId('revoke-token-tok_aaa')).toBeEnabled();

    await user.click(screen.getByTestId('revoke-invite-inv_2'));

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent(
      'Members refresh failed',
    );
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-invite-inv_2')).not.toBeInTheDocument();
    });
    expect(screen.getByText('inv_2')).toBeInTheDocument();
    expect(screen.getByTestId('revoke-invite-inv_1')).toBeEnabled();
    expect(screen.getByTestId('revoke-token-tok_aaa')).toBeEnabled();
    expect(screen.queryByTestId('revoke-token-tok_bbb')).not.toBeInTheDocument();

    expect(
      scenario.calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/tokens/tok_bbb')),
    ).toHaveLength(1);
    expect(
      scenario.calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/invites/inv_2')),
    ).toHaveLength(1);
  });

  it('keeps token and invite actionable after a rejected DELETE so they can be retried', async () => {
    const user = userEvent.setup();
    const scenario = stubRevokeInventory();
    scenario.tokenDeleteFailures = 1;
    scenario.inviteDeleteFailures = 1;

    openAdmin('/admin/projects/prj_demo');

    await screen.findByTestId('revoke-token-tok_bbb');
    await screen.findByTestId('revoke-invite-inv_2');

    await user.click(screen.getByTestId('revoke-token-tok_bbb'));

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent(
      'Token revoke failed',
    );
    expect(screen.getByTestId('revoke-token-tok_bbb')).toBeEnabled();
    expect(screen.getByTestId('revoke-token-tok_aaa')).toBeEnabled();

    await user.click(screen.getByTestId('revoke-invite-inv_2'));

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent(
      'Invite revoke failed',
    );
    expect(screen.getByTestId('revoke-invite-inv_2')).toBeEnabled();
    expect(screen.getByTestId('revoke-invite-inv_1')).toBeEnabled();

    // Retrying each confirmed-failed DELETE succeeds and removes the action.
    await user.click(screen.getByTestId('revoke-token-tok_bbb'));
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-token-tok_bbb')).not.toBeInTheDocument();
    });

    await user.click(screen.getByTestId('revoke-invite-inv_2'));
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-invite-inv_2')).not.toBeInTheDocument();
    });

    expect(
      scenario.calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/tokens/tok_bbb')),
    ).toHaveLength(2);
    expect(
      scenario.calls.filter((c) => c.method === 'DELETE' && c.url.endsWith('/invites/inv_2')),
    ).toHaveLength(2);
    expect(screen.getByTestId('revoke-token-tok_aaa')).toBeEnabled();
    expect(screen.getByTestId('revoke-invite-inv_1')).toBeEnabled();
  });

  async function issueToken(reply: string, status = 200) {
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

    return posts;
  }

  it.each([undefined, 42, '   '])('shows the standard warning for warning %j', async (warning) => {
    await issueToken(JSON.stringify({ token: 'issued-value', token_record: {}, warning }));
    const panel = await screen.findByTestId('issued-token-panel');
    expect(panel).toHaveTextContent('This token is shown once. Save it securely now.');
    expect(panel).toHaveTextContent('issued-value');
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
    const posts = await issueToken(reply, status);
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
