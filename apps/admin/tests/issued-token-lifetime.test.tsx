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

const members = [
  {
    principal_id: 'mem_a',
    project_id: 'prj_demo',
    role: 'worker',
    github_user_id: 2,
    github_login: 'alice',
    frozen_at: null,
    revoked_at: null,
    status: 'active',
  },
  {
    principal_id: 'mem_b',
    project_id: 'prj_demo',
    role: 'worker',
    github_user_id: 3,
    github_login: 'bob',
    frozen_at: null,
    revoked_at: null,
    status: 'active',
  },
];

describe('issued token lifetime', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('labels each shown token with its recipient across picker changes, replacement, dismissal, and failure', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let issueAttempts = 0;
    let deferNextIssue = false;
    let rejectDeferredIssue: ((reason?: unknown) => void) | undefined;
    const issuedRecords: Array<{
      id: string;
      principal_id: string;
      github_login: string;
    }> = [];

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
              ...members,
            ],
          });
        }
        if (url.endsWith('/tokens') && method === 'GET') {
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: issuedRecords.map((record) => ({
              ...record,
              project_id: 'prj_demo',
              principal_role: 'worker',
              github_user_id: 2,
              expires_at: '2027-01-01T00:00:00Z',
              revoked_at: null,
              status: 'active',
            })),
          });
        }
        if (url.endsWith('/tokens') && method === 'POST') {
          issueAttempts += 1;
          if (deferNextIssue) {
            deferNextIssue = false;
            return await new Promise<Response>((_resolve, reject) => {
              rejectDeferredIssue = reject;
            });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as { principal_id?: string };
          const principalId = body.principal_id ?? 'mem_a';
          const member = members.find((m) => m.principal_id === principalId);
          const token = `SYNTHETIC_TOKEN_${issueAttempts}`;
          issuedRecords.push({
            id: `tok_${issueAttempts}`,
            principal_id: principalId,
            github_login: member?.github_login ?? 'unknown',
          });
          return json({
            token,
            token_record: {
              id: `tok_${issueAttempts}`,
              project_id: 'prj_demo',
              principal_id: principalId,
              principal_role: 'worker',
              github_login: member?.github_login ?? 'unknown',
              github_user_id: member?.github_user_id ?? 2,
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

    // Issue for A: the panel labels the secret with A's principal id.
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_1');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');
    expect(screen.getByTestId('issued-token-panel')).toHaveTextContent(
      'This token is shown only once. Copy it now.',
    );

    // Selecting B in the picker leaves A's secret and label in the panel.
    await user.selectOptions(principalSelect, 'mem_b');
    expect(principalSelect).toHaveValue('mem_b');
    expect(screen.getByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_1');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');
    expect(screen.getByTestId('issued-token-panel')).not.toHaveTextContent('mem_b');

    // Clipboard still copies the secret that is shown (A's).
    await user.click(screen.getByTestId('copy-issued-token'));
    expect(writeText).toHaveBeenCalledWith('SYNTHETIC_TOKEN_1');

    // A successful issuance for B replaces both the secret and the label.
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_2');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_b');
    expect(screen.getByTestId('issued-token-panel')).not.toHaveTextContent('mem_a');
    expect(screen.queryByText('SYNTHETIC_TOKEN_1')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('issued-token-value')).toHaveLength(1);
    expect(screen.getAllByTestId('issued-token-recipient')).toHaveLength(1);

    await user.click(screen.getByTestId('copy-issued-token'));
    expect(writeText).toHaveBeenLastCalledWith('SYNTHETIC_TOKEN_2');

    // Dismissal leaves neither the old label nor the secret in the panel.
    await user.click(screen.getByTestId('dismiss-issued-token'));

    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-recipient')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-value')).not.toBeInTheDocument();
    expect(screen.queryByTestId('copy-issued-token')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_2')).not.toBeInTheDocument();

    // Issue for A again, so a failed replacement has an old panel to clear.
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_3');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');

    // A failed replacement for B leaves neither the old label nor the secret.
    await user.selectOptions(principalSelect, 'mem_b');
    deferNextIssue = true;
    await user.click(screen.getByTestId('issue-token-submit'));

    await waitFor(() => {
      expect(issueAttempts).toBe(4);
    });
    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-recipient')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_3')).not.toBeInTheDocument();

    rejectDeferredIssue?.(new Error('issuance failed'));

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('issuance failed');
    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-recipient')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_3')).not.toBeInTheDocument();

    // Retrying for B (still selected) succeeds with B's label and secret.
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_5');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_b');
    expect(screen.getByTestId('issued-token-panel')).not.toHaveTextContent('mem_a');
    expect(screen.queryByText('SYNTHETIC_TOKEN_3')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
  });
});
