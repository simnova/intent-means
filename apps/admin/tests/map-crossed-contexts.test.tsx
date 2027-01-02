import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

type CrossedContext = {
  context_key: string;
  name: string;
  matched_paths: string[];
};

type CoChangeWarning = {
  pair_id: string;
  label: string;
  touched_paths: string[];
  missing_counterparts: string[];
  parity_test_paths: string[];
  rationale: string;
};

function makePr({
  prNumber = 13,
  githubRepoId = 111,
  repoFullName,
  headShaShort = 'abc1234',
  crossed,
  coChangeWarnings,
}: {
  prNumber?: number;
  githubRepoId?: number;
  repoFullName?: string;
  headShaShort?: string;
  crossed?: CrossedContext[];
  coChangeWarnings?: CoChangeWarning[];
} = {}) {
  const blastRadius =
    crossed || coChangeWarnings
      ? {
          crossed_context_count: (crossed ?? []).length,
          crossed_bounded_contexts: crossed ?? [],
          ...(coChangeWarnings ? { co_change_warnings: coChangeWarnings } : {}),
        }
      : undefined;
  return {
    pr_number: prNumber,
    head_sha: `${headShaShort}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    head_sha_short: headShaShort,
    head_branch: 'feat/test',
    github_repo_id: githubRepoId,
    ...(repoFullName !== undefined ? { repo_full_name: repoFullName } : {}),
    amber: false,
    cleared: false,
    path_group_limit: 2,
    path_groups: [],
    triggered_constraints: [],
    changed_files: [],
    // Omitting blast_radius fields leaves blast_radius absent, as the API may do.
    ...(blastRadius ? { blast_radius: blastRadius } : {}),
  };
}

function makeState(pullRequests: ReturnType<typeof makePr>[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
      constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    bounded_contexts: [
      {
        context_key: 'exam-encounter',
        name: 'Exam and Encounter Runtime',
        purpose: 'Turns reviewed cases into exam forms.',
        watch_paths: ['packages/openclinxr/exam-assembly/**'],
        owned_concepts: ['Exam Station'],
        upstream_contexts: [],
        downstream_contexts: ['learner-xr-runtime'],
        status: 'active',
      },
      {
        context_key: 'learner-xr-runtime',
        name: 'Learner XR Runtime',
        purpose: 'The WebXR page the learner sees.',
        watch_paths: ['apps/ui-xr/src/**'],
        owned_concepts: ['Learner Path'],
        upstream_contexts: ['exam-encounter'],
        downstream_contexts: [],
        status: 'active',
      },
    ],
    personas: [],
    pull_requests: pullRequests,
    decisions: [],
    receipts: [],
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderMap(pullRequests: ReturnType<typeof makePr>[]) {
  const state = makeState(pullRequests);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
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
        return json(state);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
  return openAdmin('/map');
}

describe('state map crossed Bounded Contexts', () => {
  it('marks only pending scope in both sections until the member refreshes', async () => {
    const pulls = [1, 2, 3].map((prNumber) => ({
      ...makePr({
        prNumber,
        repoFullName: 'org/demo',
        crossed: [{ context_key: 'api', name: 'API', matched_paths: ['api.ts'] }],
        coChangeWarnings: [
          {
            pair_id: 'client',
            label: 'API and client',
            touched_paths: ['api.ts'],
            missing_counterparts: ['client.ts'],
            parity_test_paths: [],
            rationale: '',
          },
        ],
      }),
      evaluation_pending: prNumber !== 3,
      evaluation_error: prNumber === 2 ? { attempts: 1, message: 'timeout' } : null,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({
            authenticated: true,
            dogfood: false,
            oauth_configured: true,
            user: { login: 'member', github_user_id: 1 },
          });
        }
        if (url.endsWith('/projects')) {
          return json({
            projects: [{ project_id: 'prj_openclinxr', name: 'OpenClinXR', role: 'worker' }],
            pending_invites: [],
          });
        }
        if (url.endsWith('/prj_openclinxr/console')) return json(makeState(pulls));
        return json({}, 404);
      }),
    );
    const path = '/map?project=prj_openclinxr';
    openAdmin(path);
    const sections = ['crossed-context-row', 'co-change-warning-row'];
    for (const section of sections) {
      const rows = await screen.findAllByTestId(section);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row).toHaveTextContent(/org\/demo.*abc1234.*api\.ts/);
        if (section === 'co-change-warning-row') expect(row).toHaveTextContent('client.ts');
        if (row.textContent?.includes('PR #1')) {
          expect(row).toHaveTextContent(/Provisional scope.*evaluation in progress/);
        } else if (row.textContent?.includes('PR #2')) {
          expect(row).toHaveTextContent(/Provisional scope.*attempt failed.*Retry pending/);
        } else {
          expect(row).toHaveTextContent('PR #3');
          expect(row).not.toHaveTextContent(/provisional/i);
        }
      }
    }

    for (const pr of pulls) {
      pr.evaluation_pending = false;
      pr.evaluation_error = null;
    }
    openAdmin(path);
    for (const section of sections) {
      expect(await screen.findAllByTestId(section)).toHaveLength(3);
    }
    expect(screen.queryByText(/provisional/i)).not.toBeInTheDocument();
  });

  it('shows one row per crossing PR when two PRs cross contexts', async () => {
    renderMap([
      makePr({
        prNumber: 13,
        headShaShort: 'abc1234',
        crossed: [
          {
            context_key: 'learner-xr-runtime',
            name: 'Learner XR Runtime',
            matched_paths: ['apps/ui-xr/src/main.ts'],
          },
        ],
      }),
      makePr({
        prNumber: 42,
        headShaShort: 'def5678',
        crossed: [
          {
            context_key: 'exam-encounter',
            name: 'Exam and Encounter Runtime',
            matched_paths: ['packages/openclinxr/exam-assembly/session.ts'],
          },
          {
            context_key: 'learner-xr-runtime',
            name: 'Learner XR Runtime',
            matched_paths: ['apps/ui-xr/src/session.ts'],
          },
        ],
      }),
    ]);

    const card = await screen.findByTestId('crossed-contexts');
    const rows = within(card).getAllByTestId('crossed-context-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('PR #13');
    expect(rows[0]).toHaveTextContent('abc1234');
    expect(rows[0]).toHaveTextContent('learner-xr-runtime');
    expect(rows[0]).toHaveTextContent('apps/ui-xr/src/main.ts');
    expect(rows[0]).not.toHaveTextContent('exam-encounter');
    expect(rows[1]).toHaveTextContent('PR #42');
    expect(rows[1]).toHaveTextContent('def5678');
    expect(rows[1]).toHaveTextContent('exam-encounter');
    expect(rows[1]).toHaveTextContent('packages/openclinxr/exam-assembly/session.ts');
    expect(rows[1]).toHaveTextContent('learner-xr-runtime');
    expect(rows[1]).toHaveTextContent('apps/ui-xr/src/session.ts');
  });

  it('shows the second PR when only the second PR crosses a context', async () => {
    renderMap([
      makePr({ prNumber: 13, headShaShort: 'abc1234', crossed: [] }),
      makePr({
        prNumber: 42,
        headShaShort: 'def5678',
        crossed: [
          {
            context_key: 'exam-encounter',
            name: 'Exam and Encounter Runtime',
            matched_paths: ['packages/openclinxr/exam-assembly/session.ts'],
          },
        ],
      }),
    ]);

    const card = await screen.findByTestId('crossed-contexts');
    const rows = within(card).getAllByTestId('crossed-context-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('PR #42');
    expect(rows[0]).toHaveTextContent('def5678');
    expect(rows[0]).toHaveTextContent('exam-encounter');
    expect(rows[0]).not.toHaveTextContent('PR #13');
    expect(rows[0]).not.toHaveTextContent('abc1234');
  });

  it('labels an unnamed repo by GitHub repository ID in a crossed-context row', async () => {
    renderMap([
      makePr({
        prNumber: 13,
        githubRepoId: 5252,
        repoFullName: '   ',
        headShaShort: 'abc1234',
        crossed: [
          {
            context_key: 'learner-xr-runtime',
            name: 'Learner XR Runtime',
            matched_paths: ['apps/ui-xr/src/main.ts'],
          },
        ],
      }),
    ]);

    const card = await screen.findByTestId('crossed-contexts');
    const row = within(card).getByTestId('crossed-context-row');
    expect(row).toHaveTextContent('GitHub repository 5252');
    expect(row).toHaveTextContent('PR #13');
  });

  it('shows both PRs when two repos share the same PR number', async () => {
    renderMap([
      makePr({
        prNumber: 7,
        githubRepoId: 111,
        headShaShort: 'abc1234',
        crossed: [
          {
            context_key: 'learner-xr-runtime',
            name: 'Learner XR Runtime',
            matched_paths: ['apps/ui-xr/src/main.ts'],
          },
        ],
      }),
      makePr({
        prNumber: 7,
        githubRepoId: 222,
        headShaShort: 'def5678',
        crossed: [
          {
            context_key: 'exam-encounter',
            name: 'Exam and Encounter Runtime',
            matched_paths: ['packages/openclinxr/exam-assembly/session.ts'],
          },
        ],
      }),
    ]);

    const card = await screen.findByTestId('crossed-contexts');
    const rows = within(card).getAllByTestId('crossed-context-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('PR #7');
    expect(rows[0]).toHaveTextContent('abc1234');
    expect(rows[0]).toHaveTextContent('learner-xr-runtime');
    expect(rows[1]).toHaveTextContent('PR #7');
    expect(rows[1]).toHaveTextContent('def5678');
    expect(rows[1]).toHaveTextContent('exam-encounter');
  });

  it('pairs each repo with its own paths when PR number and short SHA are shared', async () => {
    renderMap([
      makePr({
        prNumber: 7,
        githubRepoId: 111,
        repoFullName: 'simnova/openclinxr',
        headShaShort: 'abc1234',
        crossed: [
          {
            context_key: 'learner-xr-runtime',
            name: 'Learner XR Runtime',
            matched_paths: ['apps/ui-xr/src/main.ts'],
          },
        ],
      }),
      makePr({
        prNumber: 7,
        githubRepoId: 222,
        headShaShort: 'abc1234',
        crossed: [
          {
            context_key: 'exam-encounter',
            name: 'Exam and Encounter Runtime',
            matched_paths: ['packages/openclinxr/exam-assembly/session.ts'],
          },
        ],
      }),
    ]);

    const card = await screen.findByTestId('crossed-contexts');
    const rows = within(card).getAllByTestId('crossed-context-row');
    expect(rows).toHaveLength(2);

    expect(rows[0]).toHaveTextContent('PR #7');
    expect(rows[0]).toHaveTextContent('abc1234');
    expect(rows[0]).toHaveTextContent('simnova/openclinxr');
    expect(rows[0]).toHaveTextContent('learner-xr-runtime');
    expect(rows[0]).toHaveTextContent('apps/ui-xr/src/main.ts');
    expect(rows[0]).not.toHaveTextContent('packages/openclinxr/exam-assembly/session.ts');
    expect(rows[0]).not.toHaveTextContent('222');

    expect(rows[1]).toHaveTextContent('PR #7');
    expect(rows[1]).toHaveTextContent('abc1234');
    expect(rows[1]).toHaveTextContent('222');
    expect(rows[1]).toHaveTextContent('exam-encounter');
    expect(rows[1]).toHaveTextContent('packages/openclinxr/exam-assembly/session.ts');
    expect(rows[1]).not.toHaveTextContent('apps/ui-xr/src/main.ts');
    expect(rows[1]).not.toHaveTextContent('simnova/openclinxr');
  });

  it('omits a PR with missing blast_radius and still shows a crossing PR', async () => {
    renderMap([
      makePr({ prNumber: 13, headShaShort: 'abc1234' }),
      makePr({
        prNumber: 42,
        headShaShort: 'def5678',
        crossed: [
          {
            context_key: 'exam-encounter',
            name: 'Exam and Encounter Runtime',
            matched_paths: ['packages/openclinxr/exam-assembly/session.ts'],
          },
        ],
      }),
    ]);

    const card = await screen.findByTestId('crossed-contexts');
    const rows = within(card).getAllByTestId('crossed-context-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('PR #42');
    expect(rows[0]).not.toHaveTextContent('PR #13');
    expect(rows[0]).not.toHaveTextContent('abc1234');
  });

  it('hides the card when no PR crosses a context', async () => {
    renderMap([
      makePr({ prNumber: 13, headShaShort: 'abc1234', crossed: [] }),
      makePr({ prNumber: 42, headShaShort: 'def5678', crossed: [] }),
    ]);

    // The purpose card only renders once console state has loaded.
    expect(await screen.findByTestId('state-map-purpose')).toBeInTheDocument();
    expect(screen.queryByTestId('crossed-contexts')).not.toBeInTheDocument();
  });

  it('hides the card when the only PR has no blast_radius', async () => {
    renderMap([makePr({ prNumber: 13, headShaShort: 'abc1234' })]);

    expect(await screen.findByTestId('state-map-purpose')).toBeInTheDocument();
    expect(screen.queryByTestId('crossed-contexts')).not.toBeInTheDocument();
  });

  it('shows a co-change warning for a PR with no crossings alongside an unaffected PR', async () => {
    renderMap([
      makePr({
        prNumber: 88,
        githubRepoId: 5252,
        repoFullName: 'simnova/opencloudxr',
        headShaShort: 'deadbee',
        crossed: [],
        coChangeWarnings: [
          {
            pair_id: 'unity_runtime_pair',
            label: 'Unity runtime / browser client pair',
            touched_paths: ['apps/unity-runtime/Assets/Foo.cs'],
            missing_counterparts: ['apps/web-client/src/foo.ts'],
            parity_test_paths: [],
            rationale: 'Keep runtime and client in sync.',
          },
        ],
      }),
      makePr({
        prNumber: 99,
        githubRepoId: 5252,
        repoFullName: 'simnova/opencloudxr',
        headShaShort: 'cafebad',
        crossed: [],
      }),
    ]);

    expect(await screen.findByTestId('state-map-purpose')).toBeInTheDocument();
    // No crossings means the crossed-contexts card stays hidden.
    expect(screen.queryByTestId('crossed-contexts')).not.toBeInTheDocument();

    const card = screen.getByTestId('co-change-warnings');
    const rows = within(card).getAllByTestId('co-change-warning-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('PR #88');
    expect(rows[0]).toHaveTextContent('simnova/opencloudxr');
    expect(rows[0]).toHaveTextContent('deadbee');
    expect(rows[0]).toHaveTextContent('Unity runtime / browser client pair');
    expect(rows[0]).toHaveTextContent('apps/unity-runtime/Assets/Foo.cs');
    expect(rows[0]).toHaveTextContent('apps/web-client/src/foo.ts');
    expect(rows[0]).not.toHaveTextContent('PR #99');
    expect(rows[0]).not.toHaveTextContent('cafebad');
  });

  it('shows rationale and parity test paths per warning and omits empty fields across two warnings', async () => {
    renderMap([
      makePr({
        prNumber: 10,
        githubRepoId: 5252,
        repoFullName: 'simnova/opencloudxr',
        headShaShort: 'aaa1111',
        crossed: [],
        coChangeWarnings: [
          {
            pair_id: 'opencloudxr-q72-wire-parity',
            label: 'Q72 wire codec parity (Go <-> JS)',
            touched_paths: ['internal/transport/wire.go'],
            missing_counterparts: ['internal/viewer/web/q72-wire.mjs'],
            parity_test_paths: [
              'internal/viewer/test/q72_wire_ltr.test.mjs',
              'internal/viewer/test/q72_wire_rtl.test.mjs',
            ],
            rationale:
              'The Go Q72 wire codec and the viewer codec must stay byte-for-byte identical.',
          },
        ],
      }),
      makePr({
        prNumber: 20,
        githubRepoId: 777,
        repoFullName: 'simnova/other',
        headShaShort: 'bbb2222',
        crossed: [],
        coChangeWarnings: [
          {
            pair_id: 'opencloudxr-health-summary-parity',
            label: 'Health summary parity (Go <-> viewer dashboard helpers)',
            touched_paths: ['internal/transport/health_summary.go'],
            missing_counterparts: ['internal/viewer/web/dashboard-helpers.mjs'],
            parity_test_paths: [],
            rationale: '   ',
          },
        ],
      }),
    ]);

    expect(await screen.findByTestId('state-map-purpose')).toBeInTheDocument();

    const card = screen.getByTestId('co-change-warnings');
    const rows = within(card).getAllByTestId('co-change-warning-row');
    expect(rows).toHaveLength(2);

    expect(rows[0]).toHaveTextContent('PR #10');
    expect(rows[0]).toHaveTextContent('simnova/opencloudxr');
    expect(rows[0]).toHaveTextContent('aaa1111');
    expect(rows[0]).toHaveTextContent('Q72 wire codec parity (Go <-> JS)');
    expect(rows[0]).toHaveTextContent(
      'Rationale: The Go Q72 wire codec and the viewer codec must stay byte-for-byte identical.',
    );
    expect(rows[0]).toHaveTextContent('Parity test: internal/viewer/test/q72_wire_ltr.test.mjs');
    expect(rows[0]).toHaveTextContent('Parity test: internal/viewer/test/q72_wire_rtl.test.mjs');
    expect(rows[0]).not.toHaveTextContent('PR #20');
    expect(rows[0]).not.toHaveTextContent('bbb2222');
    expect(rows[0]).not.toHaveTextContent('Health summary parity');

    expect(rows[1]).toHaveTextContent('PR #20');
    expect(rows[1]).toHaveTextContent('simnova/other');
    expect(rows[1]).toHaveTextContent('bbb2222');
    expect(rows[1]).toHaveTextContent('Health summary parity (Go <-> viewer dashboard helpers)');
    expect(rows[1]).not.toHaveTextContent('Rationale:');
    expect(rows[1]).not.toHaveTextContent('Parity test:');
    expect(rows[1]).not.toHaveTextContent('PR #10');
    expect(rows[1]).not.toHaveTextContent('aaa1111');
    expect(rows[1]).not.toHaveTextContent('Q72 wire codec parity');
    expect(rows[1]).not.toHaveTextContent('q72_wire_ltr.test.mjs');
  });
});
