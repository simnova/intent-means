import { act, screen, waitFor } from '@testing-library/react';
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

const inviteA = {
  id: 'inv_1',
  project_id: 'prj_old',
  project_name: 'Old',
  github_login: 'owner',
  github_user_id: 1,
  role: 'worker',
  invited_by: 'own_9',
  created_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-01-15T00:00:00Z',
};
const inviteB = {
  ...inviteA,
  id: 'inv_2',
  project_id: 'prj_demo',
  project_name: 'Demo',
};
const demoProject = { project_id: 'prj_demo', name: 'Demo', role: 'worker' };

type Snapshot = {
  projects: (typeof demoProject)[];
  pending_invites: (typeof inviteA)[];
};

/** A project-list read held open so the test decides when it lands. */
type HeldRead = { request: Deferred<Response>; snapshot: Snapshot };

/**
 * Fake server state:
 * - the initial GET (before any decision) answers immediately with both
 *   pending invites and no memberships;
 * - POST decline inv_1 / accept inv_2 save immediately, are counted, and
 *   mutate the state (accepting inv_2 joins Demo);
 * - every GET after a decision captures the state at request time — the
 *   snapshot that server would have served — and stays deferred, so the
 *   test controls the order in which responses land.
 */
function installFetch() {
  const state = {
    projects: [] as (typeof demoProject)[],
    pending: [inviteA, inviteB],
    writes: 0,
    declines: 0,
    accepts: 0,
    projectGets: 0,
  };
  const reads: HeldRead[] = [];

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
        state.projectGets += 1;
        const snapshot: Snapshot = {
          projects: [...state.projects],
          pending_invites: [...state.pending],
        };
        if (state.writes === 0) return json(snapshot);
        const request = deferred<Response>();
        reads.push({ request, snapshot });
        return request.promise;
      }
      if (url.includes('/api/ui/admin/invites/inv_1/decline') && method === 'POST') {
        state.writes += 1;
        state.declines += 1;
        state.pending = state.pending.filter((inv) => inv.id !== 'inv_1');
        return json({});
      }
      if (url.includes('/api/ui/admin/invites/inv_2/accept') && method === 'POST') {
        state.writes += 1;
        state.accepts += 1;
        state.pending = state.pending.filter((inv) => inv.id !== 'inv_2');
        state.projects = [demoProject];
        return json({});
      }
      return json({}, 404);
    }),
  );
  return { state, reads };
}

/** Lands a held read and lets its response chain settle inside act. */
async function landRead(read: HeldRead, response: Response) {
  await act(async () => {
    read.request.resolve(response);
  });
  // Absence assertions must run only after the read's promise chain has
  // fully settled, so a retired response cannot land after them.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function readAt(reads: HeldRead[], index: number): HeldRead {
  const read = reads[index];
  if (!read) throw new Error(`No held project read at index ${index}`);
  return read;
}

describe('late personal invite refreshes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('a pre-decision snapshot landing last cannot restore a decided invite or hide the new membership', async () => {
    const user = userEvent.setup();
    const { state, reads } = installFetch();

    openAdmin('/admin');
    expect(await screen.findByTestId('pending-invite-inv_1')).toBeInTheDocument();
    expect(screen.getByTestId('pending-invite-inv_2')).toBeInTheDocument();

    // Decline inv_1, then accept inv_2 while inv_1's refresh is still held.
    await user.click(screen.getByTestId('decline-invite-inv_1'));
    await waitFor(() => expect(reads).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('pending-invite-inv_1')).toBeNull());
    // Row actions stay independent: inv_2 remains actionable throughout.
    expect(screen.getByTestId('accept-invite-inv_2')).toBeEnabled();
    expect(screen.getByTestId('decline-invite-inv_2')).toBeEnabled();

    await user.click(screen.getByTestId('accept-invite-inv_2'));
    await waitFor(() => expect(reads).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId('pending-invite-inv_2')).toBeNull());

    // The held snapshots: inv_1's read predates the accept, inv_2's follows it.
    expect(readAt(reads, 0).snapshot.pending_invites.map((inv) => inv.id)).toEqual(['inv_2']);
    expect(readAt(reads, 0).snapshot.projects).toEqual([]);
    expect(readAt(reads, 1).snapshot.pending_invites).toEqual([]);
    expect(readAt(reads, 1).snapshot.projects).toEqual([demoProject]);

    // The newer list lands first: both invites are gone and Demo is joined.
    await landRead(readAt(reads, 1), json(readAt(reads, 1).snapshot));
    expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(screen.getByText('No pending invites.')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-loading')).not.toBeInTheDocument();

    // The older, pre-accept snapshot lands last and must change nothing.
    await landRead(readAt(reads, 0), json(readAt(reads, 0).snapshot));
    expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pending-invite-inv_2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('accept-invite-inv_2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('decline-invite-inv_2')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-link-prj_demo')).toBeInTheDocument();
    expect(screen.getByText('No pending invites.')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-loading')).not.toBeInTheDocument();
    expect(state.declines).toBe(1);
    expect(state.accepts).toBe(1);
  });

  it('a failed newer refresh followed by a stale success keeps RETRY available without repeating writes', async () => {
    const user = userEvent.setup();
    const { state, reads } = installFetch();

    openAdmin('/admin');
    expect(await screen.findByTestId('pending-invite-inv_1')).toBeInTheDocument();
    expect(screen.getByTestId('pending-invite-inv_2')).toBeInTheDocument();

    await user.click(screen.getByTestId('decline-invite-inv_1'));
    await waitFor(() => expect(reads).toHaveLength(1));
    await user.click(screen.getByTestId('accept-invite-inv_2'));
    await waitFor(() => expect(reads).toHaveLength(2));

    // The newer refresh fails: the saved decision is explained, RETRY offered.
    await landRead(readAt(reads, 1), json({ message: 'refresh failed' }, 500));
    const error = await screen.findByTestId('admin-error');
    expect(error).toHaveTextContent(/decision succeeded/);
    expect(error).toHaveTextContent('could not be refreshed');
    expect(error).toHaveTextContent('refresh failed');
    expect(screen.getByTestId('admin-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-invite-inv_1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pending-invite-inv_2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-loading')).not.toBeInTheDocument();

    // The older snapshot then succeeds, but it is retired: nothing is
    // restored, and the newer refresh's error and RETRY survive it.
    await landRead(readAt(reads, 0), json(readAt(reads, 0).snapshot));
    expect(screen.getByTestId('admin-error')).toHaveTextContent('refresh failed');
    expect(screen.getByTestId('admin-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-invite-inv_2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('accept-invite-inv_2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-loading')).not.toBeInTheDocument();

    // RETRY refreshes inventory only: one read, no repeated decisions.
    const getsBeforeRetry = state.projectGets;
    await user.click(screen.getByTestId('admin-retry'));
    await waitFor(() => expect(reads).toHaveLength(3));
    expect(readAt(reads, 2).snapshot.pending_invites).toEqual([]);
    expect(readAt(reads, 2).snapshot.projects).toEqual([demoProject]);
    await landRead(readAt(reads, 2), json(readAt(reads, 2).snapshot));

    await waitFor(() => expect(screen.queryByTestId('admin-error')).not.toBeInTheDocument());
    expect(screen.getByTestId('project-link-prj_demo')).toBeInTheDocument();
    expect(screen.getByText('No pending invites.')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-invite-inv_2')).not.toBeInTheDocument();
    expect(state.declines).toBe(1);
    expect(state.accepts).toBe(1);
    expect(state.projectGets).toBe(getsBeforeRetry + 1);
  });
});
