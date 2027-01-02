import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PR_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PROVEN_SHA = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function constraint(id: string) {
  return {
    id,
    invariant: `${id} must hold`,
    touched: true,
    surface: 'clinic',
    requires_review_surface: null,
    accepted_kinds: ['walkthrough'],
    watch_paths: ['src/'],
    definition_sha256: `def-${id}`,
  };
}

function pullRequest() {
  return {
    pr_number: 13,
    head_sha: PR_SHA,
    head_sha_short: PR_SHA.slice(0, 7),
    head_branch: 'feat/one',
    github_repo_id: 1,
    repo_full_name: 'acme/repo-1',
    evaluation_pending: false,
    amber: false,
    cleared: false,
    human_verdict_attached: false,
    path_group_limit: 2,
    path_groups: [],
    // One touched constraint sits inside the closer's scope; the other does not.
    triggered_constraints: [constraint('C-IN-SCOPE'), constraint('C-OUT-SCOPE')],
    changed_files: [],
  };
}

function decision() {
  return {
    id: 'D-1',
    version: 4,
    status: 'awaiting_real_surface',
    surface: 'clinic',
    question: 'Which capture path?',
    proof_attached: true,
    settle_unlocked: true,
    settleable_contender_id: 'D-1:opt-2',
    verified_head_sha: PROVEN_SHA,
    current_head_sha: PR_SHA,
    constraint_ids: ['C-IN-SCOPE'],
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
        label: 'Live capture',
        proof_attached: true,
        automated_runs: [],
        human_verdict: {
          result: 'pass',
          head_sha: PROVEN_SHA,
          summary: 'Verified live',
          review_surface: 'headset_worn',
        },
      },
    ],
  };
}

function baseState(projectId: string, projectName: string) {
  return {
    project: { id: projectId, name: projectName, intent_version: 9 },
    viewer: { principal_id: 'own_patrick', role: 'owner', closer_scope: null },
    intent: { purpose: 'Practice.', end_state: 'Practice safely.', constraints: [] },
    locked_constraints: [],
    profile: { surfaces: [{ id: 'clinic', accepted_kinds: ['walkthrough'], metrics_schema: [] }] },
    personas: [],
    pull_requests: [pullRequest()],
    decisions: [decision()],
    receipts: [],
  };
}

function ownerState() {
  return baseState('prj_openclinxr', 'OpenClinXR');
}

function closerState() {
  return {
    ...ownerState(),
    viewer: {
      principal_id: 'cls_maya',
      role: 'delegated_closer',
      closer_scope: { constraint_ids: ['C-IN-SCOPE'], surfaces: ['clinic'] },
    },
  };
}

function intentMeansState() {
  return baseState('prj_intentmeans', 'IntentMeans');
}

type ToolCall = { name: string; auth: string | null; body: Record<string, unknown> };

// The stub answers /v1/get_console_state with a different viewer per bearer token,
// so a reload that borrows the owner token is visible in both the request auth and
// the console state it produces.
function stubFetch(options?: { selfModel?: boolean }) {
  const selfModel = options?.selfModel === true;
  const consoleAuths: Array<string | null> = [];
  const toolCalls: ToolCall[] = [];
  const stateForAuth = (auth: string | null): unknown => {
    if (selfModel) {
      if (auth === 'Bearer cls-im') return { ...intentMeansState(), viewer: closerState().viewer };
      if (auth === 'Bearer own-im' || auth === 'Bearer eng-im') return intentMeansState();
      return auth === 'Bearer own-open' ? ownerState() : closerState();
    }
    return auth === 'Bearer own' ? ownerState() : closerState();
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization');
    if (url.includes('/api/ui/session')) {
      return json({ authenticated: false, dogfood: true, oauth_configured: false });
    }
    if (url.includes('/api/dev/bootstrap')) {
      return json(
        selfModel
          ? {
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
                closer: { role: 'delegated_closer', display_name: 'Closer', token: 'cls-im' },
                owner: { role: 'owner', display_name: 'Patrick', token: 'own-im' },
                engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng-im' },
              },
            }
          : {
              enabled: true,
              project_id: 'prj_openclinxr',
              personas: {
                engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
                closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
                owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
              },
            },
      );
    }
    if (url.includes('/v1/get_console_state')) {
      consoleAuths.push(auth);
      return json(stateForAuth(auth));
    }
    if (url.includes('/v1/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      toolCalls.push({ name: url.split('/v1/')[1] ?? '', auth, body });
      return json({ ok: true });
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { consoleAuths, toolCalls };
}

describe('owner actions keep the selected persona console', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('reloads with the closer token after REQUEST HUMAN PROOF and keeps the closer scope on /closer', async () => {
    const { consoleAuths, toolCalls } = stubFetch();
    sessionStorage.setItem('im-persona', 'closer');
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());
    // StrictMode may issue several boot reads; the next read is the owner-action refresh.
    const readsBeforeWrite = consoleAuths.length;

    await user.click(button);

    // The owner write keeps the owner token.
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'record_note')).toHaveLength(1),
    );
    expect(toolCalls[0]).toMatchObject({
      name: 'record_note',
      auth: 'Bearer own',
      body: { kind: 'blocker', ref_id: 'D-1' },
    });

    // The refresh after the owner write reloads the selected persona's console.
    await waitFor(() => expect(consoleAuths.length).toBeGreaterThan(readsBeforeWrite));
    expect(consoleAuths[readsBeforeWrite]).toBe('Bearer cls');

    // Navigating within the same app shows the closer's scope, not the owner's.
    await user.click(screen.getByRole('link', { name: 'Closer' }));
    const outside = await screen.findByTestId('touched-constraint-C-OUT-SCOPE');
    expect(outside).toHaveTextContent('NOT YOURS TO CLOSE');
    expect(within(outside).queryByTestId('cover-C-OUT-SCOPE')).toBeNull();
    const inside = screen.getByTestId('touched-constraint-C-IN-SCOPE');
    expect(within(inside).queryByText('NOT YOURS TO CLOSE')).toBeNull();
    expect(within(inside).getByTestId('cover-C-IN-SCOPE')).toBeInTheDocument();
  });

  it('reloads with the closer token after select_winner on /owner/settle and keeps the closer scope on /closer', async () => {
    const { consoleAuths, toolCalls } = stubFetch();
    sessionStorage.setItem('im-persona', 'closer');
    const user = userEvent.setup();
    openAdmin('/owner/settle');

    const confirm = await screen.findByTestId('confirm-record-charter');
    await user.click(screen.getByTestId('settle-review-surface-choice-headset-worn'));
    await waitFor(() => expect(confirm).toBeEnabled());
    const readsBeforeWrite = consoleAuths.length;

    await user.click(confirm);

    // The settlement write keeps the owner token.
    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'select_winner')).toHaveLength(1),
    );
    expect(toolCalls.find((call) => call.name === 'select_winner')).toMatchObject({
      name: 'select_winner',
      auth: 'Bearer own',
      body: {
        decision_id: 'D-1',
        winner_id: 'D-1:opt-2',
        head_sha: PROVEN_SHA,
        review_surface: 'headset_worn',
      },
    });

    // The refresh after the owner write reloads the selected persona's console.
    await waitFor(() => expect(consoleAuths.length).toBeGreaterThan(readsBeforeWrite));
    expect(consoleAuths[readsBeforeWrite]).toBe('Bearer cls');

    await user.click(screen.getByRole('link', { name: 'Closer' }));
    const outside = await screen.findByTestId('touched-constraint-C-OUT-SCOPE');
    expect(outside).toHaveTextContent('NOT YOURS TO CLOSE');
    expect(within(outside).queryByTestId('cover-C-OUT-SCOPE')).toBeNull();
  });

  it('keeps the owner persona on the owner console after an owner write', async () => {
    const { consoleAuths, toolCalls } = stubFetch();
    sessionStorage.setItem('im-persona', 'owner');
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());
    const readsBeforeWrite = consoleAuths.length;

    await user.click(button);

    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'record_note')).toHaveLength(1),
    );
    expect(toolCalls[0]).toMatchObject({ name: 'record_note', auth: 'Bearer own' });
    await waitFor(() => expect(consoleAuths.length).toBeGreaterThan(readsBeforeWrite));
    expect(consoleAuths[readsBeforeWrite]).toBe('Bearer own');

    // The owner may still close every touched constraint on /closer.
    await user.click(screen.getByRole('link', { name: 'Closer' }));
    const outside = await screen.findByTestId('touched-constraint-C-OUT-SCOPE');
    expect(outside).not.toHaveTextContent('NOT YOURS TO CLOSE');
    expect(within(outside).getByTestId('cover-C-OUT-SCOPE')).toBeInTheDocument();
  });

  it('writes as IntentMeans owner and refreshes as the restored closer', async () => {
    const { consoleAuths, toolCalls } = stubFetch({ selfModel: true });
    sessionStorage.setItem('im-project', 'intentmeans');
    sessionStorage.setItem('im-persona', 'closer');
    const user = userEvent.setup();
    openAdmin('/owner');

    const button = await screen.findByTestId('request-human-proof');
    await waitFor(() => expect(button).toBeEnabled());
    const readsBeforeWrite = consoleAuths.length;

    await user.click(button);

    await waitFor(() =>
      expect(toolCalls.filter((call) => call.name === 'record_note')).toHaveLength(1),
    );
    // The self-model owner credential, not an OpenClinXR dogfood token.
    expect(toolCalls[0]).toMatchObject({ name: 'record_note', auth: 'Bearer own-im' });
    await waitFor(() => expect(consoleAuths.length).toBeGreaterThan(readsBeforeWrite));
    expect(new Set(consoleAuths)).toEqual(new Set(['Bearer cls-im']));
  });
});
