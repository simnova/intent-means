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

const openClinXrCharter = {
  purpose: 'OpenClinXR anchors clinical simulation to operator-owned intent.',
  end_state: 'Clinical teams settle Quest 3 evidence against a pinned charter.',
  outcomes: [
    { id: 'O-XR-SAFETY', observable: 'Quest 3 runtime keeps clinical safety boundaries visible.' },
    { id: 'O-XR-PROOF', observable: 'Pinned headset proof settles runtime decisions.' },
  ],
  forbidden: ['silent headset drift', 'unreviewed clinical override'],
  unlocked: ['quest3 runtime rehearsal', 'pinned operator evidence'],
};

const intentMeansCharter = {
  purpose: 'IntentMeans keeps software intent inspectable and human-sealed.',
  end_state: 'Teams inspect Durable Intent and seal only SHA-pinned human verdicts.',
  outcomes: [
    { id: 'O-IM-INSPECT', observable: 'Teams inspect durable intent and bounded context maps.' },
    { id: 'O-IM-SEAL', observable: 'Only SHA-pinned human verdicts strike Signal Green.' },
  ],
  forbidden: ['borrowed legitimacy', 'silent charter mutation'],
  unlocked: ['advisory harness runs', 'human-role browser dogfooding'],
};

type Charter = {
  purpose?: string;
  end_state?: string;
  outcomes?: Array<{ id: string; observable: string }>;
  forbidden?: string[];
  unlocked?: string[];
};

function makeConsoleState(project: { id: string; name: string; intent: Charter }) {
  return {
    project: { id: project.id, name: project.name },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      purpose: project.intent.purpose ?? '',
      end_state: project.intent.end_state,
      constraints: [],
      outcomes: project.intent.outcomes,
      forbidden: project.intent.forbidden,
      unlocked: project.intent.unlocked,
    },
    locked_constraints: [],
    bounded_contexts: [],
    ubiquitous_language: [],
    personas: [],
    pull_requests: [],
    decisions: [],
    receipts: [],
    profile: { surfaces: [] },
  };
}

function requestAt(index: number) {
  const request = consoleRequests[index];
  if (!request) throw new Error(`No console request at index ${index}`);
  return request;
}

async function resolveConsoleAt(
  index: number,
  project: { id: string; name: string; intent: Charter },
) {
  await act(async () => {
    requestAt(index).resolve(json(makeConsoleState(project)));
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

function expectCharterPresent(charter: Required<Charter>) {
  expect(screen.getByTestId('state-map-purpose')).toHaveTextContent(charter.purpose);
  expect(screen.getByTestId('state-map-end-state')).toHaveTextContent(charter.end_state);
  for (const outcome of charter.outcomes) {
    expect(screen.getByTestId('state-map-outcomes')).toHaveTextContent(outcome.id);
    expect(screen.getByTestId('state-map-outcomes')).toHaveTextContent(outcome.observable);
  }
  for (const item of charter.forbidden) {
    expect(screen.getByTestId('state-map-forbidden')).toHaveTextContent(item);
  }
  for (const item of charter.unlocked) {
    expect(screen.getByTestId('state-map-unlocked')).toHaveTextContent(item);
  }
}

function expectCharterAbsent(charter: Required<Charter>) {
  expect(screen.queryByText(charter.purpose)).not.toBeInTheDocument();
  expect(screen.queryByText(charter.end_state)).not.toBeInTheDocument();
  for (const outcome of charter.outcomes) {
    expect(screen.queryByText(outcome.id)).not.toBeInTheDocument();
    expect(screen.queryByText(outcome.observable)).not.toBeInTheDocument();
  }
  for (const item of charter.forbidden) {
    expect(screen.queryByText(item)).not.toBeInTheDocument();
  }
  for (const item of charter.unlocked) {
    expect(screen.queryByText(item)).not.toBeInTheDocument();
  }
}

beforeEach(() => {
  consoleRequests.length = 0;
  sessionStorage.clear();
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

describe('State Map project switch isolation', () => {
  it('clears old charter while pending and shows only the supplied sections of the next project', async () => {
    const user = userEvent.setup();
    openAdmin('/map');

    await waitFor(() => expect(consoleRequests.length).toBeGreaterThan(0));
    // StrictMode may run the initial load twice. Resolve every initial request.
    for (const index of consoleRequests.keys()) {
      await resolveConsoleAt(index, {
        id: 'prj_openclinxr',
        name: 'OpenClinXR',
        intent: openClinXrCharter,
      });
    }
    const initialCount = consoleRequests.length;

    await waitFor(() => expectCharterPresent(openClinXrCharter));

    await user.click(screen.getByTestId('project-intentmeans'));
    await waitFor(() => expect(consoleRequests.length).toBeGreaterThan(initialCount));

    // While the switch is pending, no previous charter value may remain on the map.
    expectCharterAbsent(openClinXrCharter);
    expect(screen.queryByTestId('state-map-purpose')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-map-end-state')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-map-outcomes')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-map-forbidden')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-map-unlocked')).not.toBeInTheDocument();

    // Resolve with a partial second charter: only purpose and outcomes are supplied.
    const partialIntentMeans: Charter = {
      purpose: intentMeansCharter.purpose,
      outcomes: intentMeansCharter.outcomes,
    };
    await resolveConsoleAt(initialCount, {
      id: 'prj_intentmeans',
      name: 'IntentMeans',
      intent: partialIntentMeans,
    });

    await waitFor(() =>
      expect(screen.getByTestId('state-map-purpose')).toHaveTextContent(intentMeansCharter.purpose),
    );
    expect(screen.getByTestId('state-map-outcomes')).toHaveTextContent('O-IM-INSPECT');
    expect(screen.getByTestId('state-map-outcomes')).toHaveTextContent(
      'Teams inspect durable intent and bounded context maps.',
    );
    expect(screen.getByTestId('state-map-outcomes')).toHaveTextContent('O-IM-SEAL');

    // Omitted sections must not appear.
    expect(screen.queryByTestId('state-map-end-state')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-map-forbidden')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-map-unlocked')).not.toBeInTheDocument();

    // No OpenClinXR charter value may leak into the IntentMeans view.
    expectCharterAbsent(openClinXrCharter);
  });

  it('shows a visible error and no previous charter when the switch fails', async () => {
    const tracker = trackUnhandledRejections();
    try {
      const user = userEvent.setup();
      openAdmin('/map');

      await waitFor(() => expect(consoleRequests.length).toBeGreaterThan(0));
      for (const index of consoleRequests.keys()) {
        await resolveConsoleAt(index, {
          id: 'prj_openclinxr',
          name: 'OpenClinXR',
          intent: openClinXrCharter,
        });
      }
      const initialCount = consoleRequests.length;
      await waitFor(() => expectCharterPresent(openClinXrCharter));

      await user.click(screen.getByTestId('project-intentmeans'));
      await waitFor(() => expect(consoleRequests.length).toBeGreaterThan(initialCount));

      // Previous charter is cleared before the failed response settles.
      expectCharterAbsent(openClinXrCharter);

      await rejectConsoleAt(initialCount, 'switch exploded');
      await waitFor(() =>
        expect(screen.getByTestId('session-status')).toHaveTextContent('switch exploded'),
      );
      await flushUnhandledRejections();

      // The error is visible and no previous charter is rendered.
      expect(screen.getByTestId('session-status')).toHaveTextContent('switch exploded');
      expectCharterAbsent(openClinXrCharter);
      expect(screen.queryByTestId('state-map-purpose')).not.toBeInTheDocument();
      expect(screen.queryByTestId('state-map-end-state')).not.toBeInTheDocument();
      expect(screen.queryByTestId('state-map-outcomes')).not.toBeInTheDocument();
      expect(screen.queryByTestId('state-map-forbidden')).not.toBeInTheDocument();
      expect(screen.queryByTestId('state-map-unlocked')).not.toBeInTheDocument();
      expect(tracker.reasons).toEqual([]);
    } finally {
      tracker.stop();
    }
  });
});
