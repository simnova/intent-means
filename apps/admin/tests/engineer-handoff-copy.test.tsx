import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

// A real PR head and the commit that lands on the same branch while the
// engineer is mid-copy: an engineer must never paste the previous SHA.
const HEAD_SHA = 'f3d2a1c0b4987de6a5f4c3b2a1908fedcba65432';
const NEWER_HEAD_SHA = '9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b';
const HEAD_SHORT = HEAD_SHA.slice(0, 7);
const NEWER_HEAD_SHORT = NEWER_HEAD_SHA.slice(0, 7);

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function prView(headSha: string) {
  return {
    pr_number: 13,
    head_sha: headSha,
    head_sha_short: headSha.slice(0, 7),
    head_branch: 'feature/turn-tuning',
    github_repo_id: 5252,
    repo_full_name: 'simnova/intent-means',
    evaluation_pending: false,
    amber: true,
    cleared: false,
    human_verdict_attached: false,
    path_group_limit: 2,
    path_groups: [
      { group: 'apps/admin', paths: ['apps/admin/src/App.tsx'], over_limit: false },
      { group: 'packages/kernel', paths: ['packages/kernel/src/index.ts'], over_limit: true },
      { group: 'apps/web', paths: ['apps/web/src/index.tsx'], over_limit: true },
    ],
    triggered_constraints: [
      {
        id: 'CON-CLIN-03',
        invariant: 'Keep turn charts readable at arm length.',
        touched: true,
        surface: null,
        requires_review_surface: null,
        accepted_kinds: [],
        watch_paths: [],
        definition_sha256: 'conclin03definitionsha256conclin03definitionsha256',
      },
    ],
    changed_files: [
      'apps/admin/src/App.tsx',
      'packages/kernel/src/index.ts',
      'apps/web/src/index.tsx',
    ],
  };
}

function consoleStateFor(headSha: string) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 9 },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: { purpose: 'Practice.', end_state: 'Practice safely.', constraints: [] },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'Keep turn charts readable.' }],
    profile: { surfaces: [] },
    personas: [],
    pull_requests: [prView(headSha)],
    decisions: [],
    receipts: [],
  };
}

const consoleRequests: Array<{ token: string; pending: Deferred<Response> }> = [];

beforeEach(() => {
  consoleRequests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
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
      if (url.includes('/v1/get_console_state')) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const token = String(headers.authorization ?? '').replace('Bearer ', '');
        const pending = deferred<Response>();
        consoleRequests.push({ token, pending });
        return pending.promise;
      }
      if (url.includes('/v1/')) {
        return Promise.resolve(json({ ok: true }));
      }
      return Promise.resolve(json({}, 404));
    }),
  );
});

afterEach(() => {
  // jsdom ships no navigator.clipboard; drop any stub a test installed.
  Reflect.deleteProperty(window.navigator, 'clipboard');
});

function defineClipboard(value: { writeText: (text: string) => Promise<void> } | undefined) {
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    get: () => value,
  });
}

/** Resolves every console request made so far with this head SHA. */
async function resolveEveryConsoleRequest(headSha: string) {
  const outstanding = [...consoleRequests];
  await act(async () => {
    for (const request of outstanding) {
      request.pending.resolve(json(consoleStateFor(headSha)));
    }
  });
}

/** Opens /engineer and waits for the pinned handoff control to name this head. */
async function openEngineerConsole(headSha: string) {
  openAdmin('/engineer');
  await waitFor(() => expect(consoleRequests.length).toBeGreaterThan(0));
  // StrictMode may run the initial load twice; resolve every initial request.
  await resolveEveryConsoleRequest(headSha);
  const control = await screen.findByText(`COPY PINNED HANDOFF (${headSha.slice(0, 7)})`);
  expect(control).toBeEnabled();
  return control;
}

describe('Engineer pinned handoff copy', () => {
  it('waits for the clipboard write and announces only the resolved full SHA', async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    const writeRequests: Array<Deferred<void>> = [];
    defineClipboard({
      writeText: (text: string) => {
        writes.push(text);
        const pending = deferred<void>();
        writeRequests.push(pending);
        return pending.promise;
      },
    });

    await openEngineerConsole(HEAD_SHA);

    await user.click(screen.getByTestId('copy-pinned-handoff'));

    // Pending: the click alone must not report the handoff as copied.
    expect(screen.getByTestId('copy-pinned-handoff')).toBeDisabled();
    expect(screen.getByTestId('copy-pinned-handoff')).toHaveTextContent(
      `COPYING PINNED HANDOFF (${HEAD_SHORT})…`,
    );
    expect(screen.queryByTestId('handoff-copy-confirmation')).not.toBeInTheDocument();
    expect(screen.queryByTestId('handoff-copy-failure')).not.toBeInTheDocument();
    expect(writes).toEqual([HEAD_SHA]);

    await act(async () => {
      writeRequests[0]?.resolve();
    });

    // Resolved: success arrives with the full SHA the clipboard now holds.
    const confirmation = screen.getByTestId('handoff-copy-confirmation');
    expect(confirmation).toHaveAttribute('role', 'status');
    expect(confirmation).toHaveTextContent(HEAD_SHA);
    expect(confirmation).toHaveTextContent('PR #13');
    expect(screen.getByTestId('copy-pinned-handoff')).toBeEnabled();
    expect(screen.getByTestId('copy-pinned-handoff')).toHaveTextContent('COPIED PINNED HANDOFF');
    expect(screen.queryByTestId('handoff-copy-failure')).not.toBeInTheDocument();
  });

  it('reports a denied clipboard and offers a labeled manual copy of the full SHA', async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    defineClipboard({
      writeText: (text: string) => {
        writes.push(text);
        return Promise.reject(new Error('NotAllowedError'));
      },
    });

    await openEngineerConsole(HEAD_SHA);

    await user.click(screen.getByTestId('copy-pinned-handoff'));

    expect(writes).toEqual([HEAD_SHA]);
    const failure = screen.getByTestId('handoff-copy-failure');
    expect(failure).toHaveAttribute('role', 'alert');
    expect(failure).toHaveTextContent('nothing was copied');
    expect(screen.queryByTestId('handoff-copy-confirmation')).not.toBeInTheDocument();

    // Accessible manual copy: the input is labeled, read-only, and selects the
    // whole SHA on focus so a keyboard copy cannot grab a partial SHA.
    const manual = screen.getByLabelText('Full head SHA for PR #13') as HTMLInputElement;
    expect(manual).toHaveValue(HEAD_SHA);
    expect(manual).toHaveAttribute('readonly');
    fireEvent.focus(manual);
    expect(manual.selectionStart).toBe(0);
    expect(manual.selectionEnd).toBe(HEAD_SHA.length);

    // A retry stays available and supersedes the failure once it resolves.
    const writeRequests: Array<Deferred<void>> = [];
    defineClipboard({
      writeText: (text: string) => {
        writes.push(text);
        const pending = deferred<void>();
        writeRequests.push(pending);
        return pending.promise;
      },
    });
    expect(screen.getByTestId('copy-pinned-handoff')).toBeEnabled();
    await user.click(screen.getByTestId('copy-pinned-handoff'));
    await act(async () => {
      writeRequests[0]?.resolve();
    });
    expect(screen.getByTestId('handoff-copy-confirmation')).toHaveTextContent(HEAD_SHA);
    expect(screen.queryByTestId('handoff-copy-failure')).not.toBeInTheDocument();
  });

  it('treats a missing clipboard API as a failed copy, not a silent success', async () => {
    const user = userEvent.setup();
    // No clipboard object at all: the default jsdom environment.
    Reflect.deleteProperty(window.navigator, 'clipboard');
    expect(window.navigator.clipboard).toBeUndefined();

    await openEngineerConsole(HEAD_SHA);

    await user.click(screen.getByTestId('copy-pinned-handoff'));

    const failure = screen.getByTestId('handoff-copy-failure');
    expect(failure).toHaveAttribute('role', 'alert');
    expect(failure).toHaveTextContent('missing or denied');
    expect(screen.getByLabelText('Full head SHA for PR #13')).toHaveValue(HEAD_SHA);
    expect(screen.queryByTestId('handoff-copy-confirmation')).not.toBeInTheDocument();
    expect(screen.getByTestId('copy-pinned-handoff')).toBeEnabled();
    expect(screen.getByTestId('copy-pinned-handoff')).toHaveTextContent(
      `COPY PINNED HANDOFF (${HEAD_SHORT})`,
    );
  });

  it('drops a late completion when the head moves before the write settles', async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    const writeRequests: Array<Deferred<void>> = [];
    defineClipboard({
      writeText: (text: string) => {
        writes.push(text);
        const pending = deferred<void>();
        writeRequests.push(pending);
        return pending.promise;
      },
    });

    await openEngineerConsole(HEAD_SHA);
    await user.click(screen.getByTestId('copy-pinned-handoff'));
    expect(screen.getByTestId('copy-pinned-handoff')).toBeDisabled();

    // A persona switch reloads the console and lands a newer head on PR #13.
    const requestCountBeforeSwitch = consoleRequests.length;
    await user.click(screen.getByTestId('persona-closer'));
    await waitFor(() => expect(consoleRequests.length).toBeGreaterThan(requestCountBeforeSwitch));
    await act(async () => {
      for (const request of consoleRequests.slice(requestCountBeforeSwitch)) {
        request.pending.resolve(json(consoleStateFor(NEWER_HEAD_SHA)));
      }
    });

    // The pending state resets: the control names the new head and accepts work.
    const control = screen.getByTestId('copy-pinned-handoff');
    await waitFor(() =>
      expect(control).toHaveTextContent(`COPY PINNED HANDOFF (${NEWER_HEAD_SHORT})`),
    );
    expect(control).toBeEnabled();
    expect(screen.queryByTestId('handoff-copy-confirmation')).not.toBeInTheDocument();
    expect(screen.queryByTestId('handoff-copy-failure')).not.toBeInTheDocument();

    // The old head's write settles late: it must not stamp a copied verdict
    // for a head that is no longer on screen.
    await act(async () => {
      writeRequests[0]?.resolve();
    });
    expect(screen.queryByTestId('handoff-copy-confirmation')).not.toBeInTheDocument();
    expect(screen.getByTestId('copy-pinned-handoff')).toHaveTextContent(
      `COPY PINNED HANDOFF (${NEWER_HEAD_SHORT})`,
    );

    // A fresh copy under the new head is confirmed against that head.
    await user.click(screen.getByTestId('copy-pinned-handoff'));
    expect(writes).toEqual([HEAD_SHA, NEWER_HEAD_SHA]);
    await act(async () => {
      writeRequests[1]?.resolve();
    });
    const confirmation = screen.getByTestId('handoff-copy-confirmation');
    expect(confirmation).toHaveTextContent(NEWER_HEAD_SHA);
    expect(confirmation).not.toHaveTextContent(HEAD_SHA);
  });
});
