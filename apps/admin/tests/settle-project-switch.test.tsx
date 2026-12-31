import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function contender(index: number, result: string | null, proven = false, decisionId = 'D-1') {
  return {
    id: `${decisionId}:opt-${index}`,
    label: `Build ${index}`,
    proof_attached: proven,
    automated_runs: [],
    human_verdict: result
      ? {
          result,
          head_sha: PROVEN_SHA,
          summary: `verdict ${index}`,
          review_surface: 'headset_worn',
        }
      : null,
  };
}

function settleableDecision(id: string, question: string) {
  return {
    id,
    version: 4,
    status: 'awaiting_real_surface',
    surface: 'quest3-webxr-runtime',
    question,
    constraint_ids: ['CON-CLIN-03'],
    current_head_sha: PROVEN_SHA,
    proof_attached: true,
    settle_unlocked: true,
    settleable_contender_id: `${id}:opt-2`,
    verified_head_sha: PROVEN_SHA,
    contenders: [contender(1, 'fail', false, id), contender(2, 'pass', true, id)],
  };
}

function certifiedDecision(id: string, question: string) {
  return {
    ...settleableDecision(id, question),
    status: 'certified',
    settle_unlocked: false,
    verdict: {
      result: 'pass',
      winner_id: `${id}:opt-2`,
      head_sha: PROVEN_SHA,
      rationale: `Selected Contender 2 (Build 2) on a passing human verdict at ${PROVEN_SHA.slice(0, 7)}.`,
      review_surface: 'headset_worn',
    },
  };
}

const PROFILE = {
  surfaces: [
    {
      id: 'quest3-webxr-runtime',
      accepted_kinds: ['screenshot', 'trace', 'benchmark', 'unit_test'],
      metrics_schema: [],
    },
  ],
};

function stateFor(project: { id: string; name: string }, decision: Record<string, unknown>) {
  return {
    project,
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: `${project.name} purpose.`, constraints: [] },
    locked_constraints: [],
    profile: PROFILE,
    personas: [],
    pull_requests: [],
    decisions: [decision],
    receipts: [],
  };
}

const OPENCLINXR = { id: 'prj_openclinxr', name: 'OpenClinXR' };
const INTENTMEANS = { id: 'prj_intentmeans', name: 'IntentMeans self-model' };

describe('project-scoped settlement and proof-request state', () => {
  let openclinState: unknown;
  let intentmeansState: unknown;
  const toolCalls: Array<{ name: string; body: Record<string, unknown>; auth: string | null }> = [];
  let selectWinnerImpl:
    | ((body: Record<string, unknown>, auth: string | null) => Promise<Response>)
    | null;
  let recordNoteImpl:
    | ((body: Record<string, unknown>, auth: string | null) => Promise<Response>)
    | null;

  beforeEach(() => {
    toolCalls.length = 0;
    selectWinnerImpl = null;
    recordNoteImpl = null;
    sessionStorage.clear();
    openclinState = stateFor(OPENCLINXR, settleableDecision('D-1', 'OpenClinXR D-1 question?'));
    intentmeansState = stateFor(
      INTENTMEANS,
      settleableDecision('D-1', 'IntentMeans D-1 question?'),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
            self_model: {
              project_id: 'prj_intentmeans',
              repo_full_name: 'simnova/intent-means',
              seed_key: 'intentmeans-self-model',
              owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'im-own' },
              engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'im-eng' },
            },
          });
        }
        if (url.includes('/v1/get_console_state')) {
          if (auth === 'Bearer im-own' || auth === 'Bearer im-eng') {
            return json(intentmeansState);
          }
          return json(openclinState);
        }
        if (url.includes('/v1/')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          const name = url.split('/v1/')[1] ?? '';
          toolCalls.push({ name, body, auth });
          if (name === 'select_winner' && selectWinnerImpl) {
            return selectWinnerImpl(body, auth);
          }
          if (name === 'record_note' && recordNoteImpl) {
            return recordNoteImpl(body, auth);
          }
          if (name === 'select_winner' && auth === 'Bearer own') {
            openclinState = stateFor(
              OPENCLINXR,
              certifiedDecision('D-1', 'OpenClinXR D-1 question?'),
            );
          }
          if (name === 'select_winner' && auth === 'Bearer im-own') {
            intentmeansState = stateFor(
              INTENTMEANS,
              certifiedDecision('D-1', 'IntentMeans D-1 question?'),
            );
          }
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  async function settleCurrentDecision(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
  }

  it('does not leak recorded settlement state across projects with the same Decision ID', async () => {
    const user = userEvent.setup();
    openAdmin('/owner/settle?decision=D-1');

    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'OpenClinXR D-1 question?',
      ),
    );

    await settleCurrentDecision(user);
    await waitFor(() =>
      expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-1 recorded'),
    );
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1);

    await user.click(screen.getByTestId('project-intentmeans'));
    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'IntentMeans D-1 question?',
      ),
    );

    // No borrowed legitimacy from OpenClinXR's D-1.
    expect(screen.getByLabelText('Evidence kind')).toHaveValue('');
    expect(screen.queryByTestId('charter-recorded')).not.toBeInTheDocument();
    expect(screen.getByTestId('settle-review-surface-choice-headset-worn')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByTestId('settle-review-surface-choice-web-reviewed')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();

    await settleCurrentDecision(user);
    await waitFor(() =>
      expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(2),
    );
    const second = toolCalls.filter((c) => c.name === 'select_winner')[1]!;
    expect(second.auth).toBe('Bearer im-own');
    expect(second.body.decision_id).toBe('D-1');

    // Switching back keeps OpenClinXR's own recorded state.
    await user.click(screen.getByTestId('project-openclinxr'));
    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'OpenClinXR D-1 question?',
      ),
    );
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();

    // No duplicate submit for the recorded OpenClinXR decision.
    fireEvent.click(screen.getByTestId('confirm-record-charter'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(2);
  });

  it('does not leak a pending settlement success or failure across projects', async () => {
    const user = userEvent.setup();
    const pending = deferred<Response>();
    selectWinnerImpl = async () => pending.promise;

    openAdmin('/owner/settle?decision=D-1');
    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'OpenClinXR D-1 question?',
      ),
    );

    await settleCurrentDecision(user);
    await waitFor(() => expect(screen.getByTestId('confirm-record-charter')).toBeDisabled());

    // Switch while select_winner is pending.
    await user.click(screen.getByTestId('project-intentmeans'));
    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'IntentMeans D-1 question?',
      ),
    );

    // Resolve the OpenClinXR settlement late.
    openclinState = stateFor(OPENCLINXR, certifiedDecision('D-1', 'OpenClinXR D-1 question?'));
    await act(async () => {
      pending.resolve(json({ ok: true }));
    });

    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'IntentMeans D-1 question?',
      ),
    );
    expect(screen.queryByTestId('charter-recorded')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('settle-review-surface-choice-headset-worn')).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    // Failure case: a late failure must not appear on the other project either.
    const pendingFail = deferred<Response>();
    selectWinnerImpl = async () => pendingFail.promise;
    await settleCurrentDecision(user);
    await waitFor(() => expect(screen.getByTestId('confirm-record-charter')).toBeDisabled());
    await user.click(screen.getByTestId('project-openclinxr'));
    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'OpenClinXR D-1 question?',
      ),
    );
    await act(async () => {
      pendingFail.reject(new Error('IntentMeans write failed late'));
    });
    await waitFor(() =>
      expect(screen.getByTestId('settlement-decision-question')).toHaveTextContent(
        'OpenClinXR D-1 question?',
      ),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // OpenClinXR's own recorded state is still present.
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
  });

  it('does not leak a failed proof request across projects on /owner', async () => {
    const user = userEvent.setup();
    recordNoteImpl = async () => {
      throw new Error('note write failed');
    };

    openAdmin('/owner');
    await waitFor(() => expect(screen.getByTestId('request-human-proof')).toBeEnabled());

    await user.click(screen.getByTestId('request-human-proof'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('note write failed'));

    await user.click(screen.getByTestId('project-intentmeans'));
    await waitFor(() => expect(screen.queryByText('note write failed')).not.toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
