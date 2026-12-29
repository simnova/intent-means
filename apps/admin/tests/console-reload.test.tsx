import { App } from '@intentmeans/admin';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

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
 * Fetch stub where the initial console load succeeds immediately and the
 * reload triggered by the page action is held in a deferred promise the
 * test resolves (with a failure) when it chooses.
 */
function stubFetchWithDeferredReload(reload: DeferredResponse, staleHead?: DeferredResponse) {
  let consoleCalls = 0;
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
      consoleCalls += 1;
      return consoleCalls === 1 ? Promise.resolve(json(consoleState)) : reload.promise;
    }
    if (url.includes('/v1/')) {
      return Promise.resolve(json({ ok: true }));
    }
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { consoleCalls: () => consoleCalls };
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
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
  it('owner request-human-proof shows the reload error, keeps console state, and does not reject unhandled', async () => {
    const reload = deferred<Response>();
    const { consoleCalls } = stubFetchWithDeferredReload(reload);
    const unhandled = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      renderAt('/owner');
      const button = await screen.findByTestId('request-human-proof');
      await waitFor(() => expect(button).toBeEnabled());
      expect(screen.getByText(/Open Cage Match/)).toBeInTheDocument();

      await user.click(button);
      // The record_note call succeeded; the follow-up reload is pending.
      await waitFor(() => expect(consoleCalls()).toBe(2));
      expect(screen.queryByRole('alert')).toBeNull();

      await act(async () => {
        reload.resolve(json({ message: 'refresh failed' }, 500));
      });

      expect(await screen.findByRole('alert')).toHaveTextContent('refresh failed');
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
    const { consoleCalls } = stubFetchWithDeferredReload(reload, staleHead);
    const unhandled = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      renderAt('/closer/confirm');
      const button = await screen.findByTestId('simulate-stale-head');
      await waitFor(() => expect(consoleCalls()).toBe(1));

      await user.click(button);
      // The stale-head request is held deferred; resolve it so the reload starts.
      await act(async () => {
        staleHead.resolve(json({ ok: true }));
      });
      await waitFor(() => expect(consoleCalls()).toBe(2));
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
