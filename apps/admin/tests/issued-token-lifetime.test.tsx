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

describe('issued token lifetime', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('dismisses a shown token and replaces secrets across issuance attempts', async () => {
    const user = userEvent.setup();
    let issueAttempts = 0;
    let rejectThird: ((reason?: unknown) => void) | undefined;
    const issuedTokens: string[] = [];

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
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: issuedTokens.map((_value, index) => ({
              id: `tok_${index + 1}`,
              project_id: 'prj_demo',
              principal_id: 'own_1',
              principal_role: 'owner',
              github_login: 'owner',
              github_user_id: 1,
              expires_at: '2027-01-01T00:00:00Z',
              revoked_at: null,
              status: 'active',
            })),
          });
        }
        if (url.endsWith('/tokens') && method === 'POST') {
          issueAttempts += 1;
          if (issueAttempts === 3) {
            return await new Promise<Response>((_resolve, reject) => {
              rejectThird = reject;
            });
          }
          const token = `SYNTHETIC_TOKEN_${issueAttempts}`;
          issuedTokens.push(token);
          return json({
            token,
            token_record: {
              id: `tok_${issueAttempts}`,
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
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_1');
    expect(screen.getByTestId('copy-issued-token')).toBeInTheDocument();

    await user.click(screen.getByTestId('dismiss-issued-token'));

    expect(screen.queryByTestId('issued-token-value')).not.toBeInTheDocument();
    expect(screen.queryByTestId('copy-issued-token')).not.toBeInTheDocument();

    await user.selectOptions(screen.getByTestId('issue-token-principal'), 'own_1');
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_2');

    await user.selectOptions(screen.getByTestId('issue-token-principal'), 'own_1');
    await user.click(screen.getByTestId('issue-token-submit'));

    await waitFor(() => {
      expect(issueAttempts).toBe(3);
    });
    expect(screen.queryByTestId('issued-token-value')).not.toBeInTheDocument();
    expect(screen.queryByTestId('copy-issued-token')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_2')).not.toBeInTheDocument();

    rejectThird?.(new Error('issuance failed'));

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('issuance failed');
    expect(screen.queryByTestId('issued-token-value')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_2')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_4');
    expect(screen.getAllByTestId('issued-token-value')).toHaveLength(1);
    expect(screen.getByTestId('issued-token-panel')).toHaveTextContent(
      'This token is shown only once. Copy it now.',
    );
    expect(screen.queryByText('SYNTHETIC_TOKEN_2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
  });
});
