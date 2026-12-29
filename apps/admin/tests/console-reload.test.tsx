import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const consoleRequests: Array<Deferred<Response>> = [];

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeConsoleState(projectName: string) {
  return {
    project: { id: `prj_${projectName.toLowerCase()}`, name: projectName },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      purpose: `${projectName} purpose.`,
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
        head_branch: 'feat/test',
        github_repo_id: 123,
        amber: false,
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
        surface: 'quest3-webxr-runtime',
        question: 'Which contender?',
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: 'D-1:opt-1',
        verified_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        current_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        constraint_ids: ['CON-CLIN-03'],
        contenders: [
          {
            id: 'D-1:opt-1',
            label: 'Contender 1',
            proof_attached: true,
            automated_runs: [],
            human_verdict: null,
          },
        ],
      },
    ],
    receipts: [],
    // Settlement stays locked unless the surface names an accepted evidence kind.
    profile: { surfaces: [{ id: 'quest3-webxr-runtime', accepted_kinds: ['trace'] }] },
  };
}

function requestAt(index: number) {
  const request = consoleRequests[index];
  if (!request) throw new Error(`No console request at index ${index}`);
  return request;
}

async function resolveConsoleAt(index: number, projectName: string) {
  await act(async () => {
    requestAt(index).resolve(json(makeConsoleState(projectName)));
  });
}

async function rejectConsoleAt(index: number, message: string) {
  await act(async () => {
    requestAt(index).reject(new Error(message));
  });
}

async function flushUnhandledRejections() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

function trackUnhandledRejections() {
  const reasons: unknown[] = [];
  const listener = (event: PromiseRejectionEvent) => {
    reasons.push(event.reason);
    event.preventDefault();
  };
  window.addEventListener('unhandledrejection', listener);
  return {
    reasons,
    stop: () => window.removeEventListener('unhandledrejection', listener),
  };
}

function renderAt(path: string) {
  return openAdmin(path);
}

async function renderWithInitialState(path: string, projectName: string) {
  renderAt(path);
  await waitFor(() => expect(consoleRequests.length).toBeGreaterThan(0));
  // StrictMode may run the initial load twice. Answer every initial request and count
  // them as one, so index 1 is the first request a test itself causes.
  await flushUnhandledRejections();
  for (const index of consoleRequests.keys()) {
    await resolveConsoleAt(index, projectName);
  }
  consoleRequests.splice(1);
}

function expectProjectShown(projectName: string) {
  expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent(`Project ${projectName}.`);
}

beforeEach(() => {
  consoleRequests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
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
            self_model: {
              project_id: 'prj_intentmeans',
              repo_full_name: 'simnova/intent-means',
              seed_key: 'intentmeans-self-model',
              owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'im-own' },
              engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'im-eng' },
            },
          }),
        );
      }
      if (url.includes('/v1/get_console_state')) {
        const request = deferred<Response>();
        consoleRequests.push(request);
        return request.promise;
      }
      if (url.includes('/v1/')) {
        return Promise.resolve(json({ ok: true }));
      }
      return Promise.resolve(json({}, 404));
    }),
  );
});

describe('console reload ordering and switch failures', () => {
  it('keeps the newest switch result when the previous response resolves last', async () => {
    const user = userEvent.setup();
    await renderWithInitialState('/', 'InitialProject');
    expectProjectShown('InitialProject');

    await user.click(screen.getByTestId('persona-closer'));
    await waitFor(() => expect(consoleRequests).toHaveLength(2));
    // The previous project's state is cleared before the switch fetch settles.
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent('InitialProject');

    await user.click(screen.getByTestId('persona-owner'));
    await waitFor(() => expect(consoleRequests).toHaveLength(3));

    await resolveConsoleAt(2, 'ProjectB');
    await waitFor(() => expectProjectShown('ProjectB'));

    await resolveConsoleAt(1, 'ProjectA');
    expectProjectShown('ProjectB');
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent('ProjectA.');
    expect(screen.getByTestId('session-status')).toHaveTextContent('Local dogfood mode');
  });

  it('ignores a late failure from the previous switch without showing an error', async () => {
    const tracker = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      await renderWithInitialState('/', 'InitialProject');

      await user.click(screen.getByTestId('persona-closer'));
      await waitFor(() => expect(consoleRequests).toHaveLength(2));

      await user.click(screen.getByTestId('persona-owner'));
      await waitFor(() => expect(consoleRequests).toHaveLength(3));

      await resolveConsoleAt(2, 'ProjectB');
      await waitFor(() => expectProjectShown('ProjectB'));

      await rejectConsoleAt(1, 'late failure from A');
      await flushUnhandledRejections();

      expectProjectShown('ProjectB');
      expect(screen.getByTestId('session-status')).toHaveTextContent('Local dogfood mode');
      expect(screen.getByTestId('session-status')).not.toHaveTextContent('late failure from A');
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  it('shows the error and none of the previous project data when a switch fails', async () => {
    const tracker = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      await renderWithInitialState('/', 'AlphaProject');
      expectProjectShown('AlphaProject');

      await user.click(screen.getByTestId('project-intentmeans'));
      await waitFor(() => expect(consoleRequests).toHaveLength(2));
      expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent('AlphaProject');

      await rejectConsoleAt(1, 'switch exploded');
      await waitFor(() =>
        expect(screen.getByTestId('session-status')).toHaveTextContent('switch exploded'),
      );
      await flushUnhandledRejections();

      expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent('AlphaProject');
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  it('clears a switch error on the next successful switch', async () => {
    const tracker = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      await renderWithInitialState('/', 'AlphaProject');

      await user.click(screen.getByTestId('persona-closer'));
      await waitFor(() => expect(consoleRequests).toHaveLength(2));
      await rejectConsoleAt(1, 'first switch failed');
      await waitFor(() =>
        expect(screen.getByTestId('session-status')).toHaveTextContent('first switch failed'),
      );

      await user.click(screen.getByTestId('persona-owner'));
      await waitFor(() => expect(consoleRequests).toHaveLength(3));
      await resolveConsoleAt(2, 'ProjectB');

      await waitFor(() => expectProjectShown('ProjectB'));
      expect(screen.getByTestId('session-status')).toHaveTextContent('Local dogfood mode');
      expect(screen.getByTestId('session-status')).not.toHaveTextContent('first switch failed');
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });

  it('keeps the current state visible when an onDone refresh fails', async () => {
    const tracker = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      await renderWithInitialState('/owner/settle', 'AlphaProject');
      await waitFor(() => expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-1'));

      await user.click(screen.getByTestId('settle-review-surface-choice-web-reviewed'));
      await user.click(screen.getByTestId('confirm-record-charter'));
      await waitFor(() => expect(consoleRequests).toHaveLength(2));

      // The refresh has not settled; the pre-refresh state must still be visible.
      expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-1');

      await rejectConsoleAt(1, 'refresh exploded');
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('refresh exploded'));
      await flushUnhandledRejections();

      expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-1');
      expect(screen.getByTestId('session-status')).toHaveTextContent('Local dogfood mode');
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });
});
