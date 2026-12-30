import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

// The stale-head dev fixture (apps/api/src/app/api/dev/stale-head/route.ts) moves
// exactly the OpenClinXR demo repo's PR 13. These tests bind the confirm-screen
// control to that target.
const DEMO_REPO_ID = 1230462619;
const SELF_MODEL_REPO_ID = 5252;
const SHA_A = 'a'.repeat(40);
const SHA_NEW = 'c'.repeat(40);

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pullRequest(repo: number, prNumber: number) {
  const fullName = repo === DEMO_REPO_ID ? 'simnova/OpenClinXR' : 'simnova/intent-means';
  return {
    pr_number: prNumber,
    head_sha: SHA_A,
    head_sha_short: SHA_A.slice(0, 7),
    head_branch: `feat/${prNumber}`,
    github_repo_id: repo,
    repo_full_name: fullName,
    evaluation_pending: false,
    amber: false,
    cleared: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: [],
    changed_files: [],
  };
}

let pullRequests: Array<ReturnType<typeof pullRequest>>;
let demoHeadSha: string;
let staleHeadStatus: number;
let bootstrapEnabled: boolean;
let staleHeadCalls: number;
let consoleLoads: number;

beforeEach(() => {
  pullRequests = [pullRequest(DEMO_REPO_ID, 13)];
  demoHeadSha = SHA_A;
  staleHeadStatus = 200;
  bootstrapEnabled = true;
  staleHeadCalls = 0;
  consoleLoads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({ authenticated: false, dogfood: true, oauth_configured: false });
      }
      if (url.includes('/api/dev/bootstrap')) {
        if (!bootstrapEnabled) return json({}, 404);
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
      if (url.includes('/api/dev/stale-head')) {
        staleHeadCalls += 1;
        if (staleHeadStatus === 200) {
          demoHeadSha = SHA_NEW;
          return json({ ok: true, head_sha: demoHeadSha });
        }
        return json({ message: 'stale-head fixture failed' }, staleHeadStatus);
      }
      if (url.includes('/v1/get_console_state')) {
        consoleLoads += 1;
        return json({
          project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
          viewer: { principal_id: 'wrk_engineer', role: 'worker' },
          intent: {
            purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
            constraints: [],
          },
          locked_constraints: [],
          personas: [],
          pull_requests: pullRequests.map((pr) =>
            pr.github_repo_id === DEMO_REPO_ID ? { ...pr, head_sha: demoHeadSha } : pr,
          ),
          decisions: [],
          receipts: [],
        });
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('stale-head simulation is bound to the PR it actually changes', () => {
  it('offers the control for the demo PR, posts once, and refreshes onto the moved head', async () => {
    const user = userEvent.setup();
    openAdmin(`/closer/confirm?repo=${DEMO_REPO_ID}&pr=13`);
    expect(await screen.findByTestId('selected-pr')).toHaveTextContent('PR #13');
    expect(screen.getByTestId('simulate-stale-head')).toBeInTheDocument();
    const loadsBefore = consoleLoads;

    await user.click(screen.getByTestId('simulate-stale-head'));

    expect(await screen.findByTestId('stale-head-guard')).toBeInTheDocument();
    expect(screen.getByTestId('selected-pr')).toHaveTextContent(SHA_NEW);
    expect(staleHeadCalls).toBe(1);
    expect(consoleLoads).toBe(loadsBefore + 1);
  });

  it('shows an actionable alert and does not refresh when the fixture returns 500', async () => {
    staleHeadStatus = 500;
    const user = userEvent.setup();
    openAdmin(`/closer/confirm?repo=${DEMO_REPO_ID}&pr=13`);
    expect(await screen.findByTestId('selected-pr')).toHaveTextContent('PR #13');
    const loadsBefore = consoleLoads;

    await user.click(screen.getByTestId('simulate-stale-head'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('HTTP 500');
    expect(alert).toHaveTextContent('simnova/OpenClinXR PR #13 was not changed');
    expect(alert).toHaveTextContent('console was not refreshed');
    expect(alert).toHaveTextContent('Retry');
    expect(screen.getByTestId('simulate-stale-head')).toBeEnabled();
    await settle();
    expect(staleHeadCalls).toBe(1);
    expect(consoleLoads).toBe(loadsBefore);
    // The un-refreshed console still shows the head the review pinned.
    expect(screen.getByTestId('selected-pr')).toHaveTextContent(SHA_A);
    expect(screen.queryByTestId('stale-head-guard')).toBeNull();
  });

  it('hides the control and sends no request while no PR is selected', async () => {
    pullRequests = [pullRequest(DEMO_REPO_ID, 13), pullRequest(DEMO_REPO_ID, 14)];
    openAdmin('/closer/confirm');
    await waitFor(() =>
      expect(screen.getByTestId('closer-empty')).toHaveTextContent(
        'Pick the pull request you reviewed',
      ),
    );
    expect(screen.queryByTestId('selected-pr')).toBeNull();
    expect(screen.queryByTestId('simulate-stale-head')).toBeNull();
    await settle();
    expect(staleHeadCalls).toBe(0);
  });

  it('hides the control and sends no request when no PR is open', async () => {
    pullRequests = [];
    openAdmin('/closer/confirm');
    await waitFor(() =>
      expect(screen.getByTestId('closer-empty')).toHaveTextContent('No open pull request'),
    );
    expect(screen.queryByTestId('simulate-stale-head')).toBeNull();
    await settle();
    expect(staleHeadCalls).toBe(0);
  });

  it('hides the control and sends no request for another PR in the demo repo', async () => {
    pullRequests = [pullRequest(DEMO_REPO_ID, 13), pullRequest(DEMO_REPO_ID, 14)];
    openAdmin(`/closer/confirm?repo=${DEMO_REPO_ID}&pr=14`);
    expect(await screen.findByTestId('selected-pr')).toHaveTextContent('PR #14');
    expect(screen.queryByTestId('simulate-stale-head')).toBeNull();
    await settle();
    expect(staleHeadCalls).toBe(0);
  });

  it('hides the control and sends no request for PR 13 in another repo', async () => {
    pullRequests = [pullRequest(DEMO_REPO_ID, 13), pullRequest(SELF_MODEL_REPO_ID, 13)];
    openAdmin(`/closer/confirm?repo=${SELF_MODEL_REPO_ID}&pr=13`);
    expect(await screen.findByTestId('selected-pr')).toHaveTextContent(
      'simnova/intent-means · PR #13',
    );
    expect(screen.queryByTestId('simulate-stale-head')).toBeNull();
    await settle();
    expect(staleHeadCalls).toBe(0);
  });

  it('hides the control outside dogfood mode even for the demo PR', async () => {
    bootstrapEnabled = false;
    openAdmin(`/closer/confirm?repo=${DEMO_REPO_ID}&pr=13`);
    expect(await screen.findByTestId('closer-empty')).toHaveTextContent(
      'Pull requests have not loaded',
    );
    expect(screen.queryByTestId('simulate-stale-head')).toBeNull();
    await settle();
    expect(staleHeadCalls).toBe(0);
  });
});
