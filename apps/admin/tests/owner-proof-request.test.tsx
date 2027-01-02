import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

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

// The IntentMeans self-model project reuses the same Decision ids under its own
// project id, so a confirmation scoped to one project cannot leak to the other.
const selfModelConsoleState = {
  ...consoleState,
  project: { id: 'prj_intentmeans', name: 'IntentMeans', intent_version: 2 },
  decisions: consoleState.decisions.map((item) => ({
    ...item,
    question: `${item.question} (self-model)`,
  })),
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
  selfModel?: boolean;
}) {
  const recordNoteBodies: unknown[] = [];
  const recordNoteQueue = [...(options?.recordNote ?? [])];
  const consoleStateQueue = [...(options?.getConsoleState ?? [])];
  const state = options?.state ?? consoleState;
  let consoleStateCalls = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization');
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
        ...(options?.selfModel
          ? {
              self_model: {
                project_id: 'prj_intentmeans',
                repo_full_name: 'simnova/intent-means',
                seed_key: 'intentmeans-self-model',
                owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'own-im' },
                engineer: {
                  role: 'worker',
                  display_name: 'IntentMeans Engineer',
                  token: 'eng-im',
                },
              },
            }
          : {}),
      });
    }
    if (url.includes('/v1/get_console_state')) {
      // The self-model project answers with its own console, routed by token.
      if (options?.selfModel && (auth === 'Bearer own-im' || auth === 'Bearer eng-im')) {
        return json(selfModelConsoleState);
      }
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
  it('moves the selected marker and names the Decision receiving the proof request', async () => {
    const { recordNoteBodies } = stubFetch();
    const user = userEvent.setup();
    openAdmin('/owner');

    const picker = await screen.findByTestId('owner-decision-picker');
    const [first, second] = screen.getAllByTestId('cage-match-decision');
    expect(first).toContainElement(screen.getByText('· SELECTED'));
    const button = screen.getByRole('button', { name: 'REQUEST HUMAN PROOF FOR D-1' });
    expect(button).toHaveTextContent('REQUEST HUMAN PROOF FOR D-1');

    await user.selectOptions(picker, 'D-2');
    expect(second).toContainElement(screen.getByText('· SELECTED'));
    expect(button).toHaveAccessibleName('REQUEST HUMAN PROOF FOR D-2');
    expect(button).toHaveTextContent('REQUEST HUMAN PROOF FOR D-2');

    await user.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(recordNoteBodies).toEqual([expect.objectContaining({ kind: 'blocker', ref_id: 'D-2' })]);
  });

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

describe('Owner proof request confirmation', () => {
  it('confirms the saved request for the requested Decision after an unchanged reload', async () => {
    const note = deferred<Response>();
    const refresh = deferred<Response>();
    const { recordNoteBodies } = stubFetch({ recordNote: [note], getConsoleState: [refresh] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    await user.click(button);
    expect(recordNoteBodies).toHaveLength(1);
    expect(recordNoteBodies[0]).toMatchObject({ ref_id: 'D-1' });

    // The write succeeds; the confirmation still waits for the reload to land.
    await act(async () => {
      note.resolve(json({ ok: true }));
    });
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();

    // The reload returns the same Decision data unchanged.
    await act(async () => {
      refresh.resolve(json(consoleState));
    });

    const status = await screen.findByTestId('proof-request-confirmation');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('Human proof requested for D-1');
    // Neutral wording: the note is saved, and no proof is received or sealed by it.
    expect(status).toHaveTextContent(/stays unsealed until a human verdict is pinned/);
    expect(status).not.toHaveTextContent(/received/i);
    expect(screen.queryByRole('alert')).toBeNull();

    // The confirmation keeps intentional repeat requests available.
    await waitFor(() => expect(button).toBeEnabled());
  });

  it('confirms the saved request alongside enabled settlement when the reload gains a verified passing target', async () => {
    const note = deferred<Response>();
    const refresh = deferred<Response>();
    const { recordNoteBodies } = stubFetch({ recordNote: [note], getConsoleState: [refresh] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByTestId('settle-decision-locked')).toBeDisabled();

    await user.click(button);
    expect(recordNoteBodies).toHaveLength(1);
    expect(recordNoteBodies[0]).toMatchObject({
      kind: 'blocker',
      ref_id: 'D-1',
      message: 'Request human proof for D-1',
    });

    await act(async () => {
      note.resolve(json({ ok: true }));
    });
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();

    // The reload returns D-1 with a verified passing verdict pinned for settlement.
    const verifiedState = {
      ...consoleState,
      decisions: consoleState.decisions.map((item) =>
        item.id === 'D-1'
          ? {
              ...item,
              proof_attached: true,
              settle_unlocked: true,
              settleable_contender_id: 'D-1:opt-1',
              verified_head_sha: PROVEN_SHA,
              contenders: item.contenders.map((contender) => ({
                ...contender,
                proof_attached: true,
                human_verdict: {
                  result: 'pass',
                  head_sha: PROVEN_SHA,
                  summary: 'Verified on headset.',
                  review_surface: 'headset_worn',
                },
              })),
            }
          : item,
      ),
    };
    await act(async () => {
      refresh.resolve(json(verifiedState));
    });

    const status = await screen.findByTestId('proof-request-confirmation');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('Human proof requested for D-1');
    expect(status).toHaveTextContent(/request note is saved/i);
    expect(status).toHaveTextContent(/verified passing human verdict is already pinned/i);
    expect(status).toHaveTextContent(/settlement is enabled/i);
    // The refreshed passing target makes the missing-verdict claim false.
    expect(status).not.toHaveTextContent(/unsealed/i);
    expect(status).not.toHaveTextContent(/until a human verdict is pinned/i);

    // The saved request and enabled settlement coexist.
    const settle = screen.getByTestId('settle-decision');
    expect(settle).toBeEnabled();
    expect(settle).toHaveTextContent('SETTLE D-1 ON CONTENDER 1');
    expect(screen.queryByTestId('settle-decision-locked')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    // Intentional repeat requests remain available beside the confirmation.
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByTestId('proof-request-confirmation')).toBeInTheDocument();
  });

  it('shows the confirmation only on the Decision the request was recorded for', async () => {
    const note = deferred<Response>();
    const refresh = deferred<Response>();
    stubFetch({ recordNote: [note], getConsoleState: [refresh] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    // Request proof for D-1, then switch to D-2 while the write is still pending.
    await user.click(button);
    await user.selectOptions(screen.getByTestId('owner-decision-picker'), 'D-2');

    await act(async () => {
      note.resolve(json({ ok: true }));
    });
    await act(async () => {
      refresh.resolve(json(consoleState));
    });
    await waitFor(() => expect(button).toBeEnabled());

    // The saved request is confirmed only on D-1, never on the Decision selected mid-request.
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();

    await user.selectOptions(screen.getByTestId('owner-decision-picker'), 'D-1');
    expect(await screen.findByTestId('proof-request-confirmation')).toHaveTextContent(
      'Human proof requested for D-1',
    );

    // Switching away again hides it: it names the requested Decision only.
    await user.selectOptions(screen.getByTestId('owner-decision-picker'), 'D-2');
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();
  });

  it('keeps the confirmation on the project it was recorded against', async () => {
    const { recordNoteBodies } = stubFetch({ selfModel: true });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    // Both operations succeed for the OpenClinXR Decision.
    await user.click(button);
    await waitFor(() => expect(recordNoteBodies).toHaveLength(1));
    expect(await screen.findByTestId('proof-request-confirmation')).toHaveTextContent(
      'Human proof requested for D-1',
    );

    // Switch to the IntentMeans self-model: same Decision ids, different project.
    const projectGroup = screen.getByRole('group', { name: 'Dogfood project' });
    await user.click(within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }));
    await screen.findByText('Which live lip-sync tier? (self-model)');

    // The other project shows its own D-1 without the OpenClinXR confirmation.
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();
    expect(screen.getByTestId('owner-decision-picker')).toHaveValue('D-1');
  });

  it('clears the confirmation on retry and shows the write error when the retry fails', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const { recordNoteBodies } = stubFetch({ recordNote: [first, second] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    // The first request is saved and confirmed.
    await user.click(button);
    await act(async () => {
      first.resolve(json({ ok: true }));
    });
    expect(await screen.findByTestId('proof-request-confirmation')).toHaveTextContent(
      'Human proof requested for D-1',
    );

    // An intentional repeat stays available and clears the confirmation while it runs.
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();
    await waitFor(() => expect(recordNoteBodies).toHaveLength(2));
    expect(recordNoteBodies[1]).toMatchObject({ ref_id: 'D-1' });

    // The retry's write fails: the error returns and no confirmation remains.
    await act(async () => {
      second.reject(new Error('write failed'));
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('write failed');
    expect(alert).not.toHaveTextContent('recorded');
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();
  });

  it('shows no confirmation when the request is saved but only the refresh fails', async () => {
    const note = deferred<Response>();
    const refresh = deferred<Response>();
    stubFetch({ recordNote: [note], getConsoleState: [refresh] });
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());

    await user.click(button);
    await act(async () => {
      note.resolve(json({ ok: true }));
    });
    await act(async () => {
      refresh.reject(new Error('refresh failed'));
    });

    // The saved-but-refresh-failed alert stays, and no success confirmation appears.
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('was recorded');
    expect(alert).toHaveTextContent('only the refresh failed');
    expect(screen.queryByTestId('proof-request-confirmation')).toBeNull();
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
          current_head_sha: 'b'.repeat(40),
          label: 'Cached turns candidate',
          proof_attached: true,
          automated_runs: [],
          human_verdict: null,
        },
      ],
    };
  }

  it.each([
    {
      status: 'certified',
      heading: 'D-1 · Certified',
      reason: 'Certified Decisions no longer accept proof requests.',
    },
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

  it.each([
    { headSha: PROVEN_SHA, warning: /CURRENT HEAD DIFFERS/ },
    { headSha: null, warning: /SHA UNAVAILABLE/ },
  ])('switches away from $warning', async ({ headSha, warning }) => {
    const certified = {
      ...settledDecision('D-1', 'certified'),
      verdict: {
        winner_id: 'D-1:opt-1',
        rationale: 'Human chose cached turns.',
        head_sha: headSha,
      },
    };
    const { recordNoteBodies } = stubFetch({
      state: {
        ...consoleState,
        decisions: [certified, ...consoleState.decisions.slice(1)],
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
    expect(
      screen.getByText('Certified Decisions no longer accept proof requests.'),
    ).toBeInTheDocument();
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(screen.getByText('Human chose cached turns.')).toBeInTheDocument();
    expect(screen.queryByText(/\bsealed\b/i)).toBeNull();
    await user.click(button);
    expect(recordNoteBodies).toHaveLength(0);

    // Switch back to the awaiting Decision: open again, and one proof note.
    await user.selectOptions(picker, 'D-2');
    expect(screen.getByRole('heading', { name: 'D-2 · Open Cage Match' })).toBeInTheDocument();
    expect(screen.queryByText('Certified Decisions no longer accept proof requests.')).toBeNull();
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
