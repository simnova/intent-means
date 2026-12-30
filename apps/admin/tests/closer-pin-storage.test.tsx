import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAdmin, openAdmin } from './helpers/open-admin.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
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

function pullRequest(repo: number, number: number, sha: string, constraints: Json[]) {
  return {
    pr_number: number,
    head_sha: sha,
    head_sha_short: sha.slice(0, 7),
    head_branch: `feat/${number}`,
    github_repo_id: repo,
    repo_full_name: `acme/repo-${repo}`,
    evaluation_pending: false,
    amber: false,
    cleared: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: constraints,
    changed_files: [],
  };
}

let pullRequests: ReturnType<typeof pullRequest>[];
let viewer: Json;
let calls: Array<{ name: string; body: Json }>;
const recorded = () => calls.filter((call) => call.name === 'record_evidence');

const realGetItem = Storage.prototype.getItem;
const realSetItem = Storage.prototype.setItem;

beforeEach(() => {
  calls = [];
  viewer = {
    principal_id: 'cls_maya',
    role: 'delegated_closer',
    closer_scope: { constraint_ids: ['C-ONE'], surfaces: ['clinic'] },
  };
  pullRequests = [pullRequest(2, 7, SHA_B, [constraint('C-ONE')])];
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
        return json({
          project: { id: 'prj_demo', name: 'Demo' },
          viewer,
          intent: { purpose: 'Demo.', constraints: [] },
          locked_constraints: [],
          personas: [],
          pull_requests: pullRequests,
          decisions: [],
          receipts: [],
        });
      }
      if (url.includes('/v1/')) {
        const name = url.split('/v1/')[1] ?? '';
        const body = JSON.parse(String(init?.body ?? '{}')) as Json;
        calls.push({ name, body });
        return json({ evidence_id: `EV-${body.target_id}`, review_surface: body.review_surface });
      }
      return json({}, 404);
    }),
  );
});

afterEach(() => {
  closeAdmin();
  Storage.prototype.getItem = realGetItem;
  Storage.prototype.setItem = realSetItem;
  sessionStorage.clear();
});

function renderAt(path: string) {
  const user = userEvent.setup();
  openAdmin(path);
  return user;
}

async function fillVerdict(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('closer-pr-2-7'));
  await user.click(screen.getByTestId('cover-C-ONE'));
  await user.click(screen.getByTestId('verdict-pass'));
  await user.type(screen.getByTestId('verdict-notes'), NOTES);
}

describe('closer review pin storage failures', () => {
  it('blocks when reading the pin throws, makes zero writes, and recovers after restart', async () => {
    const getItem = vi.fn((key: string) => {
      if (key.startsWith('im-reviewed-sha:')) throw new Error('storage read denied');
      return realGetItem.call(sessionStorage, key);
    });
    Storage.prototype.getItem = getItem as typeof Storage.prototype.getItem;

    const user = renderAt('/closer?repo=2&pr=7');

    // Page stays usable and explains the blocked state.
    expect(await screen.findByTestId('selected-pr')).toHaveTextContent('acme/repo-2 · PR #7');
    expect(screen.getByTestId('pin-storage-error')).toHaveTextContent('reviewed commit is pinned');
    expect(screen.getByTestId('pin-storage-error')).toHaveTextContent('storage read denied');
    expect(screen.queryByTestId('stale-head-guard')).toBeNull();

    // Cannot record until a valid pin is confirmed.
    await fillVerdict(user);
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();

    // Zero writes of any kind.
    expect(recorded()).toHaveLength(0);
    expect(getItem).toHaveBeenCalled();

    // Recovery after storage is restored and review restarted.
    Storage.prototype.getItem = realGetItem;
    sessionStorage.setItem('im-persona', 'closer');
    const recovered = renderAt('/closer?repo=2&pr=7');
    await fillVerdict(recovered);
    expect(screen.queryByTestId('pin-storage-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('review-confirm-verdict')).toBeEnabled());
  });

  it('blocks when initially saving the pin throws, makes zero writes, and recovers after restart', async () => {
    const setItem = vi.fn((key: string, value: string) => {
      if (key.startsWith('im-reviewed-sha:')) throw new Error('storage write denied');
      return realSetItem.call(sessionStorage, key, value);
    });
    Storage.prototype.setItem = setItem as typeof Storage.prototype.setItem;

    const user = renderAt('/closer?repo=2&pr=7');

    expect(await screen.findByTestId('selected-pr')).toHaveTextContent('acme/repo-2 · PR #7');
    await waitFor(() =>
      expect(screen.getByTestId('pin-storage-error')).toHaveTextContent('storage is unavailable'),
    );
    // The pin was never confirmed, so it was never advanced/stored.
    expect(sessionStorage.getItem('im-reviewed-sha:prj_demo:2:7')).toBeNull();

    await fillVerdict(user);
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();
    expect(recorded()).toHaveLength(0);

    // Recovery after storage is restored and review restarted.
    Storage.prototype.setItem = realSetItem;
    sessionStorage.setItem('im-persona', 'closer');
    const recovered = renderAt('/closer?repo=2&pr=7');
    await fillVerdict(recovered);
    expect(screen.queryByTestId('pin-storage-error')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('review-confirm-verdict')).toBeEnabled());
    expect(sessionStorage.getItem('im-reviewed-sha:prj_demo:2:7')).toBe(SHA_B);
  });

  it('blocks explicit re-pin when storage throws, never advances the stale pin, and recovers after restart', async () => {
    // A stale pin is already stored (read succeeds).
    sessionStorage.setItem('im-reviewed-sha:prj_demo:2:7', SHA_A);
    const setItem = vi.fn((key: string, value: string) => {
      if (key.startsWith('im-reviewed-sha:')) throw new Error('storage write denied');
      return realSetItem.call(sessionStorage, key, value);
    });
    Storage.prototype.setItem = setItem as typeof Storage.prototype.setItem;

    const user = renderAt('/closer?repo=2&pr=7');
    expect(await screen.findByTestId('stale-head-guard')).toBeInTheDocument();
    await fillVerdict(user);
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();

    // Explicit replace fails: stale pin is not advanced, draft is not dropped.
    await user.click(screen.getByTestId('repin-newest-head'));
    expect(screen.getByTestId('pin-storage-error')).toHaveTextContent('Could not replace');
    expect(sessionStorage.getItem('im-reviewed-sha:prj_demo:2:7')).toBe(SHA_A);
    expect(screen.getByTestId('stale-head-guard')).toBeInTheDocument();
    expect(screen.getByTestId('verdict-notes')).toHaveValue(NOTES);
    expect(recorded()).toHaveLength(0);

    // Recovery after storage is restored and review restarted.
    Storage.prototype.setItem = realSetItem;
    sessionStorage.setItem('im-persona', 'closer');
    sessionStorage.setItem('im-reviewed-sha:prj_demo:2:7', SHA_A);
    const recovered = renderAt('/closer?repo=2&pr=7');
    await screen.findByTestId('stale-head-guard');
    await recovered.click(screen.getByTestId('repin-newest-head'));
    await waitFor(() => expect(sessionStorage.getItem('im-reviewed-sha:prj_demo:2:7')).toBe(SHA_B));
    expect(screen.queryByTestId('stale-head-guard')).toBeNull();
    expect(screen.queryByTestId('pin-storage-error')).toBeNull();
  });

  it('never sends record_evidence when the pin cannot be confirmed on confirm page', async () => {
    const getItem = vi.fn((key: string) => {
      if (key.startsWith('im-reviewed-sha:')) throw new Error('storage read denied');
      return realGetItem.call(sessionStorage, key);
    });
    Storage.prototype.getItem = getItem as typeof Storage.prototype.getItem;

    renderAt('/closer/confirm?repo=2&pr=7');
    expect(await screen.findByTestId('pin-storage-error')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-strike-seal')).toBeDisabled();
    expect(recorded()).toHaveLength(0);
  });
});
