import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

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

function intentMeansState() {
  return {
    project: { id: 'prj_intentmeans', name: 'IntentMeans', intent_version: 2 },
    viewer: { principal_id: 'own_intentmeans', role: 'owner' },
    intent: {
      purpose: 'Anchor parallel development to human-owned Intent.',
      end_state: 'Teams inspect Durable Intent, Bounded Contexts, and Ubiquitous Language.',
      constraints: [{ id: 'C-UX-ANTI-SLOP', invariant: 'No vanity KPIs.' }],
    },
    locked_constraints: [{ id: 'C-UX-ANTI-SLOP', invariant: 'No vanity KPIs.' }],
    profile: PROFILE,
    personas: [],
    bounded_contexts: [
      {
        context_key: 'charter-intent',
        name: 'Charter & Intent',
        purpose: 'Durable Intent',
        watch_paths: ['DESIGN.md'],
        owned_concepts: ['Intent'],
        upstream_contexts: [],
        downstream_contexts: [],
        status: 'active',
      },
    ],
    ubiquitous_language: [
      {
        term_key: 'intent',
        canonical_term: 'Intent',
        definition: 'Human-owned intent',
        bounded_context_key: 'charter-intent',
        forbidden_aliases: ['prompt'],
        examples: [],
        status: 'active',
      },
    ],
    pull_requests: [],
    settled_decisions: [],
    decisions: [
      {
        id: 'D-IM-1',
        version: 4,
        status: 'awaiting_real_surface',
        surface: 'quest3-webxr-runtime',
        question: 'Which charter layout keeps Intent legible?',
        proof_attached: true,
        settle_unlocked: true,
        settleable_contender_id: 'D-IM-1:opt-2',
        verified_head_sha: PROVEN_SHA,
        current_head_sha: PROVEN_SHA,
        constraint_ids: ['C-UX-ANTI-SLOP'],
        contenders: [
          {
            id: 'D-IM-1:opt-1',
            label: 'Dense dashboard',
            proof_attached: false,
            automated_runs: [],
            human_verdict: null,
          },
          {
            id: 'D-IM-1:opt-2',
            label: 'Ledger layout',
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

type Call = { name: string; auth: string | null; body: Record<string, unknown> };

function stubFetch() {
  const calls: Call[] = [];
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
          owner: { role: 'owner', display_name: 'Patrick', token: 'own-open' },
        },
        self_model: {
          project_id: 'prj_intentmeans',
          repo_full_name: 'simnova/intent-means',
          seed_key: 'intentmeans-self-model',
          owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'own-im' },
          engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'eng-im' },
        },
      });
    }
    if (url.includes('/v1/get_console_state')) {
      return json(intentMeansState());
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

describe('IntentMeans self-model settlement', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('lets an owner settle a Decision from /owner on the self-model Charter page', async () => {
    const { calls } = stubFetch();
    const user = userEvent.setup();
    sessionStorage.setItem('im-project', 'intentmeans');
    openAdmin('/owner');

    const settle = await screen.findByTestId('settle-decision');
    expect(settle).toHaveTextContent('SETTLE D-IM-1 ON CONTENDER 2');
    await user.click(settle);

    expect(await screen.findByTestId('settlement-diff')).toHaveTextContent('D-IM-1');
    expect(screen.getByTestId('settlement-diff')).toHaveTextContent(
      'Which charter layout keeps Intent legible?',
    );

    const confirm = screen.getByTestId('confirm-record-charter');
    expect(confirm).toBeDisabled();
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await user.selectOptions(screen.getByLabelText('Evidence kind'), 'trace');
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(confirm);

    await waitFor(() => expect(calls.filter((c) => c.name === 'select_winner')).toHaveLength(1));
    expect(calls.find((c) => c.name === 'select_winner')).toMatchObject({
      name: 'select_winner',
      auth: 'Bearer own-im',
      body: {
        decision_id: 'D-IM-1',
        expected_version: 4,
        winner_id: 'D-IM-1:opt-2',
        head_sha: PROVEN_SHA,
        kind: 'trace',
        review_surface: 'headset_worn',
      },
    });
  });
});
