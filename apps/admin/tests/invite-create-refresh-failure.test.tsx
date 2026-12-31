import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type RefreshTarget = 'members' | 'projects' | 'tokens' | 'invites';

const memberRow = {
  principal_id: 'own_1',
  project_id: 'prj_demo',
  role: 'owner',
  github_user_id: 1,
  github_login: 'owner',
  frozen_at: null,
  revoked_at: null,
  status: 'active',
};

function inviteRow(overrides: Partial<Record<string, unknown>> = {}) {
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

/**
 * Fake server: the invite inventory is kept per project so a switcher change
 * never serves one project's invites under another project's id. A successful
 * create POST is counted and armed with one failing GET of `failRefreshTarget`,
 * so the refresh after the create fails exactly once and RETRY can recover.
 */
function installFetch(options?: {
  failRefreshTarget?: RefreshTarget;
  invitePost?: () => Promise<Response> | undefined;
}) {
  const target = options?.failRefreshTarget;
  const state = {
    invites: [] as Array<ReturnType<typeof inviteRow>>,
    posts: 0,
    // Armed by a successful create; consumed by the next GET of the target.
    failNextTargetGet: false,
  };

  const failOnce = (kind: RefreshTarget): boolean => {
    if (!state.failNextTargetGet || kind !== target) return false;
    state.failNextTargetGet = false;
    return true;
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url.includes('/api/ui/session')) {
        return json({
          authenticated: true,
          dogfood: false,
          oauth_configured: true,
          user: { login: 'owner', github_user_id: 1 },
        });
      }
      if (url.includes('/api/dev/bootstrap')) return json({}, 404);

      if (url.endsWith('/invites') && method === 'POST') {
        state.posts += 1;
        const override = options?.invitePost?.();
        if (override) return override;
        const posted = body as { github_login: string; role: string };
        const projectId = decodeURIComponent(
          url.match(/^\/api\/ui\/admin\/projects\/([^/]+)\/invites$/)?.[1] ?? '',
        );
        const created = inviteRow({
          id: `inv_${state.posts}`,
          project_id: projectId,
          github_login: posted.github_login,
          role: posted.role,
        });
        state.invites.push(created);
        // Arm the refresh failure only after the create, so the initial load succeeds.
        state.failNextTargetGet = target !== undefined;
        return json({ invite: created }, 201);
      }

      if (method === 'GET') {
        const inventoryMatch = url.match(
          /^\/api\/ui\/admin\/projects\/([^/]+)\/(members|tokens|invites)$/,
        );
        if (inventoryMatch) {
          const projectId = decodeURIComponent(inventoryMatch[1] ?? '');
          const kind = inventoryMatch[2] ?? '';
          if (kind === 'members') {
            if (failOnce('members')) return json({ message: 'members refresh failed' }, 500);
            return json({
              project_id: projectId,
              viewer_role: 'owner',
              members: [{ ...memberRow, project_id: projectId }],
            });
          }
          if (kind === 'tokens') {
            if (failOnce('tokens')) return json({ message: 'tokens refresh failed' }, 500);
            return json({ project_id: projectId, viewer_role: 'owner', tokens: [] });
          }
          if (failOnce('invites')) return json({ message: 'invites refresh failed' }, 500);
          return json({
            project_id: projectId,
            invites: state.invites.filter((inv) => inv.project_id === projectId),
          });
        }
        if (url.endsWith('/api/ui/admin/projects')) {
          if (failOnce('projects')) return json({ message: 'projects refresh failed' }, 500);
          return json({
            projects: [
              { project_id: 'prj_demo', name: 'Demo', role: 'owner' },
              { project_id: 'prj_other', name: 'Other', role: 'owner' },
            ],
            pending_invites: [],
          });
        }
      }
      return json({}, 404);
    }),
  );

  return { state };
}

const ERROR_SURFACE: Record<RefreshTarget, { testId: string; message: string }> = {
  members: { testId: 'admin-project-error', message: 'members refresh failed' },
  projects: { testId: 'project-switcher-error', message: 'projects refresh failed' },
  tokens: { testId: 'tokens-owner-only', message: 'tokens refresh failed' },
  invites: { testId: 'invites-owner-only', message: 'invites refresh failed' },
};

async function renderProjectPage() {
  openAdmin('/admin/projects/prj_demo');
  return screen.findByTestId('invite-login');
}

async function submitInvite(user: ReturnType<typeof userEvent.setup>, login: string) {
  await user.type(screen.getByTestId('invite-login'), login);
  await user.click(screen.getByTestId('invite-submit'));
}

describe('project invite create when the inventory refresh fails', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['members', 'projects', 'tokens', 'invites'] as const)(
    '%s GET failure after a successful create: confirmation stays with the error and RETRY re-reads with one POST total',
    async (target) => {
      const { state } = installFetch({ failRefreshTarget: target });
      const user = userEvent.setup();
      await renderProjectPage();
      await submitInvite(user, 'alice');

      // The POST succeeded: the confirmation names login, role, and project.
      const confirmation = await screen.findByTestId('invite-create-confirmation');
      expect(confirmation).toHaveAttribute('role', 'status');
      expect(confirmation).toHaveTextContent('alice');
      expect(confirmation).toHaveTextContent('worker');
      expect(confirmation).toHaveTextContent('prj_demo');
      expect(confirmation).not.toHaveTextContent('would create a second invite');
      expect(state.posts).toBe(1);

      // The create is saved, so the form cleared even though the refresh failed.
      expect(screen.getByTestId('invite-login')).toHaveValue('');

      // The refresh error stays visible next to the confirmation.
      expect(await screen.findByTestId(ERROR_SURFACE[target].testId)).toHaveTextContent(
        ERROR_SURFACE[target].message,
      );
      expect(screen.getByTestId('invite-create-confirmation')).toBeInTheDocument();
      expect(screen.getByTestId('invite-refresh-retry')).toBeEnabled();
      // The confirmed invite already offers its retry; the top-level error
      // card must not offer a second one for the same failed refresh.
      expect(screen.queryByTestId('admin-project-retry')).not.toBeInTheDocument();

      // RETRY only re-reads the lists; the invite is never posted again.
      await user.click(screen.getByTestId('invite-refresh-retry'));
      await waitFor(() => {
        expect(screen.queryByTestId(ERROR_SURFACE[target].testId)).not.toBeInTheDocument();
      });
      expect(state.posts).toBe(1);

      // The retry recovered the invite inventory.
      expect(
        await within(screen.getByTestId('invites-table')).findByText('alice'),
      ).toBeInTheDocument();
      // The confirmation still names the created invite; the retry offer is gone.
      expect(screen.getByTestId('invite-create-confirmation')).toHaveTextContent('alice');
      expect(screen.queryByTestId('invite-refresh-retry')).not.toBeInTheDocument();
    },
  );

  it('a failed POST preserves the draft and shows no success', async () => {
    let resolvePost!: (value: Response) => void;
    const postPromise = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    const { state } = installFetch({ invitePost: () => postPromise });
    const user = userEvent.setup();
    await renderProjectPage();
    await submitInvite(user, 'alice');

    await act(async () => {
      resolvePost(json({ message: 'create failed' }, 500));
    });

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent('create failed');
    // No success: the draft stays for a corrected retry.
    expect(screen.queryByTestId('invite-create-confirmation')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invite-refresh-retry')).not.toBeInTheDocument();
    expect(screen.getByTestId('invite-login')).toHaveValue('alice');
    expect(screen.getByTestId('invite-login')).not.toBeDisabled();
    expect(screen.getByTestId('invite-submit')).toBeEnabled();
    expect(state.posts).toBe(1);
  });

  it('clears a stale confirmation on the next submission and confirms the new login', async () => {
    let resolveSecondPost!: (value: Response) => void;
    const secondPost = new Promise<Response>((resolve) => {
      resolveSecondPost = resolve;
    });
    let postAttempts = 0;
    const { state } = installFetch({
      invitePost: () => {
        postAttempts += 1;
        return postAttempts === 2 ? secondPost : undefined;
      },
    });
    const user = userEvent.setup();
    await renderProjectPage();
    await submitInvite(user, 'alice');

    expect(await screen.findByTestId('invite-create-confirmation')).toHaveTextContent('alice');

    // The next submission supersedes the earlier confirmation while it runs.
    await submitInvite(user, 'bob');
    await waitFor(() => {
      expect(screen.queryByTestId('invite-create-confirmation')).not.toBeInTheDocument();
    });
    expect(state.posts).toBe(2);

    // The second create succeeds: the confirmation names only bob.
    await act(async () => {
      resolveSecondPost(json({ invite: inviteRow({ id: 'inv_2', github_login: 'bob' }) }, 201));
    });
    const confirmation = await screen.findByTestId('invite-create-confirmation');
    expect(confirmation).toHaveTextContent('bob');
    expect(confirmation).not.toHaveTextContent('alice');
    expect(state.posts).toBe(2);
  });

  it('keeps the confirmation scoped to the project it was created in', async () => {
    installFetch();
    const user = userEvent.setup();
    await renderProjectPage();
    await submitInvite(user, 'alice');

    expect(await screen.findByTestId('invite-create-confirmation')).toHaveTextContent('prj_demo');

    // Switching projects must not carry the confirmation over.
    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_other');
    expect(await screen.findByRole('heading', { name: 'Project prj_other' })).toBeInTheDocument();
    expect(screen.queryByTestId('invite-create-confirmation')).not.toBeInTheDocument();

    // Switching back does not resurrect the stale confirmation either, even
    // though the recovered invite inventory legitimately lists alice again.
    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_demo');
    expect(await screen.findByRole('heading', { name: 'Project prj_demo' })).toBeInTheDocument();
    expect(screen.queryByTestId('invite-create-confirmation')).not.toBeInTheDocument();
    expect(
      await within(screen.getByTestId('invites-table')).findByText('alice'),
    ).toBeInTheDocument();
  });
});
