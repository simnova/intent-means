import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAdmin, openAdmin } from './helpers/open-admin.js';

// Real-shaped provenance values: 40-hex head SHAs and full definition digests.
const HEAD_ALPHA = 'c1d2e3f4aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_BRAVO = '9f8e7d6cbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HASH_ANTI_SLOP = 'cuxantislopdefinitionsha256cuxantislopdefinitionsha256cux';
const HASH_CHARTER = 'cgovcharterdefinitionsha256cgovcharterdefinitionsha256cg';
const HASH_OPS_REVIEW = 'copsreviewdefinitionsha256copsreviewdefinitionsha256cop';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const BOOTSTRAP = {
  enabled: true,
  project_id: 'prj_openclinxr',
  personas: {
    engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
    closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
    owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
  },
};

function pr(overrides: Record<string, unknown>) {
  return {
    pr_number: 13,
    head_sha: HEAD_ALPHA,
    head_sha_short: HEAD_ALPHA.slice(0, 7),
    head_branch: 'feat/demo',
    github_repo_id: 5252,
    repo_full_name: 'simnova/intent-means',
    evaluation_pending: false,
    amber: true,
    cleared: false,
    human_verdict_attached: false,
    path_group_limit: 2,
    path_groups: [],
    changed_files: [],
    triggered_constraints: [],
    ...overrides,
  };
}

function consoleState(pullRequests: unknown[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: { purpose: 'OpenClinXR gives medical students repeatable practice.', constraints: [] },
    locked_constraints: [],
    bounded_contexts: [],
    ubiquitous_language: [],
    personas: [],
    pull_requests: pullRequests,
    decisions: [],
    receipts: [],
  };
}

describe('Brand drawer technical provenance', () => {
  let state: unknown;

  beforeEach(() => {
    sessionStorage.clear();
    state = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({ authenticated: false, dogfood: true, oauth_configured: false });
        }
        if (url.includes('/api/dev/bootstrap')) {
          return json(BOOTSTRAP);
        }
        if (url.includes('/v1/get_console_state')) {
          return json(state);
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  afterEach(() => {
    closeAdmin();
    vi.unstubAllGlobals();
  });

  it('states absent console state explicitly with no placeholder rows', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({ authenticated: false, dogfood: false, oauth_configured: false });
        }
        return json({}, 404);
      }),
    );

    openAdmin('/');

    expect(await screen.findByText(/Pin the proof/)).toBeInTheDocument();
    const body = screen.getByTestId('provenance-drawer-body');
    await waitFor(() => {
      expect(body).toHaveTextContent('Console state has not loaded; no constraint provenance');
    });
    expect(screen.queryByTestId('brand-provenance-repo')).toBeNull();
    expect(screen.queryByTestId('brand-provenance-pr')).toBeNull();
    expect(body.textContent ?? '').not.toContain('definition_sha256 ');
    expect(body.textContent ?? '').not.toContain('watch path ');
    expect(screen.getByTestId('provenance-drawer')).not.toHaveAttribute('open');
  });

  it('groups triggered constraints by repo, PR number and head SHA', async () => {
    state = consoleState([
      pr({
        triggered_constraints: [
          {
            id: 'C-UX-ANTI-SLOP',
            invariant: 'No vanity KPIs.',
            touched: true,
            surface: 'owner_review',
            requires_review_surface: null,
            accepted_kinds: ['screenshot'],
            watch_paths: [
              { github_repo_id: 5252, prefix: 'apps/admin/' },
              { github_repo_id: 777, prefix: 'packages/legacy/' },
            ],
            definition_sha256: HASH_ANTI_SLOP,
          },
          {
            id: 'C-GOV-CHARTER',
            invariant: 'Charter edits are certified.',
            touched: false,
            surface: 'owner_review',
            requires_review_surface: null,
            accepted_kinds: ['trace'],
            watch_paths: [],
            definition_sha256: HASH_CHARTER,
          },
        ],
      }),
      pr({
        pr_number: 13,
        head_sha: HEAD_BRAVO,
        head_sha_short: HEAD_BRAVO.slice(0, 7),
        github_repo_id: 909,
        repo_full_name: 'acme/ops-console',
        triggered_constraints: [
          {
            id: 'C-OPS-REVIEW',
            invariant: 'Ops changes need a human review.',
            touched: true,
            surface: 'owner_review',
            requires_review_surface: null,
            accepted_kinds: ['trace'],
            watch_paths: [{ github_repo_id: 909, prefix: 'services/api/' }],
            definition_sha256: HASH_OPS_REVIEW,
          },
        ],
      }),
    ]);

    openAdmin('/');

    const repos = await screen.findAllByTestId('brand-provenance-repo');
    expect(repos).toHaveLength(2);
    expect(screen.getByText('simnova/intent-means')).toBeInTheDocument();
    expect(screen.getByText('acme/ops-console')).toBeInTheDocument();

    const blocks = screen.getAllByTestId('brand-provenance-pr');
    expect(blocks).toHaveLength(2);
    const blockFor = (constraintId: string) =>
      blocks.filter((block) => block.textContent?.includes(constraintId));

    // Two repos share PR #13: each block keeps its own head SHA and its own
    // constraint hashes and watch paths, never the other repo's.
    const alpha = blockFor('C-UX-ANTI-SLOP');
    const bravo = blockFor('C-OPS-REVIEW');
    expect(alpha).toHaveLength(1);
    expect(bravo).toHaveLength(1);
    expect(alpha[0]?.textContent ?? '').toContain('PR #13');
    expect(alpha[0]?.textContent ?? '').toContain(`head ${HEAD_ALPHA}`);
    expect(alpha[0]?.textContent ?? '').toContain(`definition_sha256 ${HASH_ANTI_SLOP}`);
    expect(alpha[0]?.textContent ?? '').toContain('simnova/intent-means · apps/admin/');
    expect(alpha[0]?.textContent ?? '').toContain('GitHub repository 777 · packages/legacy/');
    expect(alpha[0]?.textContent ?? '').not.toContain(HEAD_BRAVO);
    expect(alpha[0]?.textContent ?? '').not.toContain(HASH_OPS_REVIEW);
    expect(bravo[0]?.textContent ?? '').toContain('PR #13');
    expect(bravo[0]?.textContent ?? '').toContain(`head ${HEAD_BRAVO}`);
    expect(bravo[0]?.textContent ?? '').toContain(`definition_sha256 ${HASH_OPS_REVIEW}`);
    expect(bravo[0]?.textContent ?? '').toContain('acme/ops-console · services/api/');
    expect(bravo[0]?.textContent ?? '').not.toContain(HEAD_ALPHA);
    expect(bravo[0]?.textContent ?? '').not.toContain(HASH_ANTI_SLOP);

    // Each constraint is visibly labelled against this PR head: touched vs untouched.
    expect(within(alpha[0]!).getByText('touched for this head')).toBeInTheDocument();
    expect(within(alpha[0]!).getByText('untouched for this head')).toBeInTheDocument();
    expect(within(bravo[0]!).getByText('touched for this head')).toBeInTheDocument();
    expect(within(bravo[0]!).queryByText('untouched for this head')).toBeNull();
    expect(within(alpha[0]!).queryByText(/provisional/)).toBeNull();

    // A constraint with no watched paths is labelled project-wide, not blank.
    expect(screen.getByText('C-GOV-CHARTER')).toBeInTheDocument();
    expect(
      screen.getByText('watch path none — project-wide, not tied to a watched path'),
    ).toBeInTheDocument();

    // The drawer stays collapsed by default and uses no verdict styling.
    expect(screen.getByTestId('provenance-drawer')).not.toHaveAttribute('open');
    const body = screen.getByTestId('provenance-drawer-body');
    expect(
      body.querySelector(
        '.card, .stamp, .green, .amber, [data-testid="unsealed-socket"], [data-testid="struck-verdict-stamp"]',
      ),
    ).toBeNull();
    expect(body.textContent ?? '').not.toMatch(/MAYA CHEN|BENCH PASS/);
  });

  it('keeps plain path strings readable and labels unnamed repos', async () => {
    state = consoleState([
      pr({
        github_repo_id: 1230462619,
        repo_full_name: '',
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
      }),
    ]);

    openAdmin('/');

    await screen.findAllByTestId('brand-provenance-pr');
    expect(screen.getByText('GitHub repository 1230462619')).toBeInTheDocument();
    const body = screen.getByTestId('provenance-drawer-body');
    expect(body).toHaveTextContent('definition_sha256 def-3');
    expect(screen.getByText('watch path apps/ui-xr/')).toBeInTheDocument();
    expect(screen.getByTestId('provenance-drawer')).not.toHaveAttribute('open');
  });

  it('renders a repository-wide empty prefix as all paths in that repository', async () => {
    state = consoleState([
      pr({
        triggered_constraints: [
          {
            id: 'C-UX-ENFORCEMENT-FLOOR',
            invariant: 'Adopting IntentMeans never dilutes existing gates.',
            touched: true,
            surface: null,
            requires_review_surface: null,
            accepted_kinds: [],
            watch_paths: [{ github_repo_id: 5252, prefix: '' }],
            definition_sha256: 'cuxenforcementfloorsha256cuxenforcementfloorsha256cuxen',
          },
        ],
      }),
    ]);

    openAdmin('/');

    await screen.findAllByTestId('brand-provenance-pr');
    const body = screen.getByTestId('provenance-drawer-body');
    expect(screen.getByText('C-UX-ENFORCEMENT-FLOOR')).toBeInTheDocument();
    expect(screen.getByText('watch path simnova/intent-means · all paths')).toBeInTheDocument();
    expect(body.textContent ?? '').not.toContain('unreadable');
    expect(body.textContent ?? '').not.toContain('project-wide');
  });

  it('keeps narrower entries when a repository-wide empty prefix is also present', async () => {
    state = consoleState([
      pr({
        github_repo_id: 909,
        repo_full_name: '',
        triggered_constraints: [
          {
            id: 'C-MIXED-PATHS',
            invariant: 'Mixed watch paths stay readable.',
            touched: true,
            surface: 'owner_review',
            requires_review_surface: null,
            accepted_kinds: ['trace'],
            watch_paths: [
              { github_repo_id: 909, prefix: '' },
              { github_repo_id: 909, prefix: 'services/api/' },
            ],
            definition_sha256: 'mixedhash',
          },
        ],
      }),
    ]);

    openAdmin('/');

    await screen.findAllByTestId('brand-provenance-pr');
    const body = screen.getByTestId('provenance-drawer-body');
    expect(screen.getByText('watch path GitHub repository 909 · all paths')).toBeInTheDocument();
    expect(
      screen.getByText('watch path GitHub repository 909 · services/api/'),
    ).toBeInTheDocument();
    expect(body.textContent ?? '').not.toContain('unreadable');
    expect(body.textContent ?? '').not.toContain('project-wide');
  });

  it('states no triggered constraints explicitly without placeholder claims', async () => {
    state = consoleState([pr({ triggered_constraints: [] })]);

    openAdmin('/');

    const body = screen.getByTestId('provenance-drawer-body');
    await waitFor(() => {
      expect(body).toHaveTextContent('Project OpenClinXR.');
      expect(body).toHaveTextContent(
        'Project OpenClinXR has 1 open pull request; none reports triggered constraints.',
      );
    });
    expect(screen.queryByTestId('brand-provenance-pr')).toBeNull();
    expect(screen.queryByTestId('brand-provenance-constraint')).toBeNull();
    // No PR row, hash, or watch path leaks in as a placeholder claim.
    expect(body.textContent ?? '').not.toContain('definition_sha256 ');
    expect(body.textContent ?? '').not.toContain('watch path ');
    expect(body.textContent ?? '').not.toContain(HEAD_ALPHA);
    expect(screen.getByTestId('provenance-drawer')).not.toHaveAttribute('open');
  });

  it('shows a pending head without inventing constraint provenance', async () => {
    state = consoleState([pr({ evaluation_pending: true })]);

    openAdmin('/');

    const repo = await screen.findByTestId('brand-provenance-repo');
    expect(repo).toHaveTextContent('simnova/intent-means');
    const pending = within(repo).getByTestId('brand-provenance-pr');
    expect(pending).toHaveTextContent(`PR #13 · head ${HEAD_ALPHA} · evaluation pending`);
    expect(screen.queryByTestId('brand-provenance-constraint-entry')).toBeNull();
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent(
      /none reports triggered constraints|definition_sha256|watch path/,
    );
  });

  it('keeps an empty pending head separate from evaluated constraints', async () => {
    state = consoleState([
      pr({ evaluation_pending: true }),
      pr({
        pr_number: 14,
        head_sha: HEAD_BRAVO,
        head_sha_short: HEAD_BRAVO.slice(0, 7),
        triggered_constraints: [
          {
            id: 'C-GOV-CHARTER',
            invariant: 'Charter edits are certified.',
            touched: true,
            surface: 'owner_review',
            requires_review_surface: null,
            accepted_kinds: ['trace'],
            watch_paths: [],
            definition_sha256: HASH_CHARTER,
          },
        ],
      }),
    ]);

    openAdmin('/');

    const repo = await screen.findByTestId('brand-provenance-repo');
    const blocks = within(repo).getAllByTestId('brand-provenance-pr');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toHaveTextContent(`PR #13 · head ${HEAD_ALPHA} · evaluation pending`);
    expect(blocks[0]).not.toHaveTextContent(/C-GOV-CHARTER|definition_sha256/);
    expect(blocks[1]).toHaveTextContent(`PR #14 · head ${HEAD_BRAVO}`);
    expect(blocks[1]).toHaveTextContent(`definition_sha256 ${HASH_CHARTER}`);
    expect(blocks[1]).not.toHaveTextContent(/pending|provisional/);
  });

  it('marks evaluation_pending PR constraints as provisional while keeping rows', async () => {
    state = consoleState([
      pr({
        evaluation_pending: true,
        triggered_constraints: [
          {
            id: 'C-UX-ANTI-SLOP',
            invariant: 'No vanity KPIs.',
            touched: true,
            surface: 'owner_review',
            requires_review_surface: null,
            accepted_kinds: ['screenshot'],
            watch_paths: [{ github_repo_id: 5252, prefix: 'apps/admin/' }],
            definition_sha256: HASH_ANTI_SLOP,
          },
          {
            id: 'C-GOV-CHARTER',
            invariant: 'Charter edits are certified.',
            touched: false,
            surface: 'owner_review',
            requires_review_surface: null,
            accepted_kinds: ['trace'],
            watch_paths: [],
            definition_sha256: HASH_CHARTER,
          },
        ],
      }),
    ]);

    openAdmin('/');

    const blocks = await screen.findAllByTestId('brand-provenance-pr');
    expect(blocks).toHaveLength(1);
    const block = blocks[0]!;
    expect(block).toHaveAttribute('data-evaluation-pending', 'true');
    expect(block).toHaveTextContent('evaluation pending — provisional');
    expect(block).toHaveTextContent(`head ${HEAD_ALPHA}`);
    expect(block).toHaveTextContent('touched for this head · provisional');
    expect(block).toHaveTextContent('untouched for this head · provisional');
    expect(block).toHaveTextContent(`definition_sha256 ${HASH_ANTI_SLOP}`);
    expect(block).toHaveTextContent(`definition_sha256 ${HASH_CHARTER}`);
    expect(block).toHaveTextContent('watch path simnova/intent-means · apps/admin/');
    expect(block).toHaveTextContent('watch path none — project-wide, not tied to a watched path');
  });

  it('states the no-open-PR case explicitly', async () => {
    state = consoleState([]);

    openAdmin('/');

    const body = screen.getByTestId('provenance-drawer-body');
    await waitFor(() => {
      expect(body).toHaveTextContent(
        'Project OpenClinXR has no open pull request, so there are no triggered constraints to show.',
      );
    });
    expect(screen.queryByTestId('brand-provenance-pr')).toBeNull();
    expect(screen.getByTestId('provenance-drawer')).not.toHaveAttribute('open');
  });
});
