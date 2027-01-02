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

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SECOND_PROVEN_SHA = '7ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const PROFILE = {
  surfaces: [
    {
      id: 'quest3-webxr-runtime',
      accepted_kinds: ['screenshot', 'trace', 'benchmark', 'unit_test'],
      metrics_schema: [],
    },
    {
      id: 'avatar-hair-asset-pipeline',
      accepted_kinds: ['evidence', 'benchmark', 'screenshot', 'unit_test'],
      metrics_schema: [],
    },
    {
      id: 'authoring-governance-ci',
      accepted_kinds: ['ci_check', 'architecture_rule', 'license_audit', 'unit_test'],
      metrics_schema: [],
    },
  ],
};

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

function decisionWith(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    version: 4,
    status: 'awaiting_real_surface',
    surface: 'quest3-webxr-runtime',
    question: `Which build for ${id}?`,
    constraint_ids: ['CON-CLIN-03'],
    current_head_sha: PR_SHA,
    proof_attached: false,
    settle_unlocked: false,
    settleable_contender_id: null,
    verified_head_sha: null,
    contenders: [contender(1, null, false, id), contender(2, null, false, id)],
    ...overrides,
  };
}

function stateWith(decision: Record<string, unknown>) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', constraints: [] },
    locked_constraints: [],
    profile: PROFILE,
    personas: [],
    // The first open PR belongs to another contender: its SHA must not be sent.
    pull_requests: [
      {
        pr_number: 13,
        head_sha: PR_SHA,
        head_sha_short: '2a5c992',
        head_branch: 'feat/one',
        github_repo_id: 1,
        amber: false,
        cleared: false,
        path_group_limit: 2,
        path_groups: [],
        triggered_constraints: [],
        changed_files: [],
      },
    ],
    decisions: [decisionWith('D-1', decision)],
    receipts: [],
  };
}

const provenSecond = stateWith({
  proof_attached: true,
  settle_unlocked: true,
  settleable_contender_id: 'D-1:opt-2',
  verified_head_sha: PROVEN_SHA,
  contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
});

describe('Cage Match settlement binding', () => {
  let consoleState: unknown;
  const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
  let stateAfterSettle: unknown;
  let selectWinnerImpl: ((body: Record<string, unknown>) => Promise<Response>) | null;
  let consoleStateImpl: (() => Promise<Response>) | null;

  beforeEach(() => {
    toolCalls.length = 0;
    stateAfterSettle = undefined;
    selectWinnerImpl = null;
    consoleStateImpl = null;
    sessionStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
          if (consoleStateImpl) return consoleStateImpl();
          return json(consoleState);
        }
        if (url.includes('/v1/')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          toolCalls.push({
            name: url.split('/v1/')[1] ?? '',
            body,
          });
          if (url.includes('/v1/select_winner') && selectWinnerImpl) {
            return selectWinnerImpl(body);
          }
          if (stateAfterSettle) consoleState = stateAfterSettle;
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  function renderAt(path: string) {
    openAdmin(path);
  }

  // Two settleable Decisions, D-A and D-B, for the late-completion tests.
  // After A settles it is certified; B stays settleable.
  function twoRecordableDecisions() {
    const recordable = (id: string) =>
      decisionWith(id, {
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: `${id}:opt-2`,
        verified_head_sha: PROVEN_SHA,
        contenders: [contender(1, 'fail', false, id), contender(2, 'pass', true, id)],
      });
    return {
      initial: { ...stateWith({}), decisions: [recordable('D-A'), recordable('D-B')] },
      afterASettles: {
        ...stateWith({}),
        decisions: [
          { ...recordable('D-A'), status: 'certified', settle_unlocked: false },
          recordable('D-B'),
        ],
      },
    };
  }

  function countConsoleRefreshes() {
    let count = 0;
    consoleStateImpl = async () => {
      count += 1;
      return json(consoleState);
    };
    return () => count;
  }

  // Pushes a same-route entry the way a navigation to /owner/settle would,
  // keeping the route (and its mounted SettlePage) in place.
  function pushSameRoute(path: string) {
    act(() => {
      window.history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
  }

  async function goBack() {
    act(() => window.history.back());
  }

  async function goForward() {
    act(() => window.history.forward());
  }

  function multiplePasses(sha = SECOND_PROVEN_SHA) {
    return stateWith({
      proof_attached: true,
      contenders: [
        { ...contender(1, 'pass', true), verified_head_sha: PROVEN_SHA },
        { ...contender(2, 'pass', true), verified_head_sha: sha },
      ],
    });
  }

  it('requires a choice and fresh review before recording only the second verified pair once', async () => {
    consoleState = multiplePasses();
    const user = userEvent.setup();
    renderAt('/owner');
    await user.click(await screen.findByTestId('settle-decision'));
    const picker = await screen.findByLabelText('Verified contender');
    const confirm = screen.getByTestId('confirm-record-charter');
    const web = screen.getByTestId('settle-review-surface-choice-web-reviewed');
    expect(picker).toHaveValue('');
    expect(confirm).toBeDisabled();
    await user.selectOptions(picker, 'D-1:opt-1');
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(web);
    expect(confirm).toBeEnabled();
    await user.selectOptions(picker, 'D-1:opt-2');
    expect(screen.getByTestId('charter-entry')).toHaveTextContent('D-1:opt-2');
    expect(screen.getByTestId('sealed-reviewed-sha')).toHaveTextContent(SECOND_PROVEN_SHA);
    expect(confirm).toBeDisabled();
    expect(toolCalls).toHaveLength(0);
    await user.click(web);
    await user.dblClick(confirm);
    await screen.findByTestId('charter-recorded');
    expect(toolCalls).toMatchObject([
      {
        name: 'select_winner',
        body: {
          winner_id: 'D-1:opt-2',
          head_sha: SECOND_PROVEN_SHA,
        },
      },
    ]);
  });

  it('invalidates explicit review on a same-prefix SHA change and on loss of eligibility', async () => {
    consoleState = multiplePasses();
    const user = userEvent.setup();
    renderAt('/owner/settle');
    await user.selectOptions(await screen.findByLabelText('Verified contender'), 'D-1:opt-2');
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    const web = screen.getByTestId('settle-review-surface-choice-web-reviewed');
    const confirm = screen.getByTestId('confirm-record-charter');
    await user.click(web);
    expect(confirm).toBeEnabled();
    const moved = `${SECOND_PROVEN_SHA.slice(0, -1)}b`;
    consoleState = multiplePasses(moved);
    await user.click(screen.getByTestId('persona-engineer'));
    await screen.findByText(moved);
    expect(web).toHaveAttribute('aria-pressed', 'false');
    expect(confirm).toBeDisabled();
    await user.click(web);
    expect(confirm).toBeEnabled();
    consoleState = stateWith({ question: 'Proof expired' });
    await user.click(screen.getByTestId('persona-engineer'));
    await screen.findByText('Proof expired');
    expect(confirm).toBeDisabled();
    expect(toolCalls).toHaveLength(0);
  });

  it('submits the proven contender and its verdict SHA', async () => {
    consoleState = provenSecond;
    const user = userEvent.setup();
    renderAt('/owner');
    const settle = await screen.findByTestId('settle-decision');
    expect(settle).toHaveTextContent('SETTLE D-1 ON CONTENDER 2');
    await user.click(settle);

    const confirm = await screen.findByTestId('confirm-record-charter');
    expect(confirm).toBeDisabled();
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    expect(confirm).toBeDisabled();
    const select = screen.getByLabelText('Evidence kind');
    expect(select).toHaveValue('');
    expect(Array.from(select.querySelectorAll('option'), (option) => option.value)).toEqual([
      '',
      'screenshot',
      'trace',
      'benchmark',
      'unit_test',
    ]);
    await user.selectOptions(select, 'screenshot');
    await user.click(confirm);
    await waitFor(() => expect(toolCalls).toHaveLength(1));
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-1',
        expected_version: 4,
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        kind: 'screenshot',
        review_surface: 'headset_worn',
      },
    });
    expect(toolCalls[0]?.body.rationale).toContain('Contender 2 (Build 2)');
    expect(await screen.findByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
  });

  it.each([
    ['unchanged target', 2, PROVEN_SHA, true],
    ['different full SHA', 2, `${PROVEN_SHA.slice(0, -1)}b`, false],
    ['different contender', 1, PROVEN_SHA, false],
    ['lost proof', 2, null, false],
  ] as const)('scopes web review across a refresh with %s', async (_, index, sha, retained) => {
    consoleState = provenSecond;
    const user = userEvent.setup();
    renderAt('/owner/settle');
    const web = () => screen.getByTestId('settle-review-surface-choice-web-reviewed');
    const confirm = () => screen.getByTestId('confirm-record-charter');
    await user.selectOptions(await screen.findByLabelText('Evidence kind'), 'trace');
    await user.click(web());
    expect(confirm()).toBeEnabled();

    const winner = contender(index, 'pass', true);
    consoleState = stateWith({
      question: 'Refreshed decision',
      proof_attached: !!sha,
      settle_unlocked: !!sha,
      settleable_contender_id: sha ? winner.id : null,
      verified_head_sha: sha,
      contenders: sha
        ? [{ ...winner, human_verdict: { ...winner.human_verdict, head_sha: sha } }]
        : [],
    });
    await user.click(screen.getByTestId('persona-engineer'));
    await screen.findByText('Refreshed decision');
    if (!sha) {
      expect(confirm()).toBeDisabled();
      consoleState = provenSecond;
      await user.click(screen.getByTestId('persona-engineer'));
      await screen.findByText('Which build for D-1?');
    }
    expect(web()).toHaveAttribute('aria-pressed', String(retained));
    if (!retained) {
      expect(confirm()).toBeDisabled();
      await user.click(confirm());
      expect(toolCalls).toHaveLength(0);
      await user.click(web());
    }
    expect(confirm()).toBeEnabled();
    await user.click(confirm());
    await waitFor(() =>
      expect(toolCalls[0]).toMatchObject({
        name: 'select_winner',
        body: { winner_id: winner.id, head_sha: sha ?? PROVEN_SHA, review_surface: 'web_reviewed' },
      }),
    );
  });

  it('shows and sends the only accepted kind without a selection', async () => {
    consoleState = {
      ...provenSecond,
      profile: { surfaces: [{ ...PROFILE.surfaces[0], accepted_kinds: ['benchmark'] }] },
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');
    expect(await screen.findByText('Evidence kind benchmark')).toBeInTheDocument();
    expect(screen.queryByLabelText('Evidence kind')).toBeNull();
    await user.click(screen.getByTestId('settle-review-surface-choice-web-reviewed'));
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() => expect(toolCalls[0]?.body.kind).toBe('benchmark'));
  });

  it('keeps settlement disabled with no accepted kinds', async () => {
    consoleState = {
      ...provenSecond,
      profile: { surfaces: [{ ...PROFILE.surfaces[0], accepted_kinds: [] }] },
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');
    await user.click(await screen.findByTestId('settle-review-surface-choice-web-reviewed'));
    expect(screen.queryByLabelText('Evidence kind')).toBeNull();
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
  });

  it('clears evidence kind on Back and Forward between unlocked decisions', async () => {
    consoleState = twoRecordableDecisions().initial;
    const user = userEvent.setup();
    renderAt('/owner/settle?decision=D-A');
    const picker = await screen.findByTestId('settle-decision-picker');
    pushSameRoute('/owner/settle?decision=D-B');
    await waitFor(() => expect(picker).toHaveValue('D-B'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    await goBack();
    await waitFor(() => expect(picker).toHaveValue('D-A'));
    expect(screen.getByLabelText('Evidence kind')).toHaveValue('');
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'benchmark');
    await goForward();
    await waitFor(() => expect(picker).toHaveValue('D-B'));
    expect(screen.getByLabelText('Evidence kind')).toHaveValue('');
  });

  it('shows a failed human verdict without green or a stamp', async () => {
    consoleState = provenSecond;
    renderAt('/owner');
    const failed = await screen.findByTestId('unproven-human-verdict');
    expect(failed).toHaveTextContent('HUMAN VERDICT · FAIL');
    expect(failed).toHaveTextContent('verdict 1');
    expect(failed.closest('.card')).not.toHaveClass('green');
    expect(screen.getAllByTestId('struck-verdict-stamp')).toHaveLength(1);
  });

  it('lets the owner pick a later decision and carries it to the settle page', async () => {
    const base = stateWith({});
    consoleState = {
      ...base,
      decisions: [
        decisionWith('D-1', {
          question: 'Which build?',
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-1:opt-2',
          verified_head_sha: PROVEN_SHA,
          contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
        }),
        decisionWith('D-2', {
          version: 7,
          surface: 'avatar-hair-asset-pipeline',
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-2:opt-1',
          verified_head_sha: SECOND_PROVEN_SHA,
          contenders: [contender(1, 'pass', true, 'D-2'), contender(2, 'fail', false, 'D-2')],
        }),
      ],
    };
    const user = userEvent.setup();
    renderAt('/owner');
    const settle = await screen.findByTestId('settle-decision');
    expect(settle).toHaveTextContent('SETTLE D-1 ON CONTENDER 2');

    await user.selectOptions(screen.getByTestId('owner-decision-picker'), 'D-2');
    expect(settle).toHaveTextContent('SETTLE D-2 ON CONTENDER 1');
    expect(screen.getAllByTestId('cage-match-decision')[1]).toHaveAttribute(
      'data-selected',
      'true',
    );
    await user.click(settle);

    expect(await screen.findByTestId('settle-decision-picker')).toHaveValue('D-2');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-2');
    const confirm = screen.getByTestId('confirm-record-charter');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'evidence');
    await user.click(confirm);
    await waitFor(() => expect(toolCalls).toHaveLength(1));
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-2',
        expected_version: 7,
        winner_id: 'D-2:opt-1',
        head_sha: SECOND_PROVEN_SHA,
        // avatar-hair-asset-pipeline does not accept 'trace'.
        kind: 'evidence',
        review_surface: 'headset_worn',
      },
    });
    expect(await screen.findByTestId('charter-recorded')).toHaveTextContent('D-2 recorded');
  });

  it('defaults the settle page to a later unlocked decision and sends an authoring kind', async () => {
    const base = stateWith({});
    consoleState = {
      ...base,
      decisions: [
        decisionWith('D-1', {
          question: 'Which build?',
          contenders: [contender(1, 'fail'), contender(2, null)],
        }),
        decisionWith('D-2', {
          version: 3,
          surface: 'authoring-governance-ci',
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-2:opt-2',
          verified_head_sha: SECOND_PROVEN_SHA,
          contenders: [contender(1, 'fail', false, 'D-2'), contender(2, 'pass', true, 'D-2')],
        }),
      ],
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');
    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-2');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-2');

    await user.selectOptions(picker, 'D-1');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-1');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(toolCalls).toHaveLength(0);

    await user.selectOptions(picker, 'D-2');
    const confirm = screen.getByTestId('confirm-record-charter');
    expect(confirm).toBeDisabled();
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'ci_check');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(toolCalls).toHaveLength(1));
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-2',
        expected_version: 3,
        winner_id: 'D-2:opt-2',
        head_sha: SECOND_PROVEN_SHA,
        // authoring-governance-ci does not accept 'trace'.
        kind: 'ci_check',
        review_surface: 'headset_worn',
      },
    });
  });

  it('keeps the settled decision and its message on /owner/settle after the reload', async () => {
    const unlocked = (id: string) =>
      decisionWith(id, {
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: `${id}:opt-2`,
        verified_head_sha: PROVEN_SHA,
        contenders: [contender(1, 'fail', false, id), contender(2, 'pass', true, id)],
      });
    consoleState = { ...stateWith({}), decisions: [unlocked('D-1'), unlocked('D-2')] };
    stateAfterSettle = {
      ...stateWith({}),
      decisions: [
        { ...unlocked('D-1'), status: 'certified', settle_unlocked: false },
        unlocked('D-2'),
      ],
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');
    expect(await screen.findByTestId('settle-decision-picker')).toHaveValue('D-1');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));

    await waitFor(() =>
      expect(screen.getByTestId('settlement-diff')).toHaveTextContent('Certified Means'),
    );
    expect(screen.getByTestId('settle-decision-picker')).toHaveValue('D-1');
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
  });

  it('keeps charter recording confirmation tied to the selected decision', async () => {
    const recordable = (id: string) =>
      decisionWith(id, {
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: `${id}:opt-2`,
        verified_head_sha: PROVEN_SHA,
        contenders: [contender(1, 'fail', false, id), contender(2, 'pass', true, id)],
      });
    consoleState = {
      ...stateWith({}),
      decisions: [
        recordable('D-A'),
        {
          ...recordable('D-B'),
          status: 'certified',
          settle_unlocked: false,
        },
        decisionWith('D-C', {
          contenders: [contender(1, null, false, 'D-C'), contender(2, null, false, 'D-C')],
        }),
      ],
    };
    stateAfterSettle = {
      ...(consoleState as object),
      decisions: [
        { ...recordable('D-A'), status: 'certified', settle_unlocked: false },
        {
          ...recordable('D-B'),
          status: 'certified',
          settle_unlocked: false,
        },
        decisionWith('D-C', {
          contenders: [contender(1, null, false, 'D-C'), contender(2, null, false, 'D-C')],
        }),
      ],
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');

    // Record A.
    expect(await screen.findByTestId('settle-decision-picker')).toHaveValue('D-A');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() => expect(toolCalls).toHaveLength(1));
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: { decision_id: 'D-A' },
    });
    expect(await screen.findByTestId('charter-recorded')).toHaveTextContent('D-A recorded');

    // Switch to already certified B: status names B only.
    await user.selectOptions(screen.getByTestId('settle-decision-picker'), 'D-B');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-B');
    const recorded = screen.getByTestId('charter-recorded');
    expect(recorded).toHaveTextContent('D-B recorded');
    expect(recorded).not.toHaveTextContent('D-A');

    // Switch to unrecorded pending C: no status.
    await user.selectOptions(screen.getByTestId('settle-decision-picker'), 'D-C');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-C');
    expect(screen.queryByTestId('charter-recorded')).toBeNull();

    // Switching must issue no extra select_winner calls.
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1);
  });

  it('resets review surface choice between unlocked decisions and only settles B after a fresh choice', async () => {
    const base = stateWith({});
    consoleState = {
      ...base,
      decisions: [
        decisionWith('D-1', {
          version: 4,
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-1:opt-2',
          verified_head_sha: PROVEN_SHA,
          contenders: [contender(1, 'fail', false, 'D-1'), contender(2, 'pass', true, 'D-1')],
        }),
        decisionWith('D-2', {
          version: 7,
          surface: 'avatar-hair-asset-pipeline',
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-2:opt-1',
          verified_head_sha: SECOND_PROVEN_SHA,
          contenders: [contender(1, 'pass', true, 'D-2'), contender(2, 'fail', false, 'D-2')],
        }),
      ],
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');

    expect(await screen.findByTestId('settle-decision-picker')).toHaveValue('D-1');

    // Choose a surface for A, then switch to B before submitting.
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'benchmark');
    expect(screen.getByTestId('settle-review-surface-choice-headset-worn')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.selectOptions(screen.getByTestId('settle-decision-picker'), 'D-2');

    expect(screen.getByLabelText('Evidence kind')).toHaveValue('');
    // Both surface buttons reset; confirmation stays disabled; no write.
    expect(screen.getByTestId('settle-review-surface-choice-web-reviewed')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByTestId('settle-review-surface-choice-headset-worn')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(0);

    // Choose web review for B and settle.
    await user.click(screen.getByTestId('settle-review-surface-choice-web-reviewed'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'evidence');
    const confirm = screen.getByTestId('confirm-record-charter');
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    await waitFor(() =>
      expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1),
    );
    const selectWinnerCalls = toolCalls.filter((c) => c.name === 'select_winner');
    expect(selectWinnerCalls).toHaveLength(1);
    expect(selectWinnerCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-2',
        expected_version: 7,
        winner_id: 'D-2:opt-1',
        head_sha: SECOND_PROVEN_SHA,
        kind: 'evidence',
        review_surface: 'web_reviewed',
      },
    });
  });

  it('locks settlement when the surface has no accepted kind in the profile', async () => {
    consoleState = stateWith({
      surface: 'avatar-hair-asset-pipeline',
      proof_attached: true,
      settle_unlocked: true,
      settleable_contender_id: 'D-1:opt-2',
      verified_head_sha: PROVEN_SHA,
      contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
    });
    // Replace the profile with one that omits this decision's surface.
    (consoleState as { profile: unknown }).profile = {
      surfaces: PROFILE.surfaces.filter((surface) => surface.id !== 'avatar-hair-asset-pipeline'),
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');
    expect(await screen.findByTestId('settlement-diff')).toHaveTextContent('D-1');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(toolCalls).toHaveLength(0);
  });

  it.each([
    ['fail', {}],
    ['partial', {}],
    ['pass', {}],
    // A proof badge alone never unlocks: the engine must name contender and SHA.
    ['pass', { proof_attached: true, settle_unlocked: true }],
    ['pass', { settle_unlocked: true, settleable_contender_id: 'D-1:opt-1' }],
  ])('stays locked on an unproven %s verdict %j', async (result, extra) => {
    consoleState = stateWith({ contenders: [contender(1, result), contender(2, null)], ...extra });
    const user = userEvent.setup();
    renderAt('/owner');
    expect(await screen.findByTestId('unproven-human-verdict')).toBeInTheDocument();
    expect(screen.getByTestId('settle-decision-locked')).toBeDisabled();
    expect(screen.queryByTestId('settle-decision')).toBeNull();

    renderAt('/owner/settle');
    await user.click(await screen.findByTestId('settle-review-surface-choice-headset-worn'));
    expect(screen.queryByLabelText('Evidence kind')).toBeNull();
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(toolCalls).toHaveLength(0);
  });

  it('does not pull the owner back when they leave while a settlement is pending', async () => {
    consoleState = provenSecond;
    const gate = deferred<Response>();
    selectWinnerImpl = () => gate.promise;
    renderAt('/owner/settle?decision=D-1');

    const user = userEvent.setup();
    await user.click(await screen.findByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    expect(screen.getByLabelText('Evidence kind')).toBeDisabled();
    await waitFor(() => expect(toolCalls).toHaveLength(1));
    await user.click(screen.getByRole('link', { name: 'Brand' }));
    await waitFor(() => expect(window.location.pathname).toBe('/'));

    const consoleReloaded = new Promise<void>((resolve) => {
      consoleStateImpl = async () => {
        resolve();
        return json(consoleState);
      };
    });
    gate.resolve(json({ ok: true }));
    await consoleReloaded;
    expect(window.location.pathname).toBe('/');
    expect(screen.queryByTestId('settle-decision-picker')).not.toBeInTheDocument();
  });

  it('ignores rapid repeat confirm clicks while settlement is pending', async () => {
    const base = stateWith({});
    consoleState = {
      ...base,
      decisions: [
        decisionWith('D-1', {
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-1:opt-2',
          verified_head_sha: PROVEN_SHA,
          contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
        }),
        decisionWith('D-2', {
          version: 5,
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-2:opt-2',
          verified_head_sha: SECOND_PROVEN_SHA,
          contenders: [contender(1, 'fail', false, 'D-2'), contender(2, 'pass', true, 'D-2')],
        }),
      ],
    };
    const gate = deferred<Response>();
    selectWinnerImpl = async () => {
      if (stateAfterSettle) consoleState = stateAfterSettle;
      return gate.promise;
    };
    renderAt('/owner/settle');

    const user = userEvent.setup();
    await user.click(await screen.findByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    const confirm = screen.getByTestId('confirm-record-charter');
    // Two rapid activations before the deferred select_winner settles.
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1),
    );
    await waitFor(() => expect(confirm).toBeDisabled());
    expect(screen.getByTestId('settle-decision-picker')).toBeDisabled();

    gate.resolve(json({ ok: true }));
    await waitFor(() =>
      expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-1 recorded'),
    );
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-1',
        expected_version: 4,
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        kind: 'trace',
      },
    });
  });

  it('allows retry after a rejected select_winner call', async () => {
    consoleState = provenSecond;
    let attempt = 0;
    selectWinnerImpl = async () => {
      attempt += 1;
      if (attempt === 1) {
        return json({ message: 'conflict' }, 409);
      }
      if (stateAfterSettle) consoleState = stateAfterSettle;
      return json({ ok: true });
    };
    const user = userEvent.setup();
    renderAt('/owner/settle');

    await user.click(await screen.findByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    const confirm = screen.getByTestId('confirm-record-charter');
    await user.click(confirm);

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('conflict'));
    expect(screen.queryByTestId('charter-recorded')).toBeNull();
    expect(confirm).toBeEnabled();
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1);

    // Rejection releases the guard so the same decision can be retried.
    await user.click(confirm);
    await waitFor(() =>
      expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-1 recorded'),
    );
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(2);
    expect(toolCalls[1]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-1',
        expected_version: 4,
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        kind: 'trace',
        review_surface: 'headset_worn',
      },
    });
  });

  it('treats a stale decision link as unavailable and requires explicit recovery', async () => {
    consoleState = provenSecond; // D-1 unlocked, only 1 decision
    const user = userEvent.setup();
    renderAt('/owner/settle?decision=D-STALE');

    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-STALE');
    expect(screen.getByTestId('settle-decision-unavailable')).toHaveTextContent('unavailable');
    expect(screen.queryByTestId('settlement-diff')).toBeNull();
    expect(screen.queryByTestId('confirm-record-charter')).toBeNull();
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(0);

    // Even with one alternative, the owner must choose it explicitly.
    await user.selectOptions(picker, 'D-1');
    expect(screen.queryByTestId('settle-decision-unavailable')).toBeNull();
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-1');
    const confirm = screen.getByTestId('confirm-record-charter');
    expect(confirm).toBeDisabled();
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(0);

    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-1',
        expected_version: 4,
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        kind: 'trace',
        review_surface: 'headset_worn',
      },
    });
  });

  it('treats blank or repeated decision params as unavailable without falling back', async () => {
    const base = stateWith({});
    consoleState = {
      ...base,
      decisions: [
        decisionWith('D-1', {
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-1:opt-2',
          verified_head_sha: PROVEN_SHA,
          contenders: [contender(1, 'fail'), contender(2, 'pass', true)],
        }),
        decisionWith('D-2', {
          version: 5,
          proof_attached: true,
          settle_unlocked: true,
          settleable_contender_id: 'D-2:opt-2',
          verified_head_sha: SECOND_PROVEN_SHA,
          contenders: [contender(1, 'fail', false, 'D-2'), contender(2, 'pass', true, 'D-2')],
        }),
      ],
    };
    const user = userEvent.setup();

    renderAt('/owner/settle?decision=');
    const blankPicker = await screen.findByTestId('settle-decision-picker');
    expect(blankPicker).toHaveValue('');
    expect(screen.getByTestId('settle-decision-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('settlement-diff')).toBeNull();
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(0);

    renderAt('/owner/settle?decision=D-1&decision=D-2');
    const repeatedPicker = await screen.findByTestId('settle-decision-picker');
    expect(repeatedPicker).toHaveValue('');
    expect(screen.getByTestId('settle-decision-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('settlement-diff')).toBeNull();
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(0);

    // Explicit recovery after an ambiguous link: pick, choose surface, submit.
    await user.selectOptions(repeatedPicker, 'D-2');
    expect(screen.queryByTestId('settle-decision-unavailable')).toBeNull();
    await user.click(screen.getByTestId('settle-review-surface-choice-web-reviewed'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    const confirm = screen.getByTestId('confirm-record-charter');
    await user.click(confirm);
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-2',
        expected_version: 5,
        winner_id: 'D-2:opt-2',
        head_sha: SECOND_PROVEN_SHA,
        kind: 'trace',
        review_surface: 'web_reviewed',
      },
    });
  });

  it('keeps a successful decision from being resubmitted when reload fails', async () => {
    consoleState = provenSecond;
    const settleGate = deferred<Response>();
    selectWinnerImpl = async () => settleGate.promise;
    const user = userEvent.setup();
    renderAt('/owner/settle');

    await user.click(await screen.findByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    const confirm = screen.getByTestId('confirm-record-charter');
    await user.click(confirm);
    await waitFor(() =>
      expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1),
    );

    // select_winner succeeds, but the follow-up console-state reload fails.
    consoleStateImpl = async () => {
      throw new Error('reload exploded');
    };
    settleGate.resolve(json({ ok: true }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('reload exploded'));
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
    expect(confirm).toBeDisabled();

    // The successful decision must not be sent again.
    fireEvent.click(confirm);
    expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(1);
  });

  it('remembers every recorded decision across failed charter refreshes', async () => {
    const recordable = (id: string) =>
      decisionWith(id, {
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: `${id}:opt-2`,
        verified_head_sha: PROVEN_SHA,
        contenders: [contender(1, 'fail', false, id), contender(2, 'pass', true, id)],
      });
    consoleState = { ...stateWith({}), decisions: [recordable('D-A'), recordable('D-B')] };
    const user = userEvent.setup();
    renderAt('/owner/settle');
    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-A');

    // Every console refresh after a write fails from here on.
    consoleStateImpl = async () => {
      throw new Error('refresh exploded');
    };

    // Record A using web review; its post-write refresh fails.
    await user.click(screen.getByTestId('settle-review-surface-choice-web-reviewed'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('refresh exploded'));
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-A recorded');

    // Record B using web review; its post-write refresh fails too.
    await user.selectOptions(picker, 'D-B');
    expect(screen.queryByTestId('charter-recorded')).toBeNull();
    await user.click(screen.getByTestId('settle-review-surface-choice-web-reviewed'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    const confirm = screen.getByTestId('confirm-record-charter');
    await user.click(confirm);
    await waitFor(() =>
      expect(toolCalls.filter((c) => c.name === 'select_winner')).toHaveLength(2),
    );
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('refresh exploded'));
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-B recorded');

    // Pick A again: the earlier write is still remembered, on selection.
    await user.selectOptions(picker, 'D-A');
    const recorded = screen.getByTestId('charter-recorded');
    expect(recorded).toHaveTextContent('D-A recorded');
    expect(recorded).not.toHaveTextContent('D-B');
    // Choosing web review again must not unlock a duplicate write for A.
    await user.click(screen.getByTestId('settle-review-surface-choice-web-reviewed'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);

    // Both notices stay tied to their selection, and exactly two writes happened.
    await user.selectOptions(picker, 'D-B');
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-B recorded');
    const selectWinnerCalls = toolCalls.filter((c) => c.name === 'select_winner');
    expect(selectWinnerCalls).toHaveLength(2);
    expect(selectWinnerCalls.map((c) => c.body.decision_id)).toEqual(['D-A', 'D-B']);
    for (const call of selectWinnerCalls) {
      expect(call.body).toMatchObject({ review_surface: 'web_reviewed' });
    }
  });

  it('keeps the settlement link in sync when the picker changes and preserves unrelated params', async () => {
    const unlocked = (id: string) =>
      decisionWith(id, {
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: `${id}:opt-2`,
        verified_head_sha: PROVEN_SHA,
        contenders: [contender(1, 'fail', false, id), contender(2, 'pass', true, id)],
      });
    consoleState = { ...stateWith({}), decisions: [unlocked('D-A'), unlocked('D-B')] };
    const user = userEvent.setup();
    renderAt('/owner/settle?decision=D-A&ref=keep%20this&other=1');

    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-A');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-A');

    // A surface chosen for A must not carry over to B.
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    expect(screen.getByTestId('settle-review-surface-choice-headset-worn')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await user.selectOptions(picker, 'D-B');

    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).getAll('decision')).toEqual(['D-B']),
    );
    const params = new URLSearchParams(window.location.search);
    expect(params.get('ref')).toBe('keep this');
    expect(params.get('other')).toBe('1');
    expect(screen.getByTestId('settle-decision-picker')).toHaveValue('D-B');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-B');
    expect(screen.getByTestId('settle-review-surface-choice-headset-worn')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(0);

    // Reloading the copied link reopens B and its preview, not A.
    const copiedLink = `${window.location.pathname}${window.location.search}`;
    renderAt(copiedLink);
    expect(await screen.findByTestId('settle-decision-picker')).toHaveValue('D-B');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-B');
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(0);
  });

  it('encodes opaque decision ids, replaces duplicate params on explicit selection, and survives reload', async () => {
    const opaqueId = 'D/B&?=+';
    const unlocked = (id: string) =>
      decisionWith(id, {
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: `${id}:opt-2`,
        verified_head_sha: PROVEN_SHA,
        contenders: [contender(1, 'fail', false, id), contender(2, 'pass', true, id)],
      });
    consoleState = { ...stateWith({}), decisions: [unlocked('D-A'), unlocked(opaqueId)] };
    const user = userEvent.setup();

    // Duplicate decision params stay blocked until an explicit selection.
    renderAt('/owner/settle?ref=x&decision=D-A&decision=D-A');
    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('');
    expect(screen.getByTestId('settle-decision-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('settlement-diff')).toBeNull();

    // Explicit selection collapses the duplicates to one encoded param.
    await user.selectOptions(picker, opaqueId);
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).getAll('decision')).toEqual([opaqueId]),
    );
    const params = new URLSearchParams(window.location.search);
    expect(params.get('ref')).toBe('x');
    // The raw separator characters in the id must be percent-encoded.
    expect(window.location.search).toContain(encodeURIComponent(opaqueId));
    expect(screen.queryByTestId('settle-decision-unavailable')).toBeNull();
    expect(screen.getByTestId('settle-decision-picker')).toHaveValue(opaqueId);
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent(opaqueId);
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();

    // Reloading the copied link shows the opaque decision and its preview.
    const copiedLink = `${window.location.pathname}${window.location.search}`;
    renderAt(copiedLink);
    expect(await screen.findByTestId('settle-decision-picker')).toHaveValue(opaqueId);
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent(opaqueId);

    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: { decision_id: opaqueId, winner_id: `${opaqueId}:opt-2` },
    });
    expect(new URLSearchParams(window.location.search).getAll('decision')).toEqual([opaqueId]);
    expect(new URLSearchParams(window.location.search).get('ref')).toBe('x');
  });

  it('keeps a late successful settlement scoped to A when Back returns to B', async () => {
    const { initial, afterASettles } = twoRecordableDecisions();
    consoleState = initial;
    stateAfterSettle = afterASettles;
    const gate = deferred<Response>();
    selectWinnerImpl = async () => {
      consoleState = stateAfterSettle;
      return gate.promise;
    };
    const refreshCount = countConsoleRefreshes();
    const user = userEvent.setup();

    // Land on B first, then navigate (push) to A on the same route.
    renderAt('/owner/settle?decision=D-B&ref=from-b&other=1');
    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-B');
    pushSameRoute('/owner/settle?decision=D-A&ref=from-a&other=2');
    await waitFor(() => expect(picker).toHaveValue('D-A'));
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-A');

    // Submit A, then use browser Back to B while select_winner is pending.
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );
    expect(toolCalls[0]?.body.decision_id).toBe('D-A');
    await goBack();
    await waitFor(() => expect(picker).toHaveValue('D-B'));
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-B');

    const refreshesBeforeResolve = refreshCount();
    gate.resolve(json({ ok: true }));

    // B and its query parameters survive the late success untouched, and the
    // settled A is refreshed exactly once.
    await waitFor(() => {
      expect(picker).not.toBeDisabled();
      expect(picker).toHaveValue('D-B');
      expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-B');
    });
    expect(refreshCount()).toBe(refreshesBeforeResolve + 1);
    expect(screen.queryByTestId('charter-recorded')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    const bParams = new URLSearchParams(window.location.search);
    expect(bParams.getAll('decision')).toEqual(['D-B']);
    expect(bParams.get('ref')).toBe('from-b');
    expect(bParams.get('other')).toBe('1');

    // Forward returns to the submitted A entry: the write stayed recorded.
    await goForward();
    await waitFor(() => expect(picker).toHaveValue('D-A'));
    expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-A recorded');
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    const aParams = new URLSearchParams(window.location.search);
    expect(aParams.getAll('decision')).toEqual(['D-A']);
    expect(aParams.get('ref')).toBe('from-a');
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1);
  });

  it('keeps the URL on B when A settles at the moment Back shows B', async () => {
    const { initial, afterASettles } = twoRecordableDecisions();
    consoleState = initial;
    const gate = deferred<Response>();
    selectWinnerImpl = async () => {
      consoleState = afterASettles;
      return gate.promise;
    };
    const user = userEvent.setup();
    renderAt('/owner/settle?decision=D-B');
    const picker = await screen.findByTestId('settle-decision-picker');
    pushSameRoute('/owner/settle?decision=D-A');
    await waitFor(() => expect(picker).toHaveValue('D-A'));
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );

    // Finish the write as soon as B is in the document, before passive effects run.
    const diff = screen.getByTestId('settlement-diff');
    const observer = new MutationObserver(() => {
      if (diff.textContent?.includes('(D-B)')) {
        gate.resolve(json({ ok: true }));
      }
    });
    observer.observe(diff, { characterData: true, childList: true, subtree: true });
    window.history.back();
    await waitFor(() => expect(picker).toHaveValue('D-B'));
    await waitFor(() => expect(picker).not.toBeDisabled());
    observer.disconnect();

    expect(new URLSearchParams(window.location.search).getAll('decision')).toEqual(['D-B']);
    expect(picker).toHaveValue('D-B');
  });

  it('keeps a late settlement failure scoped to A when Back returns to B', async () => {
    const { initial } = twoRecordableDecisions();
    consoleState = initial;
    const gate = deferred<Response>();
    selectWinnerImpl = () => gate.promise;
    const refreshCount = countConsoleRefreshes();
    const user = userEvent.setup();

    renderAt('/owner/settle?decision=D-B&ref=from-b&other=1');
    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-B');
    pushSameRoute('/owner/settle?decision=D-A&ref=from-a&other=2');
    await waitFor(() => expect(picker).toHaveValue('D-A'));

    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );
    expect(toolCalls[0]?.body.decision_id).toBe('D-A');
    await goBack();
    await waitFor(() => expect(picker).toHaveValue('D-B'));

    const refreshesBeforeResolve = refreshCount();
    gate.resolve(json({ message: 'conflict' }, 409));
    await waitFor(() => expect(picker).not.toBeDisabled());

    // B shows no error from A's submission, keeps its parameters, and is
    // not refreshed by a write that never landed.
    expect(refreshCount()).toBe(refreshesBeforeResolve);
    expect(picker).toHaveValue('D-B');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent('D-B');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('charter-recorded')).toBeNull();
    const bParams = new URLSearchParams(window.location.search);
    expect(bParams.getAll('decision')).toEqual(['D-B']);
    expect(bParams.get('ref')).toBe('from-b');
    expect(bParams.get('other')).toBe('1');

    // The failure is scoped to A: it surfaces when the owner returns there.
    await goForward();
    await waitFor(() => expect(picker).toHaveValue('D-A'));
    expect(screen.getByRole('alert')).toHaveTextContent('conflict');
    expect(screen.queryByTestId('charter-recorded')).toBeNull();
    const aParams = new URLSearchParams(window.location.search);
    expect(aParams.getAll('decision')).toEqual(['D-A']);
    expect(aParams.get('ref')).toBe('from-a');
    expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1);
  });

  it('pins the URL and refreshes once when a deferred success lands on the unchanged selection', async () => {
    const { initial, afterASettles } = twoRecordableDecisions();
    consoleState = initial;
    stateAfterSettle = afterASettles;
    const gate = deferred<Response>();
    selectWinnerImpl = async () => {
      consoleState = stateAfterSettle;
      return gate.promise;
    };
    const refreshCount = countConsoleRefreshes();
    const user = userEvent.setup();

    renderAt('/owner/settle?decision=D-A&ref=keep%20this&other=1');
    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-A');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );

    const refreshesBeforeResolve = refreshCount();
    gate.resolve(json({ ok: true }));
    await waitFor(() =>
      expect(screen.getByTestId('charter-recorded')).toHaveTextContent('D-A recorded'),
    );
    await waitFor(() => expect(picker).not.toBeDisabled());

    expect(refreshCount()).toBe(refreshesBeforeResolve + 1);
    expect(picker).toHaveValue('D-A');
    const params = new URLSearchParams(window.location.search);
    expect(params.getAll('decision')).toEqual(['D-A']);
    expect(params.get('ref')).toBe('keep this');
    expect(params.get('other')).toBe('1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a deferred failure under its own selection when it lands unchanged', async () => {
    const { initial } = twoRecordableDecisions();
    consoleState = initial;
    const gate = deferred<Response>();
    selectWinnerImpl = () => gate.promise;
    const refreshCount = countConsoleRefreshes();
    const user = userEvent.setup();

    renderAt('/owner/settle?decision=D-A&ref=keep%20this&other=1');
    const picker = await screen.findByTestId('settle-decision-picker');
    expect(picker).toHaveValue('D-A');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await user.click(screen.getByTestId('confirm-record-charter'));
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );

    const refreshesBeforeResolve = refreshCount();
    gate.resolve(json({ message: 'conflict' }, 409));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('conflict'));
    await waitFor(() => expect(picker).not.toBeDisabled());

    expect(refreshCount()).toBe(refreshesBeforeResolve);
    expect(picker).toHaveValue('D-A');
    expect(screen.queryByTestId('charter-recorded')).toBeNull();
    const params = new URLSearchParams(window.location.search);
    expect(params.getAll('decision')).toEqual(['D-A']);
    expect(params.get('ref')).toBe('keep this');
    expect(params.get('other')).toBe('1');
  });
});
