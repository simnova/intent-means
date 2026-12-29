import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PINNED_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_SHA = '1111111111111111111111111111111111111111';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let receipts: Array<Record<string, unknown>> = [];
let recordEvidenceResponse: unknown = { ok: true };
const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];

function consoleState() {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: {
      principal_id: 'cls_maya',
      role: 'delegated_closer',
      closer_scope: { constraint_ids: ['CON-CLIN-03'], surfaces: ['quest3-webxr-runtime'] },
    },
    intent: {
      purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
      constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    personas: [],
    pull_requests: [
      {
        pr_number: 13,
        head_sha: PINNED_SHA,
        head_sha_short: '2a5c992',
        head_branch: 'feat/api-friction-fixes-v2',
        github_repo_id: 1230462619,
        amber: true,
        cleared: false,
        path_group_limit: 2,
        path_groups: [],
        triggered_constraints: [
          {
            id: 'CON-CLIN-03',
            invariant: 'comfort',
            touched: true,
            surface: 'quest3-webxr-runtime',
            requires_review_surface: null,
            accepted_kinds: ['trace'],
            watch_paths: ['apps/ui-xr/'],
            definition_sha256: 'def-3',
          },
        ],
        changed_files: [],
      },
    ],
    decisions: [],
    receipts,
  };
}

beforeEach(() => {
  receipts = [];
  recordEvidenceResponse = { ok: true };
  toolCalls.length = 0;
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
        return json(consoleState());
      }
      if (url.includes('/v1/')) {
        const name = url.split('/v1/')[1] ?? '';
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        toolCalls.push({ name, body });
        return json(name === 'record_evidence' ? recordEvidenceResponse : { ok: true });
      }
      return json({}, 404);
    }),
  );
});

async function renderConfirm() {
  // Simulate arriving via the closer flow, where the reviewed SHA was pinned.
  sessionStorage.setItem('im-reviewed-sha:prj_openclinxr:1230462619:13', PINNED_SHA);
  openAdmin('/closer/confirm');
  return screen.findByTestId('receipt-CON-CLIN-03');
}

async function renderSealable(user: ReturnType<typeof userEvent.setup>) {
  openAdmin('/closer');
  await user.click(await screen.findByTestId('cover-CON-CLIN-03'));
  await user.click(screen.getByTestId('verdict-pass'));
  await user.type(screen.getByTestId('verdict-notes'), 'Fresh observation notes');
  await user.click(screen.getByTestId('review-confirm-verdict'));
  return screen.findByTestId('receipt-CON-CLIN-03');
}

describe('closer receipt card binds to the reviewed SHA and real result', () => {
  it('shows a stored receipt only for the pinned SHA, using its own summary, surface and SHA', async () => {
    receipts = [
      {
        id: 'EV-MATCH-1',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'pass',
        summary: 'Stored matching summary',
        review_surface: 'headset_worn',
        environment_tier: 'real_surface_verdict',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    await waitFor(() => expect(card).toHaveClass('green'));

    const stamp = within(card).getByTestId('struck-verdict-stamp');
    expect(stamp).toHaveTextContent('SEALED · REAL-SURFACE PASS');
    expect(stamp).toHaveTextContent('Stored matching summary');
    expect(stamp).toHaveTextContent('SHA 2a5c992');
    expect(within(card).getByTestId('review-surface-headset-worn')).toBeInTheDocument();
    expect(card).toHaveTextContent('receipt EV-MATCH-1');
    expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('receipt EV-MATCH-1');
    expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('result pass');
  });

  it('ignores a stored receipt for a different SHA and stays non-green and unsealed', async () => {
    receipts = [
      {
        id: 'EV-OLD-1',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'pass',
        summary: 'Old verdict for another commit',
        review_surface: 'headset_worn',
        head_sha: OTHER_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    await waitFor(() => {
      expect(card).toHaveTextContent('No human verdict recorded for this constraint.');
    });

    expect(card).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(card).not.toHaveTextContent('EV-OLD-1');
    expect(card).not.toHaveTextContent('Old verdict for another commit');
    const provenance = screen.getByTestId('provenance-drawer-body').textContent ?? '';
    expect(provenance).toContain(PINNED_SHA);
    expect(provenance).not.toContain('EV-OLD-1');
    expect(provenance).not.toContain('EV-2026-1225-041');
  });

  it.each([
    ['another constraint', { target_type: 'constraint', target_id: 'CON-CLIN-01' }],
    ['a decision that shares the id', { target_type: 'decision', target_id: 'CON-CLIN-03' }],
  ])('does not treat a verdict on %s as the receipt', async (_label, target) => {
    receipts = [
      {
        id: 'EV-ELSEWHERE-1',
        ...target,
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'pass',
        summary: 'Verdict on a different target',
        review_surface: 'headset_worn',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    await waitFor(() => {
      expect(card).toHaveTextContent('No human verdict recorded for this constraint.');
    });

    expect(card).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(card).not.toHaveTextContent('EV-ELSEWHERE-1');
  });

  it('labels a matching fail receipt as FAIL, never PASS', async () => {
    receipts = [
      {
        id: 'EV-FAIL-1',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'fail',
        summary: 'Stored fail summary',
        review_surface: 'headset_worn',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    const stamp = await within(card).findByTestId('struck-verdict-stamp');

    expect(stamp).toHaveTextContent('SEALED · REAL-SURFACE FAIL');
    expect(stamp).toHaveTextContent('Stored fail summary');
    expect(stamp).toHaveTextContent('SHA 2a5c992');
    expect(card.textContent).not.toContain('PASS');
    expect(card).not.toHaveClass('green');
    expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('receipt EV-FAIL-1');
    expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('result fail');
  });

  it('labels a matching partial receipt as PARTIAL with its web surface, never PASS', async () => {
    receipts = [
      {
        id: 'EV-PARTIAL-1',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'partial',
        summary: 'Stored partial summary',
        review_surface: 'web_reviewed',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    const stamp = await within(card).findByTestId('struck-verdict-stamp');

    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN) · PARTIAL');
    expect(stamp).toHaveTextContent('Stored partial summary');
    expect(stamp).toHaveTextContent('SHA 2a5c992');
    expect(card.textContent).not.toContain('PASS');
    expect(card).not.toHaveClass('green');
    expect(within(card).getByTestId('review-surface-web-reviewed')).toBeInTheDocument();
    expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('result partial');
  });

  it('after a fresh seal shows the evidence_id returned by record_evidence and the submitted result', async () => {
    recordEvidenceResponse = { evidence_id: 'EV-REAL-777', review_surface: 'headset_worn' };
    const user = userEvent.setup();
    const card = await renderSealable(user);

    await user.click(screen.getByTestId('review-surface-choice-headset-worn'));
    await user.click(screen.getByTestId('confirm-strike-seal'));

    await waitFor(() => expect(card).toHaveClass('green'));
    const recorded = toolCalls.find((call) => call.name === 'record_evidence');
    expect(recorded?.body).toMatchObject({ head_sha: PINNED_SHA, result: 'pass' });

    const stamp = within(card).getByTestId('struck-verdict-stamp');
    expect(stamp).toHaveTextContent('SEALED · REAL-SURFACE PASS');
    expect(stamp).toHaveTextContent('SHA 2a5c992');
    expect(card).toHaveTextContent('receipt EV-REAL-777');
    expect(card).toHaveTextContent('result pass');
    const provenance = screen.getByTestId('provenance-drawer-body');
    expect(provenance).toHaveTextContent('receipt EV-REAL-777');
    expect(provenance).toHaveTextContent('result pass');
    expect(provenance.textContent).not.toContain('EV-2026-1225-041');
  });

  it.each([
    ['missing evidence_id', { ok: true, review_surface: 'web_reviewed' }],
    ['empty evidence_id', { evidence_id: '', review_surface: 'web_reviewed' }],
    ['whitespace-only evidence_id', { evidence_id: '   \n\t  ', review_surface: 'web_reviewed' }],
    ['non-string evidence_id', { evidence_id: 42, review_surface: 'web_reviewed' }],
    [
      'malformed object evidence_id',
      { evidence_id: { id: 'EV-BAD' }, review_surface: 'web_reviewed' },
    ],
  ])(
    'treats a 2xx record_evidence response with %s as an unconfirmed write',
    async (_label, response) => {
      recordEvidenceResponse = response;
      const user = userEvent.setup();
      const card = await renderSealable(user);

      await user.click(screen.getByTestId('review-surface-choice-web-reviewed'));
      await user.click(screen.getByTestId('confirm-strike-seal'));

      await waitFor(() => {
        expect(card).toHaveTextContent('NOT RECORDED');
      });

      expect(card).not.toHaveClass('green');
      expect(card).toHaveTextContent('Refresh the console before retrying');
      expect(card).not.toHaveTextContent('receipt ');
      expect(card.textContent).not.toMatch(/EV-/);
      expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();

      const summary = screen.getByTestId('seal-summary');
      expect(summary).toHaveAttribute('role', 'alert');
      expect(summary).toHaveTextContent('0 of 1 constraints recorded');
      expect(summary).toHaveTextContent('Not recorded: CON-CLIN-03');
      expect(summary).not.toHaveTextContent('1 of 1 constraints recorded');

      const recorded = toolCalls.filter((call) => call.name === 'record_evidence');
      expect(recorded).toHaveLength(1);
      expect(screen.getByTestId('confirm-strike-seal')).toHaveTextContent(
        'RETRY UNRECORDED CONSTRAINTS',
      );
    },
  );

  it('keeps valid sibling receipts recorded when another response lacks a usable evidence ID', async () => {
    const localCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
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
          return json({
            ...consoleState(),
            viewer: {
              ...consoleState().viewer,
              closer_scope: {
                constraint_ids: ['CON-CLIN-03', 'CON-CLIN-04'],
                surfaces: ['quest3-webxr-runtime'],
              },
            },
            pull_requests: [
              {
                ...consoleState().pull_requests[0],
                triggered_constraints: [
                  {
                    id: 'CON-CLIN-03',
                    invariant: 'comfort',
                    touched: true,
                    surface: 'quest3-webxr-runtime',
                    requires_review_surface: null,
                    accepted_kinds: ['trace'],
                    watch_paths: ['apps/ui-xr/'],
                    definition_sha256: 'def-3',
                  },
                  {
                    id: 'CON-CLIN-04',
                    invariant: 'latency',
                    touched: true,
                    surface: 'quest3-webxr-runtime',
                    requires_review_surface: null,
                    accepted_kinds: ['trace'],
                    watch_paths: ['apps/ui-xr/'],
                    definition_sha256: 'def-4',
                  },
                ],
              },
            ],
          });
        }
        if (url.includes('/v1/')) {
          const name = url.split('/v1/')[1] ?? '';
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          localCalls.push({ name, body });
          if (name === 'record_evidence') {
            if (body.target_id === 'CON-CLIN-03') {
              return json({ ok: true, review_surface: 'web_reviewed' }); // missing evidence_id
            }
            return json({ evidence_id: 'EV-REAL-44', review_surface: 'web_reviewed' });
          }
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );

    const user = userEvent.setup();
    openAdmin('/closer');
    await user.click(await screen.findByTestId('cover-CON-CLIN-03'));
    await user.click(screen.getByTestId('cover-CON-CLIN-04'));
    await user.click(screen.getByTestId('verdict-pass'));
    await user.type(screen.getByTestId('verdict-notes'), 'Fresh observation notes');
    await user.click(screen.getByTestId('review-confirm-verdict'));
    await screen.findByTestId('receipt-CON-CLIN-03');

    await user.click(screen.getByTestId('review-surface-choice-web-reviewed'));
    await user.click(screen.getByTestId('confirm-strike-seal'));

    const badCard = screen.getByTestId('receipt-CON-CLIN-03');
    const goodCard = screen.getByTestId('receipt-CON-CLIN-04');

    await waitFor(() => {
      expect(badCard).toHaveTextContent('NOT RECORDED');
      expect(goodCard).toHaveTextContent('receipt EV-REAL-44');
    });

    expect(badCard).not.toHaveClass('green');
    expect(badCard).toHaveTextContent('Refresh the console before retrying');
    expect(badCard.textContent).not.toMatch(/EV-/);
    expect(within(badCard).queryByTestId('struck-verdict-stamp')).toBeNull();

    await waitFor(() => expect(goodCard).toHaveClass('green'));
    expect(goodCard).toHaveTextContent('receipt EV-REAL-44');
    expect(goodCard).toHaveTextContent('result pass');

    const summary = screen.getByTestId('seal-summary');
    expect(summary).toHaveAttribute('role', 'alert');
    expect(summary).toHaveTextContent('1 of 2 constraints recorded');
    expect(summary).toHaveTextContent('Not recorded: CON-CLIN-03');

    const recordCalls = localCalls.filter((call) => call.name === 'record_evidence');
    expect(recordCalls).toHaveLength(2);
    expect(recordCalls.map((call) => call.body.target_id)).toEqual(['CON-CLIN-03', 'CON-CLIN-04']);

    // Existing SHA checks still happen before each write.
    const confirmCalls = localCalls.filter((call) => call.name === 'confirm_human_verdict');
    expect(confirmCalls).toHaveLength(2);
    expect(confirmCalls.every((call) => call.body.expected_head_sha === PINNED_SHA)).toBe(true);
  });

  it('a newer fail overrides an older pass for the same repo, SHA, constraint and definition', async () => {
    receipts = [
      {
        id: 'EV-FAIL-NEW',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'fail',
        summary: 'Newer web-reviewed fail',
        review_surface: 'web_reviewed',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
      {
        id: 'EV-PASS-OLD',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'pass',
        summary: 'Older web-reviewed pass',
        review_surface: 'web_reviewed',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    const stamp = await within(card).findByTestId('struck-verdict-stamp');

    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN) · FAIL');
    expect(stamp).toHaveTextContent('Newer web-reviewed fail');
    expect(stamp).not.toHaveTextContent('Older web-reviewed pass');
    expect(card).toHaveTextContent('receipt EV-FAIL-NEW');
    expect(card).not.toHaveTextContent('EV-PASS-OLD');
    expect(card).not.toHaveTextContent('Older web-reviewed pass');
    expect(card.textContent).not.toContain('PASS');
    expect(card).not.toHaveClass('green');
    expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('receipt EV-FAIL-NEW');
    expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('result fail');
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent('EV-PASS-OLD');
  });

  it('skips a leading info row and uses the next real verdict', async () => {
    receipts = [
      {
        id: 'EV-INFO-NEW',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'info',
        summary: 'Automated observation only',
        review_surface: 'web_reviewed',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
      {
        id: 'EV-FAIL-REAL',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'fail',
        summary: 'Real web-reviewed fail after info',
        review_surface: 'web_reviewed',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    const stamp = await within(card).findByTestId('struck-verdict-stamp');

    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN) · FAIL');
    expect(stamp).toHaveTextContent('Real web-reviewed fail after info');
    expect(card).toHaveTextContent('receipt EV-FAIL-REAL');
    expect(card).not.toHaveTextContent('EV-INFO-NEW');
    expect(card).not.toHaveTextContent('Automated observation only');
    expect(card).not.toHaveClass('green');
  });

  it('leaves the constraint unsealed when only an info receipt exists', async () => {
    receipts = [
      {
        id: 'EV-INFO-ONLY',
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        definition_sha256: 'def-3',
        github_repo_id: 1230462619,
        result: 'info',
        summary: 'Info-only observation',
        review_surface: 'web_reviewed',
        head_sha: PINNED_SHA,
        actor_id: 'cls_maya',
      },
    ];

    const card = await renderConfirm();
    await waitFor(() => {
      expect(card).toHaveTextContent('No human verdict recorded for this constraint.');
    });

    expect(card).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(card).not.toHaveTextContent('EV-INFO-ONLY');
    expect(card).not.toHaveTextContent('Info-only observation');
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent('EV-INFO-ONLY');
  });
});
