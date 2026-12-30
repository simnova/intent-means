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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Kind = 'member' | 'token' | 'invite';

const config: Record<
  Kind,
  {
    label: string;
    ids: [string, string];
    testIds: (id: string) => string;
    aria: (id: string) => string;
    matchDelete: (url: string, method: string, id: string) => boolean;
    rows: (ids: [string, string], removed: Set<string>) => unknown[];
  }
> = {
  member: {
    label: 'member',
    ids: ['alice', 'bob'],
    testIds: (id) => `revoke-member-${id}`,
    aria: (id) => `REVOKE member ${id}`,
    matchDelete: (url, method, id) =>
      method === 'DELETE' && url.endsWith(`/members/${encodeURIComponent(id)}`),
    rows: (ids, removed) =>
      ids
        .filter((id) => !removed.has(id))
        .map((id, index) => ({
          principal_id: id,
          project_id: 'prj_demo',
          role: 'worker',
          github_user_id: index + 10,
          github_login: id,
          frozen_at: null,
          revoked_at: null,
          status: 'active',
        })),
  },
  token: {
    label: 'token',
    ids: ['tok_1', 'tok_2'],
    testIds: (id) => `revoke-token-${id}`,
    aria: (id) => `REVOKE token ${id}`,
    matchDelete: (url, method, id) =>
      method === 'DELETE' && url.endsWith(`/tokens/${encodeURIComponent(id)}`),
    rows: (ids, removed) =>
      ids
        .filter((id) => !removed.has(id))
        .map((id, index) => ({
          id,
          project_id: 'prj_demo',
          principal_id: `p_${index + 1}`,
          github_login: index === 0 ? 'alice' : 'bob',
          principal_role: 'worker',
          issued_by: 'own_1',
          created_at: '2026-01-01T00:00:00Z',
          expires_at: '2027-01-01T00:00:00Z',
          revoked_at: null,
          status: 'active',
        })),
  },
  invite: {
    label: 'invite',
    ids: ['inv_1', 'inv_2'],
    testIds: (id) => `revoke-invite-${id}`,
    aria: (id) => `REVOKE invite ${id} (${id === 'inv_1' ? 'alice' : 'bob'})`,
    matchDelete: (url, method, id) =>
      method === 'DELETE' && url.endsWith(`/invites/${encodeURIComponent(id)}`),
    rows: (ids, removed) =>
      ids
        .filter((id) => !removed.has(id))
        .map((id, index) => ({
          id,
          project_id: 'prj_demo',
          github_login: index === 0 ? 'alice' : 'bob',
          github_user_id: index + 10,
          role: 'worker',
          closer_scope: null,
          invited_by: 'own_1',
          created_at: '2026-01-01T00:00:00Z',
          expires_at: '2026-01-15T00:00:00Z',
          accepted_at: null,
          accepted_principal_id: null,
          revoked_at: null,
          status: 'pending',
        })),
  },
};

function installFetch(kind: Kind) {
  const c = config[kind];
  const removed = new Set<string>();
  const deletes: string[] = [];
  let deleteResponse: (() => Promise<Response>) | null = null;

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
          members: config.member.rows(config.member.ids, kind === 'member' ? removed : new Set()),
        });
      }
      if (url.endsWith('/tokens') && method === 'GET') {
        return json({
          project_id: 'prj_demo',
          viewer_role: 'owner',
          tokens: config.token.rows(config.token.ids, kind === 'token' ? removed : new Set()),
        });
      }
      if (url.endsWith('/invites') && method === 'GET') {
        return json({
          project_id: 'prj_demo',
          invites: config.invite.rows(config.invite.ids, kind === 'invite' ? removed : new Set()),
        });
      }

      for (const id of c.ids) {
        if (c.matchDelete(url, method, id)) {
          deletes.push(id);
          if (deleteResponse) return deleteResponse();
          removed.add(id);
          return json({ ok: true });
        }
      }

      return json({}, 404);
    }),
  );

  return {
    deletes,
    setDeleteResponse(fn: (() => Promise<Response>) | null) {
      deleteResponse = fn;
    },
    markRemoved(id: string) {
      removed.add(id);
    },
  };
}

async function openProjectPage() {
  openAdmin('/admin/projects/prj_demo');
  await screen.findByTestId('members-table');
}

describe('project revoke pending state', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  for (const kind of ['member', 'token', 'invite'] as const) {
    it(`guards ${kind} revoke by kind+id: one mutation while pending, another row usable, retry after rejection`, async () => {
      const c = config[kind];
      const [idA, idB] = c.ids;
      const mock = installFetch(kind);
      const user = userEvent.setup();
      await openProjectPage();

      const buttonA = await screen.findByTestId(c.testIds(idA));
      const buttonB = screen.getByTestId(c.testIds(idB));

      // First attempt: defer the DELETE so we can observe the pending window.
      const first = deferred<Response>();
      mock.setDeleteResponse(() => first.promise);

      await user.click(buttonA);

      await waitFor(() => {
        expect(mock.deletes).toEqual([idA]);
      });

      // Repeated activation while pending sends no extra mutation.
      fireEvent.click(buttonA);
      fireEvent.click(buttonA);
      expect(mock.deletes).toEqual([idA]);

      // Only the pending action is disabled; its accessible name is preserved.
      expect(buttonA).toBeDisabled();
      expect(buttonA).toHaveAccessibleName(c.aria(idA));
      expect(buttonB).not.toBeDisabled();
      expect(buttonB).toHaveAccessibleName(c.aria(idB));

      // Reject the in-flight mutation: error is shown and retry is possible.
      first.resolve(json({ message: `${c.label} revoke failed` }, 500));

      await waitFor(() => {
        expect(screen.getByTestId('admin-project-error')).toHaveTextContent(
          `${c.label} revoke failed`,
        );
      });
      expect(buttonA).not.toBeDisabled();
      expect(buttonA).toHaveAccessibleName(c.aria(idA));

      // Another row remained usable the whole time.
      expect(buttonB).not.toBeDisabled();

      // Retry succeeds and refreshes the list (row A removed).
      mock.setDeleteResponse(null);
      await user.click(buttonA);

      await waitFor(() => {
        expect(mock.deletes).toEqual([idA, idA]);
      });
      await waitFor(() => {
        expect(screen.queryByTestId(c.testIds(idA))).not.toBeInTheDocument();
      });
      expect(screen.getByTestId(c.testIds(idB))).toBeInTheDocument();
    });
  }
});
