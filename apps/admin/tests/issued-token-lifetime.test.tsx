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

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

  it('clears the issued panel only when the matching token revocation is confirmed', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let issueAttempts = 0;
    let failNextTokensRefresh = false;
    let rejectNextRevoke = false;
    let deferRevokeId: string | null = null;
    let resolveDeferredRevoke: (() => void) | undefined;
    const issuedRecords: Array<{
      id: string;
      principal_id: string;
      github_login: string;
      status: 'active' | 'revoked';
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
          if (failNextTokensRefresh) {
            failNextTokensRefresh = false;
            return json({ message: 'tokens refresh failed' }, 500);
          }
          return json({
            project_id: 'prj_demo',
            viewer_role: 'owner',
            tokens: issuedRecords.map((record) => ({
              id: record.id,
              principal_id: record.principal_id,
              project_id: 'prj_demo',
              principal_role: 'worker',
              github_login: record.github_login,
              github_user_id: record.principal_id === 'mem_b' ? 3 : 2,
              expires_at: '2027-01-01T00:00:00Z',
              revoked_at: record.status === 'revoked' ? '2026-12-31T00:00:00Z' : null,
              status: record.status,
            })),
          });
        }
        if (url.endsWith('/tokens') && method === 'POST') {
          issueAttempts += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { principal_id?: string };
          const principalId = body.principal_id ?? 'mem_a';
          const member = members.find((m) => m.principal_id === principalId);
          const token = `SYNTHETIC_TOKEN_${issueAttempts}`;
          const id = `tok_${issueAttempts}`;
          issuedRecords.push({
            id,
            principal_id: principalId,
            github_login: member?.github_login ?? 'unknown',
            status: 'active',
          });
          return json({
            token,
            token_record: {
              id,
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
        const tokenRevokeMatch = url.match(/\/tokens\/(tok_\d+)$/);
        if (tokenRevokeMatch && method === 'DELETE') {
          const tokenId = tokenRevokeMatch[1];
          if (deferRevokeId === tokenId) {
            deferRevokeId = null;
            await new Promise<void>((resolve) => {
              resolveDeferredRevoke = resolve;
            });
          }
          if (rejectNextRevoke) {
            rejectNextRevoke = false;
            return json({ message: 'revoke failed' }, 500);
          }
          const record = issuedRecords.find((r) => r.id === tokenId);
          if (record) record.status = 'revoked';
          return json({ ok: true });
        }
        if (url.endsWith('/invites') && method === 'GET') {
          return json({ project_id: 'prj_demo', invites: [] });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');
    const principalSelect = await screen.findByTestId('issue-token-principal');

    // Issue token A (tok_1) and keep the panel visible.
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_1');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');

    // A failed revoke keeps the panel.
    rejectNextRevoke = true;
    await user.click(await screen.findByTestId('revoke-token-tok_1'));
    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('revoke failed');
    expect(screen.getByTestId('issued-token-panel')).toBeInTheDocument();
    expect(screen.getByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_1');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');

    // Revoking a different token for the same principal does not hide this panel.
    // Issue another token for A (tok_2) so tok_1 is a different token for same principal.
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_2');
    // Revoke old tok_1 (different token, same principal) while tok_2 panel is shown.
    await user.click(await screen.findByTestId('revoke-token-tok_1'));
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-token-tok_1')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('issued-token-panel')).toBeInTheDocument();
    expect(screen.getByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_2');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');

    // An older revoke completing after replacement cannot hide a newer token.
    // Start revoking tok_2 (current panel) but defer it.
    deferRevokeId = 'tok_2';
    await user.click(screen.getByTestId('revoke-token-tok_2'));
    await waitFor(() => {
      expect(resolveDeferredRevoke).toBeTypeOf('function');
    });
    // While tok_2 revoke is in flight, issue tok_3 for B (replacement panel).
    await user.selectOptions(principalSelect, 'mem_b');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_3');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_b');
    // Complete the older revoke (tok_2). It must NOT hide tok_3.
    const resolveRevoke = resolveDeferredRevoke;
    resolveRevoke?.();
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-token-tok_2')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('issued-token-panel')).toBeInTheDocument();
    expect(screen.getByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_3');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_b');

    // Confirmed matching revocation clears the panel before refresh, even if refresh fails.
    failNextTokensRefresh = true;
    await user.click(screen.getByTestId('revoke-token-tok_3'));
    await waitFor(() => {
      expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('issued-token-recipient')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-value')).not.toBeInTheDocument();
    expect(screen.queryByTestId('copy-issued-token')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_3')).not.toBeInTheDocument();
    // Refresh failed (tokens GET returned 500) — the error is surfaced, but panel stayed cleared.
    expect(await screen.findByTestId('tokens-owner-only')).toHaveTextContent(
      'tokens refresh failed',
    );

    // Clipboard was never used in this test but the handler is unchanged (sanity: copy still works when panel exists).
    expect(writeText).not.toHaveBeenCalled();
  });

  it('clears the issued panel when its recipient member is removed, but not on failed or unrelated removal', async () => {
    const user = userEvent.setup();

    let issueAttempts = 0;
    let failMembersRefreshAfterRemoval = false;
    let revokeAttempts = 0;
    const firstIssue = deferredResponse();
    const failedRemoval = deferredResponse();
    const issuedRecords: Array<{
      id: string;
      principal_id: string;
      github_login: string;
      status: 'active' | 'revoked';
    }> = [];
    const removedMembers = new Set<string>();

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
          if (failMembersRefreshAfterRemoval) {
            failMembersRefreshAfterRemoval = false;
            return json({ message: 'members refresh failed' }, 500);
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
              ...members.map((m) => ({
                ...m,
                status: removedMembers.has(m.principal_id) ? 'revoked' : 'active',
                revoked_at: removedMembers.has(m.principal_id) ? '2026-01-02T00:00:00Z' : null,
              })),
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
              github_user_id: record.principal_id === 'mem_b' ? 3 : 2,
              expires_at: '2027-01-01T00:00:00Z',
              revoked_at: record.status === 'revoked' ? '2026-01-02T00:00:00Z' : null,
            })),
          });
        }
        if (url.endsWith('/tokens') && method === 'POST') {
          issueAttempts += 1;
          if (issueAttempts === 1) return firstIssue.promise;
          const body = JSON.parse(String(init?.body ?? '{}')) as { principal_id?: string };
          const principalId = body.principal_id ?? 'mem_a';
          const member = members.find((m) => m.principal_id === principalId);
          const token = `SYNTHETIC_TOKEN_${issueAttempts}`;
          issuedRecords.push({
            id: `tok_${issueAttempts}`,
            principal_id: principalId,
            github_login: member?.github_login ?? 'unknown',
            status: 'active',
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
        const memberDelete = url.match(/\/members\/(mem_[ab])$/);
        if (memberDelete && method === 'DELETE') {
          revokeAttempts += 1;
          if (revokeAttempts === 2) return failedRemoval.promise;
          const principalId = memberDelete[1] ?? '';
          removedMembers.add(principalId);
          // Server revokes the recipient's tokens when the member is removed.
          for (const record of issuedRecords) {
            if (record.principal_id === principalId) record.status = 'revoked';
          }
          return json({ ok: true });
        }
        if (url.endsWith('/invites') && method === 'GET') {
          return json({ project_id: 'prj_demo', invites: [] });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');
    const principalSelect = await screen.findByTestId('issue-token-principal');

    const issue = screen.getByTestId('issue-token-submit');
    const revoke = screen.getByTestId('revoke-member-mem_a');
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(issue);
    expect(revoke).toBeDisabled();
    expect(screen.getByTestId('revoke-member-mem_b')).toBeEnabled();
    await user.click(revoke);
    expect(revokeAttempts).toBe(0);
    firstIssue.resolve(json({ message: 'issue failed' }, 500));
    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('issue failed');
    expect(revoke).toBeEnabled();
    expect(issue).toBeEnabled();

    // Retry issuance for member A.
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_2');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');

    // Removing a different member must not hide A's token panel.
    await user.click(screen.getByTestId('revoke-member-mem_b'));
    await waitFor(() => {
      expect(screen.getByText('mem_b').closest('tr')).toHaveTextContent('revoked');
    });
    expect(screen.getByTestId('issued-token-panel')).toBeInTheDocument();
    expect(screen.getByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_2');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');

    // A failed removal of the recipient must preserve the panel.
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(revoke);
    expect(issue).toBeDisabled();
    await user.click(issue);
    fireEvent.submit(issue.closest('form')!);
    expect(issueAttempts).toBe(2);
    failedRemoval.resolve(json({ message: 'revoke failed' }, 500));
    await waitFor(() => expect(issue).toBeEnabled());
    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('revoke failed');
    expect(screen.getByTestId('issued-token-panel')).toBeInTheDocument();
    expect(screen.getByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_2');
    expect(screen.getByTestId('issued-token-recipient')).toHaveTextContent('mem_a');

    // Successful removal of the recipient clears the panel before refresh,
    // even when the post-removal inventory refresh fails.
    failMembersRefreshAfterRemoval = true;
    await user.click(screen.getByTestId('revoke-member-mem_a'));

    await waitFor(() => {
      expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('issued-token-recipient')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-value')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_2')).not.toBeInTheDocument();
    // The failed refresh surfaces an error but does not resurrect the panel.
    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent(
      'members refresh failed',
    );
  });

  it('clears the issued panel when a successful refresh confirms the token was revoked in another session, but keeps the revoked row visible', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let issueAttempts = 0;
    const issuedRecords: Array<{
      id: string;
      principal_id: string;
      github_login: string;
      status: 'active' | 'revoked';
    }> = [];
    const inviteCreates: Array<{ github_login: string; role: string }> = [];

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
              id: record.id,
              principal_id: record.principal_id,
              project_id: 'prj_demo',
              principal_role: 'worker',
              github_login: record.github_login,
              github_user_id: record.principal_id === 'mem_b' ? 3 : 2,
              expires_at: '2027-01-01T00:00:00Z',
              revoked_at: record.status === 'revoked' ? '2026-12-31T00:00:00Z' : null,
              status: record.status,
            })),
          });
        }
        if (url.endsWith('/tokens') && method === 'POST') {
          issueAttempts += 1;
          const body = JSON.parse(String(init?.body ?? '{}')) as { principal_id?: string };
          const principalId = body.principal_id ?? 'mem_a';
          const member = members.find((m) => m.principal_id === principalId);
          const id = `tok_${issueAttempts}`;
          issuedRecords.push({
            id,
            principal_id: principalId,
            github_login: member?.github_login ?? 'unknown',
            status: 'active',
          });
          return json({
            token: `SYNTHETIC_TOKEN_${issueAttempts}`,
            token_record: {
              id,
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
        if (url.endsWith('/invites') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            github_login?: string;
            role?: string;
          };
          inviteCreates.push({ github_login: body.github_login ?? '', role: body.role ?? '' });
          return json({
            invite: {
              id: `inv_${inviteCreates.length}`,
              project_id: 'prj_demo',
              github_login: body.github_login,
              github_user_id: 99,
              role: body.role ?? 'worker',
              closer_scope: null,
              invited_by: 'own_1',
              created_at: '2026-12-31T00:00:00Z',
              expires_at: '2027-01-07T00:00:00Z',
              accepted_at: null,
              accepted_principal_id: null,
              revoked_at: null,
              status: 'pending',
            },
          });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_demo');
    const principalSelect = await screen.findByTestId('issue-token-principal');

    // Issue a token in this tab (session A).
    await user.selectOptions(principalSelect, 'mem_a');
    await user.click(screen.getByTestId('issue-token-submit'));

    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_1');
    expect(screen.getByTestId('copy-issued-token')).toBeInTheDocument();
    expect(screen.getByTestId('issued-token-panel')).toBeInTheDocument();

    // Another session revokes that token; this tab has not refreshed yet.
    const issued = issuedRecords[0];
    expect(issued).toBeDefined();
    if (!issued) throw new Error('expected issued token record');
    issued.status = 'revoked';
    expect(screen.getByTestId('issued-token-value')).toHaveTextContent('SYNTHETIC_TOKEN_1');

    // Creating an invite in this tab triggers a successful inventory refresh (load()).
    await user.type(screen.getByTestId('invite-login'), 'carol');
    await user.click(screen.getByTestId('invite-submit'));

    await waitFor(() => {
      expect(inviteCreates).toHaveLength(1);
    });
    expect(await screen.findByTestId('invite-create-confirmation')).toBeInTheDocument();

    // The refresh saw the token explicitly revoked: the one-time value and copy
    // control are gone, but the revoked row remains visible in the token list.
    await waitFor(() => {
      expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('issued-token-value')).not.toBeInTheDocument();
    expect(screen.queryByTestId('copy-issued-token')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC_TOKEN_1')).not.toBeInTheDocument();

    const tokenRow = screen.getByText('tok_1').closest('tr');
    expect(tokenRow).not.toBeNull();
    expect(tokenRow).toHaveTextContent('revoked');
    expect(tokenRow).toHaveTextContent('mem_a');
  });
});
