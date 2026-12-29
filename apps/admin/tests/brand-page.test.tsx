import { App } from '@intentmeans/admin';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

const FORBIDDEN_FABRICATION = /MAYA CHEN|2a5c992|BENCH PASS/;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

function expectNoFabricatedSeal() {
  expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
  expect(document.body.textContent ?? '').not.toMatch(FORBIDDEN_FABRICATION);
  expect(screen.getByTestId('provenance-drawer')).not.toHaveAttribute('open');
  expect(screen.getByText('CHASSIS #F2F1ED')).toBeInTheDocument();
  expect(screen.getByText('SIGNAL GREEN #0E7A4B')).toBeInTheDocument();
  const example = screen.getByTestId('brand-unsealed-example');
  expect(example).toHaveTextContent(/STYLE EXAMPLE/);
  expect(example.querySelector('[data-testid="unsealed-socket"]')).not.toBeNull();
  expect(screen.getByTestId('brand-seal-explanation')).toHaveTextContent(
    /Automated runs stay unsealed/,
  );
  expect(screen.getByTestId('brand-seal-explanation')).toHaveTextContent(
    /SHA-pinned human verdict/,
  );
}

describe('Brand page seal evidence', () => {
  it('shows no fabricated verdict before console state loads', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return json({ authenticated: false, dogfood: false, oauth_configured: false });
        }
        if (url.includes('/api/dev/bootstrap')) {
          return json({}, 404);
        }
        return json({}, 404);
      }),
    );

    renderAt('/');
    // Bootstrap resolves to null, so console state stays null for this test.
    expect(await screen.findByTestId('session-status')).toHaveTextContent(
      'Configure GitHub OAuth or local dogfood mode',
    );
    expect(screen.getByText(/Pin the proof/)).toBeInTheDocument();
    expectNoFabricatedSeal();
    expect(screen.getAllByTestId('unsealed-socket')).toHaveLength(1);
  });

  it('shows no fabricated verdict with loaded state and lists automated personas as unsealed', async () => {
    const consoleState = {
      project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
      viewer: { principal_id: 'wrk_engineer', role: 'worker' },
      intent: {
        purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
        constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
      },
      locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
      bounded_contexts: [],
      ubiquitous_language: [],
      personas: [
        {
          principal_id: 'wrk_claude',
          display_name: 'Claude',
          harness: 'claude',
          personality: 'Careful patch author',
          automated: true,
          capabilities: ['code'],
        },
        {
          principal_id: 'wrk_human_reviewer',
          display_name: 'Human Reviewer',
          harness: 'human',
          personality: 'Clinical reviewer',
          automated: false,
          capabilities: ['review'],
        },
      ],
      pull_requests: [
        {
          pr_number: 13,
          head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          head_sha_short: '2a5c992',
          head_branch: 'feat/api-friction-fixes-v2',
          github_repo_id: 1230462619,
          amber: true,
          cleared: false,
          path_group_limit: 2,
          path_groups: [],
          triggered_constraints: [],
          changed_files: [],
        },
      ],
      decisions: [],
      receipts: [],
    };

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

    renderAt('/');
    expect(await screen.findByText(/Careful patch author/)).toBeInTheDocument();
    expectNoFabricatedSeal();
    const sockets = screen.getAllByTestId('unsealed-socket');
    // One labelled style example plus the automated persona from state; the
    // human persona must not be rendered as an automated unsealed socket.
    expect(sockets).toHaveLength(2);
    expect(sockets.map((socket) => socket.textContent).join(' ')).toContain('Claude');
    expect(sockets.map((socket) => socket.textContent).join(' ')).not.toContain('Human Reviewer');
  });
});
