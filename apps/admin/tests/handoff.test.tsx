import { act, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const HEAD_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeState(pullRequests: unknown[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
      end_state: 'A deterministic, blueprint-driven encounter factory.',
      constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    personas: [],
    pull_requests: pullRequests,
    decisions: [],
    receipts: [],
  };
}

function makePr(overrides: Record<string, unknown>) {
  return {
    pr_number: 13,
    head_sha: HEAD_SHA,
    head_sha_short: '2a5c992',
    head_branch: 'feat/handoff',
    github_repo_id: 1230462619,
    amber: false,
    cleared: false,
    human_verdict_attached: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: [],
    changed_files: [],
    ...overrides,
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let currentState: ReturnType<typeof makeState>;

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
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
        return json(currentState);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
}

function renderHandoff() {
  return openAdmin('/engineer/handoff');
}

beforeEach(() => {
  currentState = makeState([]);
  stubFetch();
});

describe('HandoffPage green seal', () => {
  it('shows the green card and struck stamp only when cleared with a human verdict attached', async () => {
    currentState = makeState([makePr({ cleared: true, human_verdict_attached: true })]);
    renderHandoff();

    const after = await screen.findByTestId('handoff-after');
    await waitFor(() => expect(after).toHaveClass('green'));
    expect(screen.getByTestId('struck-verdict-stamp')).toBeInTheDocument();
    expect(screen.getByTestId('struck-verdict-stamp')).toHaveTextContent('SEALED');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/Green/);
    expect(after).toHaveTextContent(/GREEN CLEARED/);
  });

  it('shows a non-green cleared card with no stamp when no human verdict is attached', async () => {
    currentState = makeState([makePr({ cleared: true, human_verdict_attached: false })]);
    renderHandoff();

    const after = await screen.findByTestId('handoff-after');
    await waitFor(() =>
      expect(after).toHaveTextContent('The gate is cleared with no human verdict attached.'),
    );
    expect(after).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.queryByText(/SEALED/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/clinical verdict/i);
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent(/green/i);
    expect(after).not.toHaveTextContent(/green/i);
  });

  it('keeps the pending state when the gate is not cleared, even with a human verdict attached', async () => {
    currentState = makeState([makePr({ cleared: false, human_verdict_attached: true })]);
    renderHandoff();

    const after = await screen.findByTestId('handoff-after');
    await waitFor(() =>
      expect(after).toHaveTextContent(
        'Gate stays Amber until the watched path-group budget is restored.',
      ),
    );
    expect(after).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.queryByText(/SEALED/)).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent(/green/i);
    expect(after).not.toHaveTextContent(/green/i);
  });

  it('shows a no-open-PR message with no SHA or stamp when there is no PR', async () => {
    currentState = makeState([]);
    renderHandoff();

    const noPr = await screen.findByTestId('handoff-no-pr');
    await waitFor(() => expect(noPr).toHaveTextContent(/No open pull request/));
    expect(screen.queryByTestId('handoff-before')).toBeNull();
    expect(screen.queryByTestId('handoff-after')).toBeNull();
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(document.body.textContent).not.toMatch(/SHA/);
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent(/green/i);
  });

  it('does not claim there is no PR when console state fails to load', async () => {
    const stubbed = globalThis.fetch;
    const failing = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/v1/get_console_state')
        ? json({ error: 'console unavailable' }, 500)
        : stubbed(input),
    );
    vi.stubGlobal('fetch', failing);
    renderHandoff();

    await waitFor(() =>
      expect(failing.mock.calls.map((call) => String(call[0]))).toContain('/v1/get_console_state'),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.getByTestId('handoff-no-state')).toHaveTextContent(/loading or unavailable/);
    expect(screen.queryByTestId('handoff-no-pr')).toBeNull();
    expect(document.body.textContent).not.toMatch(/No open pull request/);
  });
});
