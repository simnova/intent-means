import { App } from '@intentmeans/admin';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function contender(index: number, result: string | null, proven = false) {
  return {
    id: `D-1:opt-${index}`,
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

function stateWith(decision: Record<string, unknown>) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', constraints: [] },
    locked_constraints: [],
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
    decisions: [
      {
        id: 'D-1',
        version: 4,
        status: 'awaiting_real_surface',
        question: 'Which build?',
        constraint_ids: ['CON-CLIN-03'],
        current_head_sha: PR_SHA,
        proof_attached: false,
        settle_unlocked: false,
        settleable_contender_id: null,
        verified_head_sha: null,
        ...decision,
      },
    ],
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

  beforeEach(() => {
    toolCalls.length = 0;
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
          return json(consoleState);
        }
        if (url.includes('/v1/')) {
          toolCalls.push({
            name: url.split('/v1/')[1] ?? '',
            body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          });
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  function renderAt(path: string) {
    render(
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>,
    );
  }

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
    await user.click(confirm);
    await waitFor(() => expect(toolCalls).toHaveLength(1));
    expect(toolCalls[0]).toMatchObject({
      name: 'select_winner',
      body: {
        decision_id: 'D-1',
        expected_version: 4,
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        review_surface: 'headset_worn',
      },
    });
    expect(toolCalls[0]?.body.rationale).toContain('Contender 2 (Build 2)');
    expect(await screen.findByTestId('charter-recorded')).toHaveTextContent('D-1 recorded');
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
    expect(screen.getByTestId('confirm-record-charter')).toBeDisabled();
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(toolCalls).toHaveLength(0);
  });
});
