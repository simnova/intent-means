import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const consoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 9 },
  viewer: { principal_id: 'own_patrick', role: 'owner' },
  intent: { purpose: 'Practice.', end_state: 'Practice safely.', constraints: [] },
  locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  profile: { surfaces: [] },
  personas: [],
  pull_requests: [],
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
    {
      id: 'D-2',
      version: 1,
      status: 'awaiting_real_surface',
      question: 'Which capture path?',
      proof_attached: false,
      settle_unlocked: false,
      current_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      constraint_ids: ['CON-CLIN-03'],
      contenders: [
        {
          id: 'D-2:opt-1',
          label: 'Phone capture candidate',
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

function stubFetch(options?: {
  recordNote?: DeferredResponse[];
  getConsoleState?: DeferredResponse[];
  state?: typeof consoleState;
}) {
  const recordNoteBodies: unknown[] = [];
  const recordNoteQueue = [...(options?.recordNote ?? [])];
  const consoleStateQueue = [...(options?.getConsoleState ?? [])];
  const state = options?.state ?? consoleState;
  let consoleStateCalls = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/ui/session')) {
      return json({ authenticated: false, dogfood: true, oauth_configured: false });
    }
    if (url.includes('/api/dev/bootstrap')) {
      return json({
        enabled: true,
        project_id: 'prj_openclinxr',
        personas: {
          engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
          closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
          owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
        },
      });
    }
    if (url.includes('/v1/get_console_state')) {
      consoleStateCalls += 1;
      // The refresh after a record_note is the one we may want to gate.
      if (consoleStateCalls > 1 && recordNoteBodies.length > 0) {
        const next = consoleStateQueue.shift();
        if (next) return next.promise;
      }
      return json(state);
    }
    if (url.includes('/v1/record_note')) {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      recordNoteBodies.push(body);
      const next = recordNoteQueue.shift();
      if (next) return next.promise;
      return json({ ok: true });
    }
    if (url.includes('/v1/')) {
      return json({ ok: true });
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, recordNoteBodies };
}

describe('Owner request human proof', () => {
  it('rapid activation produces one write while pending', async () => {
    const note = deferred<Response>();
    const { recordNoteBodies } = stubFetch({ recordNote: [note] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    await user.click(button);
    // Rapid second activation while the first write is still pending.
    fireEvent.click(button);

    expect(recordNoteBodies).toHaveLength(1);
    expect(recordNoteBodies[0]).toMatchObject({
      kind: 'blocker',
      ref_id: 'D-1',
      message: 'Request human proof for D-1',
    });
    // The button is locked for the in-flight decision.
    expect(button).toBeDisabled();

    await act(async () => {
      note.resolve(json({ ok: true }));
    });

    await waitFor(() => expect(button).toBeEnabled());
  });

  it('switching decisions cannot misattribute an error', async () => {
    const note = deferred<Response>();
    const { recordNoteBodies } = stubFetch({ recordNote: [note] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    // Request proof for D-1 (the initially selected decision).
    await user.click(button);
    expect(recordNoteBodies).toHaveLength(1);
    expect(recordNoteBodies[0]).toMatchObject({
      ref_id: 'D-1',
      message: 'Request human proof for D-1',
    });

    // Switch to D-2 while the D-1 write is still pending.
    await user.selectOptions(screen.getByTestId('owner-decision-picker'), 'D-2');
    expect(screen.getByRole('heading', { name: /D-2 · Open Cage Match/ })).toBeInTheDocument();

    // The D-1 write fails after the switch.
    await act(async () => {
      note.reject(new Error('write failed'));
    });

    // The error belongs to D-1 and must not be shown on D-2.
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();

    // Switching back to D-1 shows the scoped error.
    await user.selectOptions(screen.getByTestId('owner-decision-picker'), 'D-1');
    expect(await screen.findByRole('alert')).toHaveTextContent('write failed');
  });

  it('retry works after a write failure', async () => {
    const first = deferred<Response>();
    const { recordNoteBodies } = stubFetch({ recordNote: [first] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    await user.click(button);
    await act(async () => {
      first.reject(new Error('write failed'));
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('write failed');
    // A failed write was not saved, so the alert must not claim it was recorded.
    expect(alert).not.toHaveTextContent('recorded');
    expect(alert).not.toHaveTextContent('refresh failed');
    await waitFor(() => expect(button).toBeEnabled());

    // Retry: the second attempt should issue another write.
    await user.click(button);

    await waitFor(() => expect(recordNoteBodies).toHaveLength(2));
    expect(recordNoteBodies[1]).toMatchObject({
      kind: 'blocker',
      ref_id: 'D-1',
      message: 'Request human proof for D-1',
    });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('keeps the selected decision after a successful reload and sends the next proof to it', async () => {
    const note = deferred<Response>();
    const refresh = deferred<Response>();
    const { recordNoteBodies } = stubFetch({
      recordNote: [note],
      getConsoleState: [refresh],
    });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    // Start a proof request for D-1.
    await user.click(button);
    expect(recordNoteBodies).toHaveLength(1);
    expect(recordNoteBodies[0]).toMatchObject({
      kind: 'blocker',
      ref_id: 'D-1',
      message: 'Request human proof for D-1',
    });

    // Switch to D-2 while the D-1 write is still pending.
    await user.selectOptions(screen.getByTestId('owner-decision-picker'), 'D-2');
    expect(screen.getByRole('heading', { name: /D-2 · Open Cage Match/ })).toBeInTheDocument();

    // Resolve the D-1 write; the console refresh is deferred so we can await it.
    await act(async () => {
      note.resolve(json({ ok: true }));
    });
    // The request is still in flight until the refresh completes.
    expect(button).toBeDisabled();

    await act(async () => {
      refresh.resolve(json(consoleState));
    });
    await waitFor(() => expect(button).toBeEnabled());

    // The successful reload must not change the selected decision or send another note.
    expect(screen.getByTestId('owner-decision-picker')).toHaveValue('D-2');
    expect(screen.getByRole('heading', { name: /D-2 · Open Cage Match/ })).toBeInTheDocument();
    expect(recordNoteBodies).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();

    // The next click targets the currently selected decision.
    await user.click(button);

    await waitFor(() => expect(recordNoteBodies).toHaveLength(2));
    expect(recordNoteBodies[1]).toMatchObject({
      kind: 'blocker',
      ref_id: 'D-2',
      message: 'Request human proof for D-2',
    });
    expect(
      recordNoteBodies.filter((body) => (body as { ref_id?: string }).ref_id === 'D-2'),
    ).toHaveLength(1);
  });
});

describe('Owner proof requests on settled decisions', () => {
  function settledDecision(id: string, status: string) {
    return {
      id,
      version: 2,
      status,
      question: 'Which live lip-sync tier?',
      proof_attached: true,
      settle_unlocked: false,
      current_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      constraint_ids: ['CON-CLIN-03'],
      contenders: [
        {
          id: `${id}:opt-1`,
          label: 'Cached turns candidate',
          proof_attached: true,
          automated_runs: [],
          human_verdict: null,
        },
      ],
    };
  }

  it.each([
    { status: 'certified', heading: 'D-1 · Certified', reason: /already sealed/ },
    { status: 'retired', heading: 'D-1 · Retired', reason: /no longer takes proof/ },
  ])(
    'a console with only a $status Decision is not an open Cage Match and sends no note',
    async ({ status, heading, reason }) => {
      const { fetchMock, recordNoteBodies } = stubFetch({
        state: { ...consoleState, decisions: [settledDecision('D-1', status)] },
      });
      const user = userEvent.setup();
      openAdmin('/owner');

      // The heading names the settled status instead of calling it open.
      expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /Open Cage Match/ })).toBeNull();

      // The proof request is disabled with a short text reason.
      const button = screen.getByTestId('request-human-proof');
      expect(button).toBeDisabled();
      expect(screen.getByText(reason)).toBeInTheDocument();

      // Clicking sends no record_note.
      await user.click(button);
      expect(recordNoteBodies).toHaveLength(0);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).includes('/v1/record_note')),
      ).toHaveLength(0);
    },
  );

  it('switching the picker back to an awaiting Decision restores the open heading and one note', async () => {
    const { recordNoteBodies } = stubFetch({
      state: {
        ...consoleState,
        decisions: [
          settledDecision('D-1', 'certified'),
          {
            id: 'D-2',
            version: 1,
            status: 'awaiting_real_surface',
            question: 'Which capture path?',
            proof_attached: false,
            settle_unlocked: false,
            current_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            constraint_ids: ['CON-CLIN-03'],
            contenders: [
              {
                id: 'D-2:opt-1',
                label: 'Phone capture candidate',
                proof_attached: false,
                automated_runs: [],
                human_verdict: null,
              },
            ],
          },
        ],
      },
    });
    const user = userEvent.setup();
    openAdmin('/owner');

    // The awaiting Decision is the default selection, so the page starts open.
    const picker = await screen.findByTestId('owner-decision-picker');
    expect(picker).toHaveValue('D-2');
    expect(screen.getByRole('heading', { name: 'D-2 · Open Cage Match' })).toBeInTheDocument();

    // Pick the certified Decision: no open Cage Match, proof request blocked.
    await user.selectOptions(picker, 'D-1');
    expect(screen.getByRole('heading', { name: 'D-1 · Certified' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Open Cage Match/ })).toBeNull();
    const button = screen.getByTestId('request-human-proof');
    expect(button).toBeDisabled();
    expect(screen.getByText(/already sealed/)).toBeInTheDocument();
    await user.click(button);
    expect(recordNoteBodies).toHaveLength(0);

    // Switch back to the awaiting Decision: open again, and one proof note.
    await user.selectOptions(picker, 'D-2');
    expect(screen.getByRole('heading', { name: 'D-2 · Open Cage Match' })).toBeInTheDocument();
    expect(screen.queryByText(/already sealed/)).toBeNull();
    await waitFor(() => expect(button).toBeEnabled());

    await user.click(button);
    await waitFor(() => expect(recordNoteBodies).toHaveLength(1));
    expect(recordNoteBodies[0]).toMatchObject({
      kind: 'blocker',
      ref_id: 'D-2',
      message: 'Request human proof for D-2',
    });
    expect(
      recordNoteBodies.filter((body) => (body as { ref_id?: string }).ref_id === 'D-2'),
    ).toHaveLength(1);
  });
});
