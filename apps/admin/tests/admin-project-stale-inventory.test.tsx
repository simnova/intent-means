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

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function memberRow(principalId: string, projectId = 'prj_demo', revoked = false) {
  return {
    principal_id: principalId,
    project_id: projectId,
    role: 'worker',
    github_user_id: principalId === 'alice' ? 2 : 3,
    github_login: principalId,
    frozen_at: null,
    revoked_at: revoked ? '2026-01-02T00:00:00Z' : null,
    status: revoked ? 'revoked' : 'active',
  };
}

function tokenRow(id: string, projectId = 'prj_demo', revoked = false) {
  return {
    id,
    project_id: projectId,
    principal_id: 'alice',
    github_login: 'alice',
    principal_role: 'worker',
    issued_by: 'own_1',
    created_at: '2026-01-01T00:00:00Z',
    expires_at: '2027-01-01T00:00:00Z',
    revoked_at: revoked ? '2026-01-02T00:00:00Z' : null,
    status: revoked ? 'revoked' : 'active',
  };
}

const demoProjects = {
  projects: [{ project_id: 'prj_demo', name: 'Demo', role: 'owner' }],
  pending_invites: [],
};

function installConcurrentRevokeFetch() {
  const state = {
    removedMembers: new Set<string>(),
    removedTokens: new Set<string>(),
    deletes: [] as string[],
  };
  let holdNextTokensRead = false;
  let heldTokensRead: { request: Deferred<Response>; snapshot: Response } | null = null;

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
        return json(demoProjects);
      }
      if (url.endsWith('/members') && method === 'GET') {
        return json({
          project_id: 'prj_demo',
          viewer_role: 'owner',
          members: ['alice', 'bob'].map((id) =>
            memberRow(id, 'prj_demo', state.removedMembers.has(id)),
          ),
        });
      }
      if (url.endsWith('/tokens') && method === 'GET') {
        const snapshot = json({
          project_id: 'prj_demo',
          viewer_role: 'owner',
          tokens: ['tok_1', 'tok_2'].map((id) =>
            tokenRow(id, 'prj_demo', state.removedTokens.has(id)),
          ),
        });
        if (holdNextTokensRead) {
          holdNextTokensRead = false;
          const request = deferred<Response>();
          heldTokensRead = { request, snapshot };
          return request.promise;
        }
        return snapshot;
      }
      if (url.endsWith('/invites') && method === 'GET') {
        return json({ project_id: 'prj_demo', invites: [] });
      }
      if (url.endsWith('/members/alice') && method === 'DELETE') {
        state.deletes.push('member:alice');
        state.removedMembers.add('alice');
        return json({ ok: true });
      }
      if (url.endsWith('/tokens/tok_1') && method === 'DELETE') {
        state.deletes.push('token:tok_1');
        state.removedTokens.add('tok_1');
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );

  return {
    state,
    holdNextTokensRead() {
      holdNextTokensRead = true;
    },
    heldTokensRead() {
      return heldTokensRead;
    },
  };
}

async function settleMicrotasks() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('AdminProjectPage stale inventory reads', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps both revoked rows revoked when an older refresh lands after a newer one', async () => {
    const user = userEvent.setup();
    const mock = installConcurrentRevokeFetch();
    openAdmin('/admin/projects/prj_demo');

    const memberButton = await screen.findByTestId('revoke-member-alice');
    const tokenButton = await screen.findByTestId('revoke-token-tok_1');

    // The member revoke's refresh reaches the token read; hold that read open
    // with a snapshot taken before the token revoke.
    mock.holdNextTokensRead();
    await user.click(memberButton);
    await waitFor(() => expect(mock.heldTokensRead()).not.toBeNull());
    const held = mock.heldTokensRead();
    if (!held) throw new Error('expected held token read');

    // The token revoke starts a newer refresh that completes first.
    await user.click(tokenButton);
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-member-alice')).not.toBeInTheDocument();
      expect(screen.queryByTestId('revoke-token-tok_1')).not.toBeInTheDocument();
    });
    expect(mock.state.deletes).toEqual(['member:alice', 'token:tok_1']);

    // The older snapshot (tok_1 still active) lands last: it must change nothing.
    await act(async () => {
      held.request.resolve(held.snapshot);
    });
    await settleMicrotasks();

    expect(screen.queryByTestId('revoke-member-alice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('revoke-token-tok_1')).not.toBeInTheDocument();
    const membersTable = screen.getByTestId('members-table');
    expect(within(membersTable).getAllByText('alice')[0]?.closest('tr')).toHaveTextContent(
      'revoked',
    );
    const tokensTable = screen.getByTestId('tokens-table');
    expect(within(tokensTable).getByText('tok_1').closest('tr')).toHaveTextContent('revoked');
    expect(within(tokensTable).getByText('tok_2').closest('tr')).toHaveTextContent('active');
    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
  });

  it('discards a retired read error instead of clearing the current inventory', async () => {
    const user = userEvent.setup();
    const mock = installConcurrentRevokeFetch();
    openAdmin('/admin/projects/prj_demo');

    await screen.findByTestId('revoke-member-alice');
    await screen.findByTestId('revoke-token-tok_1');

    mock.holdNextTokensRead();
    await user.click(screen.getByTestId('revoke-member-alice'));
    await waitFor(() => expect(mock.heldTokensRead()).not.toBeNull());
    const held = mock.heldTokensRead();
    if (!held) throw new Error('expected held token read');

    await user.click(screen.getByTestId('revoke-token-tok_1'));
    await waitFor(() => {
      expect(screen.queryByTestId('revoke-token-tok_1')).not.toBeInTheDocument();
    });

    // The retired read fails late; its error must not replace the live token
    // table with an owner-only error.
    await act(async () => {
      held.request.resolve(json({ message: 'stale tokens failure' }, 500));
    });
    await settleMicrotasks();

    expect(screen.queryByTestId('tokens-owner-only')).not.toBeInTheDocument();
    expect(screen.getByTestId('tokens-table')).toBeInTheDocument();
    expect(screen.queryByTestId('revoke-token-tok_1')).not.toBeInTheDocument();
    const tokensTable = screen.getByTestId('tokens-table');
    expect(within(tokensTable).getByText('tok_1').closest('tr')).toHaveTextContent('revoked');
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
  });

  it('a revoke settling after a mid-write project switch refreshes the newly selected project', async () => {
    const user = userEvent.setup();
    const projects = {
      projects: [
        { project_id: 'prj_alpha', name: 'Alpha', role: 'owner' },
        { project_id: 'prj_beta', name: 'Beta', role: 'owner' },
      ],
      pending_invites: [],
    };
    const inventoryGets: Array<{ project: string; kind: string }> = [];
    const heldMembers: Array<{ project: string; request: Deferred<Response> }> = [];
    let holdMemberReads = false;
    let deleteAlpha: Deferred<Response> | null = null;
    const deletes: string[] = [];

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
          return json(projects);
        }
        const inventoryMatch = url.match(
          /^\/api\/ui\/admin\/projects\/([^/]+)\/(members|tokens|invites)$/,
        );
        if (inventoryMatch && method === 'GET') {
          const project = decodeURIComponent(inventoryMatch[1] ?? '');
          const kind = inventoryMatch[2] ?? '';
          inventoryGets.push({ project, kind });
          if (kind === 'members') {
            if (holdMemberReads) {
              const request = deferred<Response>();
              heldMembers.push({ project, request });
              return request.promise;
            }
            return json({
              project_id: project,
              viewer_role: 'owner',
              members: [memberRow(project === 'prj_alpha' ? 'alice' : 'bob', project)],
            });
          }
          if (kind === 'tokens') {
            return json({ project_id: project, viewer_role: 'owner', tokens: [] });
          }
          return json({ project_id: project, invites: [] });
        }
        if (url.endsWith('/projects/prj_alpha/members/alice') && method === 'DELETE') {
          deletes.push('prj_alpha:alice');
          const request = deferred<Response>();
          deleteAlpha = request;
          return request.promise;
        }
        return json({}, 404);
      }),
    );

    openAdmin('/admin/projects/prj_alpha');
    expect(await screen.findByTestId('revoke-member-alice')).toBeInTheDocument();

    // Start the revoke on Alpha and leave it pending.
    await user.click(screen.getByTestId('revoke-member-alice'));
    await waitFor(() => expect(deletes).toEqual(['prj_alpha:alice']));
    expect(deleteAlpha).not.toBeNull();

    // Switch to Beta while the write is still in flight.
    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_beta');
    expect(await screen.findByRole('heading', { name: 'Project prj_beta' })).toBeInTheDocument();
    expect(await screen.findByTestId('revoke-member-bob')).toBeInTheDocument();
    expect(screen.queryByTestId('revoke-member-alice')).not.toBeInTheDocument();

    // Only inventory reads after the switch are checked.
    inventoryGets.length = 0;
    holdMemberReads = true;

    // The Alpha revoke settles now: its reload must target the selected Beta.
    await act(async () => {
      deleteAlpha?.resolve(json({ ok: true }));
    });
    await waitFor(() => expect(heldMembers.length).toBeGreaterThan(0));
    expect(heldMembers.every((read) => read.project === 'prj_beta')).toBe(true);
    expect(inventoryGets.every((read) => read.project === 'prj_beta')).toBe(true);
    expect(inventoryGets).toContainEqual({ project: 'prj_beta', kind: 'members' });

    holdMemberReads = false;
    for (const read of heldMembers) {
      await act(async () => {
        read.request.resolve(
          json({
            project_id: 'prj_beta',
            viewer_role: 'owner',
            members: [memberRow('bob', 'prj_beta')],
          }),
        );
      });
    }
    await settleMicrotasks();

    // Beta's console remains intact and never shows Alpha's member.
    expect(screen.getByRole('heading', { name: 'Project prj_beta' })).toBeInTheDocument();
    expect(screen.getByTestId('revoke-member-bob')).toBeInTheDocument();
    expect(screen.queryByTestId('revoke-member-alice')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
    expect(inventoryGets.every((read) => read.project === 'prj_beta')).toBe(true);
  });
});
