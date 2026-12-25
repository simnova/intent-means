import { App } from '@intentmeans/admin';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const consoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: { principal_id: 'wrk_engineer', role: 'worker' },
  intent: { purpose: 'locked', constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }] },
  locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  bounded_contexts: [
    {
      context_key: 'clinical-xr',
      name: 'Clinical XR',
      purpose: 'Worn Quest 3 clinical compositor.',
      watch_paths: ['packages/kernel/**'],
      owned_concepts: ['compositor'],
      upstream_contexts: [],
      downstream_contexts: ['scope-policy'],
      status: 'active',
    },
  ],
  ubiquitous_language: [
    {
      term_key: 'sealed-human-verdict',
      canonical_term: 'Sealed Human Verdict',
      definition: 'SHA-pinned real-surface verdict.',
      bounded_context_key: 'clinical-xr',
      forbidden_aliases: ['agent pass'],
      examples: ['Worn Quest 3 seal'],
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
      head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      head_sha_short: '2a5c992',
      head_branch: 'feat/api-friction-fixes-v2',
      github_repo_id: 4242,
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
      triggered_constraints: [{ id: 'CON-POLICY-01', invariant: 'limit 2', touched: true }],
      changed_files: ['packages/kernel/src/context.ts'],
      blast_radius: {
        crossed_context_count: 1,
        crossed_bounded_contexts: [
          {
            context_key: 'clinical-xr',
            name: 'Clinical XR',
            matched_paths: ['packages/kernel/src/context.ts'],
          },
        ],
      },
    },
  ],
  decisions: [
    {
      id: 'D-2',
      version: 3,
      status: 'awaiting_real_surface',
      question: 'Which compositor?',
      proof_attached: false,
      settle_unlocked: false,
      current_head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      constraint_ids: ['CON-CLIN-03'],
      contenders: [
        {
          id: 'D-2:opt-1',
          label: 'Foveated OpenXR Compositor (v2.4)',
          proof_attached: false,
          automated_runs: [
            { summary: 'Automated bench harness only', persona: { display_name: 'Claude' } },
          ],
          human_verdict: null,
        },
        {
          id: 'D-2:opt-2',
          label: 'Native Vulkan Single-Pass Stereo',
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

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

describe('IntentMeans admin persona flows', () => {
  it('renders the brand system with unsealed sockets and collapsed provenance', async () => {
    renderAt('/');
    expect(await screen.findByText(/Pin the proof/)).toBeInTheDocument();
    expect(screen.getAllByTestId('unsealed-socket').length).toBeGreaterThan(0);
    expect(screen.getByTestId('struck-verdict-stamp')).toBeInTheDocument();
    const drawer = screen.getByTestId('provenance-drawer');
    expect(drawer).not.toHaveAttribute('open');
  });

  it('shows the engineer amber causal lens and pinned handoff control', async () => {
    renderAt('/engineer');
    expect(await screen.findByText(/touches one path group too many/)).toBeInTheDocument();
    expect(screen.getByTestId('changed-paths')).toHaveTextContent('3 path groups touched');
    expect(screen.getByTestId('copy-pinned-handoff')).toBeEnabled();
    for (const drawer of screen.getAllByTestId('provenance-drawer')) {
      expect(drawer).not.toHaveAttribute('open');
    }
  });

  it('keeps owner settlement locked until human proof is attached', async () => {
    renderAt('/owner');
    expect(await screen.findByTestId('settle-d2-locked')).toBeDisabled();
    expect(screen.getByTestId('request-human-proof')).toBeEnabled();
    expect(screen.getAllByTestId('unsealed-socket').length).toBeGreaterThan(0);
  });

  it('lets the closer choose a verdict and keeps provenance collapsed', async () => {
    const user = userEvent.setup();
    renderAt('/closer');
    expect(await screen.findByText(/Does the new Quest 3 build feel smooth/)).toBeInTheDocument();
    await user.click(screen.getByTestId('verdict-pass'));
    expect(screen.getByTestId('review-confirm-verdict')).toBeEnabled();
    for (const drawer of screen.getAllByTestId('provenance-drawer')) {
      expect(drawer).not.toHaveAttribute('open');
    }
  });

  it('renders bounded contexts on the state map and glossary on the charter', async () => {
    renderAt('/map');
    expect(await screen.findByTestId('bounded-contexts')).toHaveTextContent('clinical-xr');
    expect(screen.getByTestId('crossed-contexts')).toHaveTextContent('clinical-xr');
    renderAt('/owner/settle');
    expect(await screen.findByTestId('glossary-term')).toHaveTextContent('Sealed Human Verdict');
    expect(screen.getByTestId('glossary-term')).toHaveTextContent(
      'Do not conflate with: agent pass',
    );
  });

  it('lets dogfood switch to the IntentMeans self-model project', async () => {
    const user = userEvent.setup();
    renderAt('/map');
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
    renderAt('/owner/settle');
    expect(await screen.findByTestId('self-model-charter')).toHaveTextContent('C-UX-ANTI-SLOP');
    expect(screen.queryByTestId('settlement-diff')).not.toBeInTheDocument();
    expect(screen.getByTestId('glossary-term')).toHaveTextContent('Intent');
  });

  it('arms the stale-head guard on the confirm screen', async () => {
    renderAt('/closer/confirm');
    await waitFor(() => {
      expect(screen.getByTestId('confirm-strike-seal')).toBeInTheDocument();
    });
    expect(screen.getByTestId('simulate-stale-head')).toBeInTheDocument();
    for (const drawer of screen.getAllByTestId('provenance-drawer')) {
      expect(drawer).not.toHaveAttribute('open');
    }
  });
});
