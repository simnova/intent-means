import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const PROFILE = {
  surfaces: [
    {
      id: 'quest3-webxr-runtime',
      accepted_kinds: ['screenshot', 'trace', 'benchmark', 'unit_test'],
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

function openClinxrState() {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 9 },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', end_state: 'Practice safely.', constraints: [] },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    profile: PROFILE,
    personas: [],
    pull_requests: [
      {
        pr_number: 13,
        head_sha: PR_SHA,
        head_sha_short: '2a5c992',
        head_branch: 'feat/one',
        github_repo_id: 1,
        evaluation_pending: false,
        amber: false,
        cleared: false,
        human_verdict_attached: true,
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
        surface: 'quest3-webxr-runtime',
        question: 'Which live lip-sync tier?',
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: 'D-1:opt-2',
        verified_head_sha: PROVEN_SHA,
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
          {
            id: 'D-1:opt-2',
            label: 'Live lip-sync',
            proof_attached: true,
            automated_runs: [],
            human_verdict: {
              result: 'pass',
              head_sha: PROVEN_SHA,
              summary: 'Verified on headset',
              review_surface: 'headset_worn',
            },
          },
        ],
      },
    ],
    receipts: [],
  };
}

function intentMeansState() {
  return {
    ...openClinxrState(),
    project: { id: 'prj_intentmeans', name: 'IntentMeans', intent_version: 2 },
  };
}

type Call = { name: string; auth: string | null; body: Record<string, unknown> };

function stubFetch(options?: { selfModelOwnerToken?: string; openClinxrOwnerToken?: string }) {
  const calls: Call[] = [];
  const selfModelOwnerToken = options?.selfModelOwnerToken ?? 'own-im';
  const openClinxrOwnerToken = options?.openClinxrOwnerToken ?? 'own-open';
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization');
    if (url.includes('/api/ui/session')) {
      return json({ authenticated: false, dogfood: true, oauth_configured: false });
    }
    if (url.includes('/api/dev/bootstrap')) {
      return json({
        enabled: true,
        project_id: 'prj_openclinxr',
        personas: {
          engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng-open' },
          closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls-open' },
          owner: {
            role: 'owner',
            display_name: 'Patrick',
            token: openClinxrOwnerToken,
          },
        },
        self_model: {
          project_id: 'prj_intentmeans',
          repo_full_name: 'simnova/intent-means',
          seed_key: 'intentmeans-self-model',
          owner: { role: 'owner', display_name: 'Patrick', token: selfModelOwnerToken },
          engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng-im' },
        },
      });
    }
    if (url.includes('/v1/get_console_state')) {
      // Return the project state that matches the bearer token.
      if (auth === `Bearer ${selfModelOwnerToken}` || auth === 'Bearer eng-im') {
        return json(intentMeansState());
      }
      return json(openClinxrState());
    }
    if (url.includes('/v1/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ name: url.split('/v1/')[1] ?? '', auth, body });
      return json({ ok: true });
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

describe('owner project token routing', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('uses the selected project owner token for record_note and select_winner after switching projects, with unchanged SHA pinning', async () => {
    const { calls } = stubFetch();
    const user = userEvent.setup();
    openAdmin('/owner');

    // OpenClinXR owner (default project) records the note.
    const requestProof = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(requestProof).toBeEnabled());
    await user.click(requestProof);
    await waitFor(() => expect(calls.filter((c) => c.name === 'record_note')).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      name: 'record_note',
      auth: 'Bearer own-open',
      body: { kind: 'blocker', ref_id: 'D-1' },
    });

    // Switch to IntentMeans self-model and record a note there.
    const projectGroup = screen.getByRole('group', { name: 'Dogfood project' });
    await user.click(within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }));
    await waitFor(() =>
      expect(
        within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }),
      ).toHaveAttribute('aria-pressed', 'true'),
    );

    const requestProofIm = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(requestProofIm).toBeEnabled());
    await user.click(requestProofIm);
    await waitFor(() => expect(calls.filter((c) => c.name === 'record_note')).toHaveLength(2));
    expect(calls[1]).toMatchObject({
      name: 'record_note',
      auth: 'Bearer own-im',
      body: { kind: 'blocker', ref_id: 'D-1' },
    });

    // Switch back to OpenClinXR and settle: select_winner must use the
    // OpenClinXR owner token and the proven (SHA-pinned) head, not the PR head.
    await user.click(within(projectGroup).getByRole('button', { name: 'OpenClinXR' }));
    await waitFor(() =>
      expect(within(projectGroup).getByRole('button', { name: 'OpenClinXR' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );

    await user.click(screen.getByRole('link', { name: 'Charter' }));
    const confirm = await screen.findByTestId('confirm-record-charter');
    await waitFor(() => expect(confirm).toBeDisabled());
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);

    await waitFor(() => expect(calls.filter((c) => c.name === 'select_winner')).toHaveLength(1));
    const settleCall = calls.find((c) => c.name === 'select_winner');
    expect(settleCall).toMatchObject({
      name: 'select_winner',
      auth: 'Bearer own-open',
      body: {
        decision_id: 'D-1',
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        kind: 'trace',
        review_surface: 'headset_worn',
      },
    });
    // SHA pinning stays on the proven verdict SHA, never the PR head.
    expect(settleCall?.body.head_sha).not.toBe(PR_SHA);
  });

  it('blocks both owner writes with a visible error when the selected owner credential is unavailable', async () => {
    const { calls } = stubFetch({ openClinxrOwnerToken: '' });
    const user = userEvent.setup();
    openAdmin('/owner');

    const requestProof = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(requestProof).toBeEnabled());
    await user.click(requestProof);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Owner credential unavailable for the selected project.',
    );
    expect(calls.filter((c) => c.name === 'record_note')).toHaveLength(0);

    // Same missing credential blocks settlement (no fallback to another project/token).
    await user.click(screen.getByRole('link', { name: 'Charter' }));
    const confirm = await screen.findByTestId('confirm-record-charter');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Owner credential unavailable for the selected project.',
    );
    expect(calls.filter((c) => c.name === 'select_winner')).toHaveLength(0);
  });
});
