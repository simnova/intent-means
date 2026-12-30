import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const SHA = 'a'.repeat(40);
const NOTES = 'Checked the build by hand.';

type Json = Record<string, unknown>;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function constraint(id: string, extra: Json = {}) {
  return {
    id,
    invariant: `${id} must hold`,
    touched: true,
    surface: 'clinic',
    requires_review_surface: null,
    accepted_kinds: ['walkthrough'],
    watch_paths: ['src/'],
    definition_sha256: `def-${id}`,
    ...extra,
  };
}

function pullRequest() {
  return {
    pr_number: 7,
    head_sha: SHA,
    head_sha_short: SHA.slice(0, 7),
    head_branch: 'feat/7',
    github_repo_id: 2,
    repo_full_name: 'acme/repo-2',
    evaluation_pending: false,
    amber: false,
    cleared: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: [constraint('C-ONE')],
    changed_files: [],
  };
}

let calls: Array<{ name: string; body: Json }>;

const recorded = () => calls.filter((call) => call.name === 'record_evidence');
const confirmations = () => calls.filter((call) => call.name === 'confirm_human_verdict');

beforeEach(() => {
  calls = [];
  sessionStorage.setItem('im-persona', 'closer');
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
          project_id: 'prj_demo',
          personas: {
            engineer: { role: 'worker', display_name: 'Engineer', token: 'eng' },
            closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
            owner: { role: 'owner', display_name: 'Owner', token: 'own' },
          },
        });
      }
      if (url.includes('/v1/get_console_state')) {
        // Reject only the console read that follows the recorded verdict.
        if (calls.some((call) => call.name === 'record_evidence')) {
          return json({ message: 'console unavailable' }, 503);
        }
        return json({
          project: { id: 'prj_demo', name: 'Demo' },
          viewer: {
            principal_id: 'cls_maya',
            role: 'delegated_closer',
            closer_scope: { constraint_ids: ['C-ONE'], surfaces: ['clinic'] },
          },
          intent: { purpose: 'Demo.', constraints: [] },
          locked_constraints: [],
          personas: [],
          pull_requests: [pullRequest()],
          decisions: [],
          receipts: [],
        });
      }
      if (url.includes('/v1/')) {
        const name = url.split('/v1/')[1] ?? '';
        const body = JSON.parse(String(init?.body ?? '{}')) as Json;
        calls.push({ name, body });
        if (name === 'record_evidence') {
          return json({ evidence_id: 'EV-C-ONE', review_surface: body.review_surface });
        }
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
});

describe('closer seal preserves the receipt when the post-seal refresh fails', () => {
  it('keeps the recorded receipt and blocks resubmission after a refresh error', async () => {
    const user = userEvent.setup();
    openAdmin('/closer');

    await user.click(await screen.findByTestId('closer-pr-2-7'));
    await user.click(screen.getByTestId('cover-C-ONE'));
    await user.click(screen.getByTestId('verdict-pass'));
    await user.type(screen.getByTestId('verdict-notes'), NOTES);
    await user.click(screen.getByTestId('review-confirm-verdict'));
    await user.click(await screen.findByTestId('review-surface-choice-web-reviewed'));
    await user.click(screen.getByTestId('confirm-strike-seal'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Console refresh failed: console unavailable');

    const provenance = screen.getByTestId('provenance-drawer-body');
    expect(provenance).toHaveTextContent(`commit ${SHA}`);
    expect(provenance).toHaveTextContent('receipt EV-C-ONE');
    expect(provenance).toHaveTextContent('result pass');

    const seal = screen.getByTestId('confirm-strike-seal');
    expect(seal).toBeDisabled();

    await user.click(seal);

    expect(confirmations()).toHaveLength(1);
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0]?.body).toEqual(
      expect.objectContaining({
        target_type: 'constraint',
        target_id: 'C-ONE',
        github_repo_id: 2,
        head_sha: SHA,
        review_surface: 'web_reviewed',
        result: 'pass',
        summary: NOTES,
      }),
    );
  });
});
