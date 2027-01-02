import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_NEW = 'c'.repeat(40);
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

function receipt(id: string, target: string, extra: Json = {}) {
  return {
    id,
    target_type: 'constraint',
    target_id: target,
    definition_sha256: `def-${target}`,
    github_repo_id: 2,
    result: 'pass',
    summary: `summary ${id}`,
    review_surface: 'headset_worn',
    environment_tier: null,
    head_sha: SHA_B,
    actor_id: 'cls_maya',
    ...extra,
  };
}

type TestPr = ReturnType<typeof pullRequest> & {
  evaluation_error?: { message: string; attempts: number } | null;
};
let pullRequests: TestPr[];
let receipts: Json[];
let viewer: Json;
let consoleAuths: Array<string | null>;
let selfCloser: Json | undefined;
let calls: Array<{ name: string; body: Json; token: string | null }>;
let respond: (name: string, body: Json) => Response | Promise<Response>;

const recorded = () => calls.filter((call) => call.name === 'record_evidence');

beforeEach(() => {
  calls = [];
  consoleAuths = [];
  selfCloser = { role: 'delegated_closer', display_name: 'Closer', token: 'cls-im' };
  receipts = [];
  viewer = {
    principal_id: 'cls_maya',
    role: 'delegated_closer',
    closer_scope: { constraint_ids: ['C-ONE', 'C-TWO', 'C-WIDE'], surfaces: ['clinic'] },
  };
  pullRequests = [
    pullRequest(1, 7, SHA_A, [constraint('C-ONE')]),
    pullRequest(2, 7, SHA_B, [
      constraint('C-ONE'),
      constraint('C-TWO', { accepted_kinds: ['photo', 'recording'] }),
      constraint('C-OTHER'),
      constraint('C-UNTOUCHED', { touched: false }),
    ]),
  ];
  respond = (_name, body) =>
    json({ evidence_id: `EV-${body.target_id}`, review_surface: body.review_surface });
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
          self_model: {
            project_id: 'prj_intentmeans',
            engineer: { token: 'eng-im' },
            owner: { token: 'own-im' },
            closer: selfCloser,
          },
          personas: {
            engineer: { role: 'worker', display_name: 'Engineer', token: 'eng' },
            closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
            owner: { role: 'owner', display_name: 'Owner', token: 'own' },
          },
        });
      }
      if (url.includes('/v1/get_console_state')) {
        consoleAuths.push(new Headers(init?.headers).get('authorization'));
        return json({
          project: { id: 'prj_demo', name: 'Demo' },
          viewer,
          intent: { purpose: 'Demo.', constraints: [] },
          locked_constraints: [],
          personas: [],
          pull_requests: pullRequests,
          decisions: [],
          receipts,
        });
      }
      if (url.includes('/v1/')) {
        const name = url.split('/v1/')[1] ?? '';
        const body = JSON.parse(String(init?.body ?? '{}')) as Json;
        calls.push({ name, body, token: new Headers(init?.headers).get('authorization') });
        return respond(name, body);
      }
      return json({}, 404);
    }),
  );
});

function renderAt(path: string) {
  const user = userEvent.setup();
  openAdmin(path);
  return user;
}

async function fillVerdict(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('closer-pr-2-7'));
  await user.click(screen.getByTestId('cover-C-ONE'));
  await user.click(screen.getByTestId('cover-C-TWO'));
  await user.click(screen.getByTestId('verdict-pass'));
  await user.type(screen.getByTestId('verdict-notes'), NOTES);
  await user.selectOptions(screen.getByTestId('kind-C-TWO'), 'recording');
}

async function toConfirm(surface: 'web-reviewed' | 'headset-worn' = 'web-reviewed') {
  const user = renderAt('/closer');
  await fillVerdict(user);
  await user.click(screen.getByTestId('review-confirm-verdict'));
  await user.click(await screen.findByTestId(`review-surface-choice-${surface}`));
  return user;
}

describe('closer review binds to the selected PR', () => {
  it.each(['switch', 'restore'])('uses the scoped IntentMeans closer on %s', async (mode) => {
    if (mode === 'restore') sessionStorage.setItem('im-project', 'intentmeans');
    else sessionStorage.setItem('im-persona', 'engineer');
    const user = renderAt('/closer');
    if (mode === 'switch') {
      await user.click(await screen.findByTestId('project-intentmeans'));
      await waitFor(() => expect(consoleAuths.at(-1)).toBe('Bearer eng-im'));
      consoleAuths = [];
      await user.click(screen.getByTestId('persona-closer'));
    }
    await user.click(await screen.findByTestId('closer-pr-2-7'));
    expect(screen.queryByTestId('cover-C-OTHER')).toBeNull();
    expect(screen.getByTestId('touched-constraint-C-OTHER')).toHaveTextContent(
      'NOT YOURS TO CLOSE',
    );
    await user.click(screen.getByTestId('cover-C-ONE'));
    await user.click(screen.getByTestId('verdict-pass'));
    await user.type(screen.getByTestId('verdict-notes'), NOTES);
    await user.click(screen.getByTestId('review-confirm-verdict'));
    await user.click(await screen.findByTestId('review-surface-choice-web-reviewed'));
    await user.click(screen.getByTestId('confirm-strike-seal'));
    await waitFor(() => expect(recorded()).toHaveLength(1));
    expect(new Set(consoleAuths)).toEqual(new Set(['Bearer cls-im']));
    expect(calls).toMatchObject([
      { name: 'confirm_human_verdict', token: 'Bearer cls-im' },
      { name: 'record_evidence', token: 'Bearer cls-im', body: { target_id: 'C-ONE' } },
    ]);
  });

  it('does not load the owner console when the restored closer is unavailable', async () => {
    selfCloser = undefined;
    sessionStorage.setItem('im-project', 'intentmeans');
    renderAt('/closer');
    await screen.findByText(/IntentMeans self-model is unavailable/);
    expect(consoleAuths).toEqual([]);
  });

  it.each(['failed', 'pending', 'done'])(
    'shows the selected PR evaluation state: %s',
    async (state) => {
      pullRequests = [
        {
          ...pullRequest(1, 7, SHA_A, [constraint('C-ONE')]),
          evaluation_pending: state !== 'done',
          evaluation_error:
            state === 'failed' ? { message: 'github unavailable', attempts: 5 } : null,
        },
      ];
      const user = renderAt('/closer');
      await user.click(await screen.findByTestId('closer-pr-1-7'));
      const selected = screen.getByTestId('selected-pr');
      const pending = 'This PR is being re-evaluated. The touched constraints may change.';
      if (state === 'failed') {
        expect(selected).toHaveTextContent(
          'The last evaluation attempt failed (attempt 5): github unavailable',
        );
        expect(selected).toHaveTextContent(
          'IntentMeans will retry. The constraints shown may be out of date.',
        );
      } else {
        expect(selected).not.toHaveTextContent('The last evaluation attempt failed');
      }
      if (state === 'pending') expect(selected).toHaveTextContent(pending);
      else expect(selected).not.toHaveTextContent(pending);
    },
  );

  it('labels an unnamed repo by GitHub repository ID in the selected PR header', async () => {
    pullRequests = [
      {
        ...pullRequest(1, 7, SHA_A, [constraint('C-ONE')]),
        repo_full_name: '   ',
      },
    ];
    const user = renderAt('/closer');
    await user.click(await screen.findByTestId('closer-pr-1-7'));
    expect(screen.getByTestId('selected-pr')).toHaveTextContent('GitHub repository 1 · PR #7');
    expect(screen.getByTestId('selected-pr')).not.toHaveTextContent('acme/');
  });

  it('preselects nothing among several PRs and shows the picked PR, SHA and constraints', async () => {
    const user = renderAt('/closer');
    const other = await screen.findByTestId('closer-pr-1-7');
    const picked = screen.getByTestId('closer-pr-2-7');
    expect(other).toHaveAttribute('aria-pressed', 'false');
    expect(picked).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('closer-empty')).toHaveTextContent('Pick the pull request');

    await user.click(picked);
    expect(screen.getByTestId('selected-pr')).toHaveTextContent('acme/repo-2 · PR #7');
    expect(screen.getByTestId('selected-pr')).toHaveTextContent(SHA_B);
    for (const id of ['C-ONE', 'C-TWO', 'C-OTHER']) {
      expect(screen.getByTestId(`touched-constraint-${id}`)).toHaveTextContent(`${id} must hold`);
    }
    expect(screen.queryByTestId('touched-constraint-C-UNTOUCHED')).toBeNull();
    expect(screen.getByTestId('touched-constraint-C-OTHER')).toHaveTextContent(
      'NOT YOURS TO CLOSE',
    );
    expect(screen.queryByTestId('cover-C-OTHER')).toBeNull();
    expect(screen.getByTestId('cover-C-ONE')).not.toBeChecked();
  });

  it('names each coverage control by constraint so screen readers can distinguish them', async () => {
    const user = renderAt('/closer');
    await user.click(await screen.findByTestId('closer-pr-2-7'));

    const one = screen.getByRole('checkbox', { name: 'I checked this constraint C-ONE' });
    const two = screen.getByRole('checkbox', { name: 'I checked this constraint C-TWO' });
    expect(one).not.toBeChecked();
    expect(two).not.toBeChecked();

    await user.click(one);
    expect(one).toBeChecked();
    expect(two).not.toBeChecked();

    expect(screen.getByRole('combobox', { name: 'Evidence kind C-TWO' })).toBeInTheDocument();
  });

  it('needs a ticked constraint and a named kind when several kinds are accepted', async () => {
    const user = renderAt('/closer');
    await user.click(await screen.findByTestId('closer-pr-2-7'));
    await user.click(screen.getByTestId('verdict-pass'));
    await user.type(screen.getByTestId('verdict-notes'), NOTES);
    const next = screen.getByTestId('review-confirm-verdict');
    expect(next).toBeDisabled();
    await user.click(screen.getByTestId('cover-C-TWO'));
    expect(next).toBeDisabled();
    await user.selectOptions(screen.getByTestId('kind-C-TWO'), 'photo');
    expect(next).toBeEnabled();
  });

  it('records one row per ticked constraint against the selected PR, as the viewer', async () => {
    const user = await toConfirm();
    await user.click(screen.getByTestId('confirm-strike-seal'));
    expect(await screen.findByText('2 of 2 constraints recorded.')).toBeInTheDocument();

    const shared = {
      target_type: 'constraint',
      github_repo_id: 2,
      head_sha: SHA_B,
      tier: 'real_surface_verdict',
      review_surface: 'web_reviewed',
      result: 'pass',
      summary: NOTES,
    };
    expect(recorded().map((call) => call.body)).toEqual([
      expect.objectContaining({ ...shared, target_id: 'C-ONE', kind: 'walkthrough' }),
      expect.objectContaining({ ...shared, target_id: 'C-TWO', kind: 'recording' }),
    ]);
    for (const call of calls) expect(call.token).toBe('Bearer cls');
    expect(calls.find((call) => call.name === 'confirm_human_verdict')?.body).toEqual({
      expected_head_sha: SHA_B,
      github_repo_id: 2,
      pr_number: 7,
    });

    const card = screen.getByTestId('receipt-C-ONE');
    expect(card).toHaveClass('green');
    expect(card).toHaveTextContent('NOT HEADSET-WORN');
    expect(card).not.toHaveTextContent('SEALED · REAL-SURFACE');
    expect(screen.getByTestId('receipt-C-OTHER')).not.toHaveClass('green');
    expect(screen.getByTestId('confirm-strike-seal')).toBeDisabled();
  });

  it('drops the draft when another PR is picked', async () => {
    const user = renderAt('/closer');
    await fillVerdict(user);
    await user.click(screen.getByTestId('closer-pr-1-7'));
    expect(screen.getByTestId('verdict-notes')).toHaveValue('');
    expect(screen.getByTestId('cover-C-ONE')).not.toBeChecked();
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();
  });

  it('omits repo and SHA for a project-wide constraint and never shows it as pinned', async () => {
    pullRequests = [pullRequest(2, 7, SHA_B, [constraint('C-WIDE', { watch_paths: [] })])];
    const user = renderAt('/closer');
    await user.click(await screen.findByTestId('cover-C-WIDE'));
    await user.click(screen.getByTestId('verdict-pass'));
    await user.type(screen.getByTestId('verdict-notes'), NOTES);
    await user.click(screen.getByTestId('review-confirm-verdict'));
    await user.click(await screen.findByTestId('review-surface-choice-headset-worn'));
    await user.click(screen.getByTestId('confirm-strike-seal'));
    await screen.findByText('1 of 1 constraints recorded.');
    expect(recorded()[0]?.body).not.toHaveProperty('head_sha');
    expect(recorded()[0]?.body).not.toHaveProperty('github_repo_id');
    expect(screen.getByTestId('receipt-C-WIDE')).not.toHaveClass('green');
  });
});

describe('partial failure', () => {
  it('reports the failed constraint, keeps it non-green and retries only it', async () => {
    let failing = true;
    respond = (_name, body) =>
      failing && body.target_id === 'C-ONE'
        ? json({ message: 'watch tree unavailable' }, 503)
        : json({ evidence_id: `EV-${body.target_id}`, review_surface: body.review_surface });
    // An earlier pass must not stand in for the write that just failed.
    receipts = [receipt('EV-OLD', 'C-ONE')];

    const user = await toConfirm('headset-worn');
    expect(screen.getByTestId('receipt-C-ONE')).toHaveClass('green');
    await user.click(screen.getByTestId('confirm-strike-seal'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '1 of 2 constraints recorded. Not recorded: C-ONE.',
    );
    const failedCard = screen.getByTestId('receipt-C-ONE');
    expect(failedCard).toHaveTextContent('NOT RECORDED · watch tree unavailable');
    expect(failedCard).not.toHaveClass('green');
    expect(within(failedCard).queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.getByTestId('receipt-C-TWO')).toHaveClass('green');

    failing = false;
    await user.click(screen.getByTestId('confirm-strike-seal'));
    await screen.findByText('2 of 2 constraints recorded.');
    expect(recorded().map((call) => call.body.target_id)).toEqual(['C-ONE', 'C-TWO', 'C-ONE']);
  });

  it('stops at a moved head and leaves the rest unsent', async () => {
    let checks = 0;
    respond = (name, body) => {
      if (name !== 'confirm_human_verdict') return json({ evidence_id: `EV-${body.target_id}` });
      checks += 1;
      if (checks === 1) return json({ ok: true });
      pullRequests = pullRequests.map((pr) =>
        pr.github_repo_id === 2 ? { ...pr, head_sha: SHA_NEW } : pr,
      );
      return json({ message: 'STALE_HEAD: a newer commit landed mid-review' }, 422);
    };
    const user = await toConfirm();
    await user.click(screen.getByTestId('confirm-strike-seal'));

    expect(await screen.findByTestId('stale-head-guard')).toBeInTheDocument();
    expect(recorded().map((call) => call.body.target_id)).toEqual(['C-ONE']);
    expect(screen.getByTestId('seal-summary')).toHaveTextContent('Not recorded: C-TWO.');
    expect(screen.getByTestId('confirm-strike-seal')).toBeDisabled();
    expect(screen.getByTestId('receipt-C-ONE')).not.toHaveClass('green');
  });

  it('aborts all writes when the first head check fails', async () => {
    let checks = 0;
    respond = (name) => {
      if (name !== 'confirm_human_verdict') {
        return json({ evidence_id: 'EV-UNEXPECTED' });
      }
      checks += 1;
      pullRequests = pullRequests.map((pr) =>
        pr.github_repo_id === 2 ? { ...pr, head_sha: SHA_NEW } : pr,
      );
      return json({ message: 'STALE_HEAD: a newer commit landed before the first write' }, 422);
    };

    const user = await toConfirm();
    await user.click(screen.getByTestId('confirm-strike-seal'));

    expect(await screen.findByTestId('stale-head-guard')).toBeInTheDocument();
    expect(checks).toBe(1);
    expect(recorded()).toHaveLength(0);
    expect(screen.getByTestId('seal-summary')).toHaveTextContent('Not recorded: C-ONE, C-TWO.');
    expect(screen.getByTestId('receipt-C-ONE')).not.toHaveClass('green');
    expect(screen.getByTestId('receipt-C-TWO')).not.toHaveClass('green');
    expect(screen.getByTestId('confirm-strike-seal')).toBeDisabled();
  });
});

describe('stale head and per-PR pins', () => {
  it('blocks a moved PR, ignores another PR pin, and drops the old verdict on re-pin', async () => {
    const stalePin = 'im-reviewed-sha:prj_demo:2:7';
    sessionStorage.setItem(stalePin, SHA_A);
    const user = renderAt('/closer?repo=1&pr=7');
    await screen.findByTestId('selected-pr');
    expect(screen.queryByTestId('stale-head-guard')).toBeNull();
    await waitFor(() => expect(sessionStorage.getItem('im-reviewed-sha:prj_demo:1:7')).toBe(SHA_A));

    await fillVerdict(user);
    expect(screen.getByTestId('stale-head-guard')).toBeInTheDocument();
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();

    await user.click(screen.getByTestId('repin-newest-head'));
    expect(sessionStorage.getItem(stalePin)).toBe(SHA_B);
    expect(screen.queryByTestId('stale-head-guard')).toBeNull();
    expect(screen.getByTestId('verdict-notes')).toHaveValue('');
  });
});

describe('nothing to seal', () => {
  async function expectBlocked(path: string, message: string) {
    renderAt(path);
    await waitFor(() => expect(screen.getByTestId('closer-empty')).toHaveTextContent(message));
    const page = path.startsWith('/closer/confirm');
    expect(
      screen.getByTestId(page ? 'confirm-strike-seal' : 'review-confirm-verdict'),
    ).toBeDisabled();
  }

  it.each(['/closer', '/closer/confirm'])('says so with no open PR on %s', async (path) => {
    pullRequests = [];
    await expectBlocked(path, 'No open pull request');
  });

  it('says so when no constraint is touched', async () => {
    pullRequests = [pullRequest(1, 7, SHA_A, [constraint('C-ONE', { touched: false })])];
    await expectBlocked('/closer', 'touches no constraint that needs a human verdict');
  });

  it.each([
    ['constraint out of scope', { constraint_ids: [], surfaces: ['clinic'] }],
    ['surface out of scope', { constraint_ids: ['C-ONE'], surfaces: [] }],
    ['no scope', null],
  ])('says so when the viewer can close nothing: %s', async (_name, scope) => {
    viewer = { ...viewer, closer_scope: scope };
    await expectBlocked('/closer?repo=1&pr=7', 'no constraint you can close');
  });

  it('never falls back to another PR when the selected one is not open', async () => {
    await expectBlocked('/closer/confirm?repo=1&pr=99', 'not open in this project');
    expect(screen.queryByTestId('selected-pr')).toBeNull();
  });

  it.each([
    '/closer?repo=1&repo=2&pr=7',
    '/closer?repo=2&repo=1&pr=7',
    '/closer?repo=1&pr=7&pr=8',
    '/closer?repo=1&pr=8&pr=7',
    '/closer/confirm?repo=1&repo=2&pr=7',
    '/closer?repo=1',
    '/closer?pr=7',
  ])('selects nothing for the ambiguous link %s, even with one open PR', async (path) => {
    pullRequests = [pullRequest(1, 7, SHA_A, [constraint('C-ONE')])];
    await expectBlocked(path, 'not open in this project');
    expect(screen.queryByTestId('selected-pr')).toBeNull();
  });
});

describe('closer PR picker names unnamed repositories', () => {
  it('gives distinct visible and accessible names and activates only the selected tuple', async () => {
    const sharedSha = 'd'.repeat(40);
    pullRequests = [
      {
        pr_number: 42,
        head_sha: sharedSha,
        head_sha_short: sharedSha.slice(0, 7),
        head_branch: 'feat/shared',
        github_repo_id: 101,
        repo_full_name: '',
        evaluation_pending: false,
        amber: false,
        cleared: false,
        path_group_limit: 2,
        path_groups: [],
        triggered_constraints: [constraint('C-ONE')],
        changed_files: [],
      },
      {
        pr_number: 42,
        head_sha: sharedSha,
        head_sha_short: sharedSha.slice(0, 7),
        head_branch: 'feat/shared',
        github_repo_id: 202,
        repo_full_name: '   ',
        evaluation_pending: false,
        amber: false,
        cleared: false,
        path_group_limit: 2,
        path_groups: [],
        triggered_constraints: [constraint('C-TWO')],
        changed_files: [],
      },
    ];
    const user = renderAt('/closer');

    const first = await screen.findByRole('button', {
      name: /GitHub repository 101\s+·\s+PR #42/i,
    });
    const second = screen.getByRole('button', {
      name: /GitHub repository 202\s+·\s+PR #42/i,
    });

    // Distinct visible names.
    expect(first).toHaveTextContent('GitHub repository 101 · PR #42');
    expect(second).toHaveTextContent('GitHub repository 202 · PR #42');
    expect(first.textContent).not.toBe(second.textContent);

    // Distinct accessible names (role queries above already bind by name).
    expect(first).toHaveAccessibleName(/GitHub repository 101/);
    expect(second).toHaveAccessibleName(/GitHub repository 202/);
    expect(first).not.toHaveAccessibleName(/GitHub repository 202/);
    expect(first).toHaveAttribute('aria-pressed', 'false');
    expect(second).toHaveAttribute('aria-pressed', 'false');

    await user.click(first);
    expect(screen.getByTestId('closer-pr-101-42')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('closer-pr-202-42')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('selected-pr')).toHaveTextContent('PR #42');
    expect(screen.getByTestId('selected-pr')).toHaveTextContent(sharedSha);
    expect(screen.getByTestId('touched-constraint-C-ONE')).toBeInTheDocument();
    expect(screen.queryByTestId('touched-constraint-C-TWO')).toBeNull();

    await user.click(second);
    expect(screen.getByTestId('closer-pr-101-42')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('closer-pr-202-42')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('touched-constraint-C-TWO')).toBeInTheDocument();
    expect(screen.queryByTestId('touched-constraint-C-ONE')).toBeNull();
  });
});

describe('stored receipts', () => {
  it('does not accept a web verdict, another repo or an old definition as headset proof', async () => {
    pullRequests = [
      pullRequest(2, 7, SHA_B, [
        constraint('C-ONE', { requires_review_surface: 'headset_worn' }),
        constraint('C-TWO'),
        constraint('C-OTHER'),
      ]),
    ];
    receipts = [
      receipt('EV-WEB', 'C-ONE', { review_surface: 'web_reviewed' }),
      receipt('EV-REPO', 'C-TWO', { github_repo_id: 1 }),
      receipt('EV-DEF', 'C-OTHER', { definition_sha256: 'old' }),
    ];
    renderAt('/closer/confirm');
    const web = await screen.findByTestId('receipt-C-ONE');
    expect(web).not.toHaveClass('green');
    expect(web).toHaveTextContent('NOT HEADSET-WORN');
    expect(web).toHaveTextContent('does not meet the review surface');
    expect(within(web).queryByTestId('review-surface-headset-worn')).toBeNull();
    for (const id of ['C-TWO', 'C-OTHER']) {
      expect(screen.getByTestId(`receipt-${id}`)).toHaveTextContent('No human verdict recorded');
    }
  });
});
