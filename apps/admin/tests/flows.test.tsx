import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const consoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: { principal_id: 'own_patrick', role: 'owner', closer_scope: null },
  intent: {
    purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
    end_state: 'A deterministic, blueprint-driven encounter factory.',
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
  ubiquitous_language: [
    {
      term_key: 'sealed-human-verdict',
      canonical_term: 'Sealed Human Verdict',
      definition: 'SHA-pinned real-surface verdict.',
      bounded_context_key: null,
      forbidden_aliases: ['agent pass'],
      examples: ['Worn Quest 3 seal'],
      status: 'active',
    },
    {
      term_key: 'exam-station',
      canonical_term: 'Exam Station',
      definition: 'One timed clinical encounter.',
      bounded_context_key: 'exam-encounter',
      forbidden_aliases: ['factory station'],
      examples: ['A 15-minute encounter'],
      status: 'active',
    },
  ],
  personas: [
    {
      principal_id: 'wrk_claude',
      display_name: 'Claude',
      harness: 'claude',
      personality: 'Careful patch author',
      automated: true,
      capabilities: ['code'],
    },
  ],
  pull_requests: [
    {
      pr_number: 13,
      head_sha: 'b7e2d94aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      head_sha_short: 'b7e2d94',
      head_branch: 'feat/api-friction-fixes-v2',
      github_repo_id: 1230462619,
      amber: true,
      cleared: false,
      path_group_limit: 2,
      path_groups: [
        {
          group: 'packages/server/**',
          paths: ['packages/server/src/routes/gates.ts'],
          over_limit: true,
        },
        {
          group: 'packages/db/**',
          paths: ['packages/db/migrations/006_add_receipts.sql'],
          over_limit: true,
        },
        {
          group: 'packages/kernel/**',
          paths: ['packages/kernel/src/context.ts'],
          over_limit: true,
        },
      ],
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
      changed_files: ['packages/kernel/src/context.ts'],
      blast_radius: {
        crossed_context_count: 1,
        crossed_bounded_contexts: [
          {
            context_key: 'learner-xr-runtime',
            name: 'Learner XR Runtime',
            matched_paths: ['apps/ui-xr/src/main.ts'],
          },
        ],
      },
    },
  ],
  decisions: [
    {
      id: 'D-1',
      version: 1,
      status: 'awaiting_real_surface',
      question: 'Which live lip-sync tier?',
      proof_attached: false,
      settle_unlocked: false,
      settleable_contender_id: null,
      verified_head_sha: null,
      current_head_sha: 'b7e2d94aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      constraint_ids: ['CON-CLIN-03'],
      contenders: [
        {
          id: 'D-1:opt-1',
          label: 'Grok voice provider (cached turns, cloud candidate)',
          proof_attached: false,
          automated_runs: [
            { summary: 'Automated bench harness only', persona: { display_name: 'Claude' } },
          ],
          human_verdict: null,
        },
        {
          id: 'D-1:opt-2',
          label: 'OpenClinXR MADR 0062 two-tier baked MFA',
          proof_attached: false,
          automated_runs: [],
          human_verdict: null,
        },
      ],
    },
  ],
  receipts: [],
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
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
        return json(consoleState);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
});

describe('IntentMeans admin persona flows', () => {
  it('renders the brand system with unsealed sockets and collapsed provenance', async () => {
    openAdmin('/');
    expect(await screen.findByText(/Pin the proof/)).toBeInTheDocument();
    expect(screen.getAllByTestId('unsealed-socket').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(/MAYA CHEN|2a5c992|BENCH PASS/);
    const drawer = screen.getByTestId('provenance-drawer');
    expect(drawer).not.toHaveAttribute('open');
  });

  it('shows the engineer amber causal lens and pinned handoff control', async () => {
    openAdmin('/engineer');
    expect(await screen.findByText(/touches one path group too many/)).toBeInTheDocument();
    expect(screen.getByTestId('changed-paths')).toHaveTextContent('3 path groups touched');
    expect(screen.getByTestId('copy-pinned-handoff')).toBeEnabled();
    for (const drawer of screen.getAllByTestId('provenance-drawer')) {
      expect(drawer).not.toHaveAttribute('open');
    }
  });

  it('keeps owner settlement locked until human proof is attached', async () => {
    openAdmin('/owner');
    expect(await screen.findByTestId('settle-decision-locked')).toBeDisabled();
    // The button stays disabled until the session token loads.
    await waitFor(() => expect(screen.getByTestId('request-human-proof')).toBeEnabled());
    expect(screen.getAllByTestId('unsealed-socket').length).toBeGreaterThan(0);
  });

  it('lets the closer choose a verdict and keeps provenance collapsed', async () => {
    const user = userEvent.setup();
    openAdmin('/closer');
    expect(
      await screen.findByText(/Does PR #13 respect the constraints it touches/),
    ).toBeInTheDocument();
    await user.click(screen.getByTestId('cover-CON-CLIN-03'));
    await user.click(screen.getByTestId('verdict-pass'));
    fireEvent.change(screen.getByTestId('verdict-notes'), {
      target: { value: 'Observed smooth turns and readable charts in the browser.' },
    });
    expect(screen.getByTestId('review-confirm-verdict')).toBeEnabled();
    for (const drawer of screen.getAllByTestId('provenance-drawer')) {
      expect(drawer).not.toHaveAttribute('open');
    }
  });

  it('renders bounded contexts on the state map and glossary on the charter', async () => {
    openAdmin('/map');
    // The map renders the bounded-contexts section before console state loads, so wait for the data.
    const boundedContexts = await screen.findByTestId('bounded-contexts');
    await waitFor(() => expect(boundedContexts).toHaveTextContent('exam-encounter'));
    expect(screen.getByTestId('bounded-contexts')).toHaveTextContent('learner-xr-runtime');
    expect(screen.getByTestId('crossed-contexts')).toHaveTextContent('learner-xr-runtime');
    openAdmin('/owner/settle');
    const glossary = await screen.findAllByTestId('glossary-term');
    expect(glossary[0]).toHaveTextContent('Sealed Human Verdict');
    expect(screen.getByTestId('openclinxr-charter')).toHaveTextContent(
      'OpenClinXR gives medical students',
    );
    expect(screen.getByText('Do not conflate with: agent pass')).toBeInTheDocument();
    expect(glossary[1]).toHaveTextContent('Exam Station');
  });

  it('lets dogfood switch to the IntentMeans self-model project', async () => {
    const user = userEvent.setup();
    openAdmin('/map');
    expect(await screen.findByTestId('project-intentmeans')).toBeEnabled();
    await user.click(screen.getByTestId('project-intentmeans'));
    expect(screen.getByTestId('project-intentmeans')).toBeInTheDocument();
  });

  it('renders the IntentMeans self-model charter without the OpenClinXR settlement demo', async () => {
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
            self_model: {
              project_id: 'prj_intentmeans',
              repo_full_name: 'simnova/intent-means',
              seed_key: 'intentmeans-self-model',
              owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'im-own' },
              engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'im-eng' },
            },
          });
        }
        if (url.includes('/v1/get_console_state')) {
          return json({
            ...consoleState,
            project: { id: 'prj_intentmeans', name: 'IntentMeans' },
            intent: {
              purpose: 'Anchor parallel development to human-owned Intent.',
              end_state: 'Teams inspect Durable Intent, Bounded Contexts, and Ubiquitous Language.',
              constraints: [{ id: 'C-UX-ANTI-SLOP', invariant: 'No vanity KPIs.' }],
            },
            locked_constraints: [{ id: 'C-UX-ANTI-SLOP', invariant: 'No vanity KPIs.' }],
            bounded_contexts: [
              {
                context_key: 'charter-intent',
                name: 'Charter & Intent',
                purpose: 'Durable Intent',
                watch_paths: ['DESIGN.md'],
                owned_concepts: ['Intent'],
                upstream_contexts: [],
                downstream_contexts: ['admin-surface'],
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
            decisions: [],
          });
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
    sessionStorage.setItem('im-project', 'intentmeans');
    openAdmin('/owner/settle');
    const charter = await screen.findByTestId('self-model-charter');
    expect(charter).toHaveTextContent('C-UX-ANTI-SLOP');
    const endState = 'Teams inspect Durable Intent, Bounded Contexts, and Ubiquitous Language.';
    expect(charter).toHaveTextContent(endState);
    expect(charter.textContent?.split(endState).length - 1).toBe(1);
    expect(screen.queryByTestId('settlement-diff')).not.toBeInTheDocument();
    expect(screen.getByTestId('glossary-term')).toHaveTextContent('Intent');
  });

  it('arms the stale-head guard on the confirm screen', async () => {
    openAdmin('/closer/confirm');
    await waitFor(() => {
      expect(screen.getByTestId('confirm-strike-seal')).toBeInTheDocument();
    });
    expect(screen.getByTestId('simulate-stale-head')).toBeInTheDocument();
    for (const drawer of screen.getAllByTestId('provenance-drawer')) {
      expect(drawer).not.toHaveAttribute('open');
    }
  });

  it('keeps the closer receipt card non-green before any receipt exists', async () => {
    openAdmin('/closer/confirm');
    const card = await screen.findByTestId('receipt-CON-CLIN-03');
    expect(card).not.toHaveClass('green');
    expect(card).toHaveTextContent('No human verdict recorded for this constraint.');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
  });

  it('turns the closer receipt card green only once a receipt exists', async () => {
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
          return json({
            ...consoleState,
            receipts: [
              {
                id: 'EV-2026-1225-041',
                target_type: 'constraint',
                target_id: 'CON-CLIN-03',
                definition_sha256: 'def-3',
                github_repo_id: 1230462619,
                result: 'pass',
                summary: 'Verdict sealed',
                review_surface: 'headset_worn',
                environment_tier: 'real_surface_verdict',
                head_sha: 'b7e2d94aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                actor_id: 'wrk_closer',
              },
            ],
          });
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
    openAdmin('/closer/confirm');
    const card = await screen.findByTestId('receipt-CON-CLIN-03');
    await waitFor(() => expect(card).toHaveClass('green'));
    expect(screen.getByTestId('struck-verdict-stamp')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('No human verdict recorded for this constraint.');
  });
});
