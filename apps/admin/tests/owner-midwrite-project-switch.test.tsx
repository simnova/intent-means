import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const OPENCLINXR_QUESTION = 'Which live lip-sync tier?';
const INTENTMEANS_QUESTION = 'Which review-surface tier?';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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

function awaitingDecision(question: string) {
  return {
    id: 'D-1',
    version: 1,
    status: 'awaiting_real_surface',
    question,
    proof_attached: false,
    settle_unlocked: false,
    current_head_sha: PR_SHA,
    constraint_ids: ['CON-CLIN-03'],
    contenders: [
      {
        id: 'D-1:opt-1',
        label: 'Cached turns',
        proof_attached: false,
        automated_runs: [],
        human_verdict: null,
      },
    ],
  };
}

// The two dogfood projects answer with different decision questions, so
// whichever project's state owns the console is visible on the page.
function openClinxrState() {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 9 },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: { purpose: 'Practice.', end_state: 'Practice safely.', constraints: [] },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    profile: { surfaces: [] },
    personas: [],
    pull_requests: [],
    decisions: [awaitingDecision(OPENCLINXR_QUESTION)],
    receipts: [],
  };
}

function intentMeansState() {
  return {
    ...openClinxrState(),
    project: { id: 'prj_intentmeans', name: 'IntentMeans', intent_version: 2 },
    decisions: [awaitingDecision(INTENTMEANS_QUESTION)],
  };
}

// The console answers with the state of the project whose token asked, the way
// the real get_console_state does, but each read stays deferred so the test
// controls when it lands.
function stateForAuth(auth: string | null) {
  return auth === 'Bearer own-im' || auth === 'Bearer eng-im'
    ? intentMeansState()
    : openClinxrState();
}

type ConsoleRead = { request: Deferred<Response>; auth: string | null };
type NoteWrite = { request: Deferred<Response>; auth: string | null };

const consoleReads: ConsoleRead[] = [];
const noteWrites: NoteWrite[] = [];

beforeEach(() => {
  consoleReads.length = 0;
  noteWrites.length = 0;
  sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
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
              engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng-open' },
              closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls-open' },
              owner: { role: 'owner', display_name: 'Patrick', token: 'own-open' },
            },
            self_model: {
              project_id: 'prj_intentmeans',
              repo_full_name: 'simnova/intent-means',
              seed_key: 'intentmeans-self-model',
              owner: { role: 'owner', display_name: 'Patrick', token: 'own-im' },
              engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'eng-im' },
            },
          }),
        );
      }
      if (url.includes('/v1/get_console_state')) {
        const request = deferred<Response>();
        consoleReads.push({ request, auth });
        return request.promise;
      }
      if (url.includes('/v1/record_note')) {
        const request = deferred<Response>();
        noteWrites.push({ request, auth });
        return request.promise;
      }
      if (url.includes('/v1/')) {
        return Promise.resolve(json({ ok: true }));
      }
      return Promise.resolve(json({}, 404));
    }),
  );
});

async function resolveConsoleRead(index: number) {
  const read = consoleReadAt(index);
  await act(async () => {
    read.request.resolve(json(stateForAuth(read.auth)));
  });
}

function consoleReadAt(index: number): ConsoleRead {
  const read = consoleReads[index];
  if (!read) throw new Error(`No console read at index ${index}`);
  return read;
}

function noteWriteAt(index: number): NoteWrite {
  const write = noteWrites[index];
  if (!write) throw new Error(`No note write at index ${index}`);
  return write;
}

describe('owner project switch during a pending write', () => {
  it('a record_note that settles after the switch refreshes the switched project, not the previous one', async () => {
    const user = userEvent.setup();
    openAdmin('/owner');

    // Initial OpenClinXR load; StrictMode may issue several boot reads.
    await waitFor(() => expect(consoleReads.length).toBeGreaterThan(0));
    for (const index of consoleReads.keys()) {
      await resolveConsoleRead(index);
    }
    const initialReads = consoleReads.length;

    const requestProof = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(requestProof).toBeEnabled());
    expect(screen.getByText(OPENCLINXR_QUESTION)).toBeInTheDocument();

    // Hold the record_note write open, then switch projects mid-write.
    await user.click(requestProof);
    await waitFor(() => expect(noteWrites).toHaveLength(1));
    // The write itself belongs to the project it was clicked under.
    expect(noteWriteAt(0).auth).toBe('Bearer own-open');

    const projectGroup = screen.getByRole('group', { name: 'Dogfood project' });
    const intentMeansSwitch = within(projectGroup).getByRole('button', {
      name: 'IntentMeans self-model',
    });
    await user.click(intentMeansSwitch);
    await waitFor(() => expect(consoleReads.length).toBeGreaterThan(initialReads));
    await resolveConsoleRead(consoleReads.length - 1);

    // The switched project's state is now on the console.
    await waitFor(() => expect(screen.getByText(INTENTMEANS_QUESTION)).toBeInTheDocument());
    expect(screen.queryByText(OPENCLINXR_QUESTION)).not.toBeInTheDocument();
    expect(intentMeansSwitch).toHaveAttribute('aria-pressed', 'true');

    // The write settles only now: the refresh it triggers must consult the live
    // selection, never the project the write started under.
    await act(async () => {
      noteWriteAt(0).request.resolve(json({ ok: true }));
    });
    await waitFor(() => expect(consoleReads.length).toBeGreaterThan(initialReads + 1));
    const refreshRead = consoleReadAt(consoleReads.length - 1);
    expect(refreshRead.auth).toBe('Bearer eng-im');
    await resolveConsoleRead(consoleReads.length - 1);

    // The previous project's console state cannot come back over the switch.
    await waitFor(() => expect(screen.getByText(INTENTMEANS_QUESTION)).toBeInTheDocument());
    expect(screen.queryByText(OPENCLINXR_QUESTION)).not.toBeInTheDocument();
    expect(
      within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }),
    ).toHaveAttribute('aria-pressed', 'true');
    // The write and its refresh both succeeded: no alert, and the button reopens.
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('request-human-proof')).toBeEnabled());
  });
});
