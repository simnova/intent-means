import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const consoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: { principal_id: 'wrk_engineer', role: 'worker' },
  intent: {
    purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
    end_state: 'A deterministic, blueprint-driven encounter factory.',
    constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  },
  locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  bounded_contexts: [],
  ubiquitous_language: [],
  personas: [],
  pull_requests: [
    {
      pr_number: 13,
      head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      head_sha_short: '2a5c992',
      head_branch: 'feat/api-friction-fixes-v2',
      github_repo_id: 1230462619,
      amber: true,
      cleared: false,
      path_group_limit: 2,
      path_groups: [],
      triggered_constraints: [],
      changed_files: [],
    },
  ],
  decisions: [
    {
      id: 'D-1',
      version: 1,
      status: 'awaiting_real_surface',
      question: 'Which live lip-sync tier?',
      proof_attached: false,
      settle_unlocked: false,
      current_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      constraint_ids: ['CON-CLIN-03'],
      contenders: [
        {
          id: 'D-1:opt-1',
          label: 'Cached turns candidate',
          proof_attached: false,
          automated_runs: [],
          human_verdict: null,
        },
      ],
    },
  ],
  receipts: [],
};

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

type DeferredResponse = ReturnType<typeof deferred<Response>>;

/**
 * Fetch stub where initial console loads succeed immediately. After
 * holdReloads(), each load is counted and held in a deferred promise the
 * test resolves (with a failure) when it chooses. StrictMode may run the
 * initial load twice, so only loads after that point are counted.
 */
function stubFetchWithDeferredReload(
  reload: DeferredResponse,
  staleHead?: DeferredResponse,
  initial: unknown = consoleState,
) {
  let holding = false;
  let reloads = 0;
  let recordNoteWrites = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/ui/session')) {
      return Promise.resolve(
        json({ authenticated: false, dogfood: true, oauth_configured: false }),
      );
    }
    if (url.includes('/api/dev/bootstrap')) {
      return Promise.resolve(
        json({
          enabled: true,
          project_id: 'prj_openclinxr',
          personas: {
            engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
            closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
            owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
          },
        }),
      );
    }
    if (url.includes('/api/dev/stale-head')) {
      return staleHead ? staleHead.promise : Promise.resolve(json({ ok: true }));
    }
    if (url.includes('/v1/get_console_state')) {
      if (!holding) return Promise.resolve(json(initial));
      reloads += 1;
      return reload.promise;
    }
    if (url.includes('/v1/record_note')) {
      recordNoteWrites += 1;
      return Promise.resolve(json({ ok: true }));
    }
    if (url.includes('/v1/')) {
      return Promise.resolve(json({ ok: true }));
    }
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    reloads: () => reloads,
    recordNoteWrites: () => recordNoteWrites,
    holdReloads: async () => {
      // Let every initial load finish before holding the next one.
      await flushRejectionTurn();
      holding = true;
    },
  };
}

function renderAt(path: string) {
  return openAdmin(path);
}

function trackUnhandledRejections() {
  const handler = vi.fn((_reason: unknown) => undefined);
  process.on('unhandledRejection', handler);
  return {
    handler,
    stop: () => {
      process.removeListener('unhandledRejection', handler);
    },
  };
}

async function flushRejectionTurn() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('onDone reload failures at page call sites', () => {
  it('owner request-human-proof says the request was recorded when only the refresh fails, keeps console state, and does not reject unhandled', async () => {
    const reload = deferred<Response>();
    const { reloads, recordNoteWrites, holdReloads } = stubFetchWithDeferredReload(reload);
    const unhandled = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      renderAt('/owner');
      const button = await screen.findByTestId('request-human-proof');
      await waitFor(() => expect(button).toBeEnabled());
      expect(screen.getByText(/Open Cage Match/)).toBeInTheDocument();

      await holdReloads();

      await user.click(button);
      // The record_note call succeeded; the follow-up reload is pending.
      await waitFor(() => expect(reloads()).toBe(1));
      expect(screen.queryByRole('alert')).toBeNull();

      await act(async () => {
        reload.resolve(json({ message: 'refresh failed' }, 500));
      });

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('D-1');
      expect(alert).toHaveTextContent('was recorded');
      expect(alert).toHaveTextContent('only the refresh failed');
      expect(alert).toHaveTextContent('refresh failed');
      expect(recordNoteWrites()).toBe(1);
      // Current console state stays visible on failure.
      expect(screen.getByTestId('cage-match-decision')).toHaveTextContent('D-1');
      expect(screen.getByTestId('request-human-proof')).toBeEnabled();

      await flushRejectionTurn();
      expect(unhandled.handler).not.toHaveBeenCalled();
    } finally {
      unhandled.stop();
    }
  });

  it('closer simulate-stale-head shows the reload error, keeps console state, and does not reject unhandled', async () => {
    const reload = deferred<Response>();
    const staleHead = deferred<Response>();
    const { reloads, holdReloads } = stubFetchWithDeferredReload(reload, staleHead);
    const unhandled = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      renderAt('/closer/confirm');
      const button = await screen.findByTestId('simulate-stale-head');
      await holdReloads();

      await user.click(button);
      // The stale-head request is held deferred; resolve it so the reload starts.
      await act(async () => {
        staleHead.resolve(json({ ok: true }));
      });
      await waitFor(() => expect(reloads()).toBe(1));
      expect(screen.queryByRole('alert')).toBeNull();

      await act(async () => {
        reload.resolve(json({ message: 'refresh failed' }, 500));
      });

      expect(await screen.findByRole('alert')).toHaveTextContent('refresh failed');
      // Current console state stays visible on failure.
      expect(screen.getByTestId('sealed-receipt')).toBeInTheDocument();
      expect(screen.getByTestId('simulate-stale-head')).toBeEnabled();

      await flushRejectionTurn();
      expect(unhandled.handler).not.toHaveBeenCalled();
    } finally {
      unhandled.stop();
    }
  });
});

it.each([
  { project: { id: ' ' }, intent: {} },
  { project: { id: 'demo' }, intent: [] },
  { project: null, intent: {} },
])('hides malformed console state %j', async (state) => {
  stubFetchWithDeferredReload(deferred<Response>(), undefined, {
    ...consoleState,
    ...state,
    project: state.project && { ...state.project, name: 'PRIVATE' },
  });
  openAdmin('/owner');
  expect(await screen.findByText('Invalid console response')).toBeInTheDocument();
  expect(document.body.textContent).not.toContain('PRIVATE');
});
