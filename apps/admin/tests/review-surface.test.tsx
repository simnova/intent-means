import { App, ReviewSurfaceBadge } from '@intentmeans/admin';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('review_surface badges (A5)', () => {
  it('renders web_reviewed visually distinct from headset_worn', () => {
    const { rerender } = render(<ReviewSurfaceBadge reviewSurface="web_reviewed" />);
    expect(screen.getByTestId('review-surface-web-reviewed')).toHaveTextContent(
      'WEB-REVIEWED VERDICT · BROWSER ONLY — NOT HEADSET-WORN',
    );
    expect(screen.queryByTestId('review-surface-headset-worn')).toBeNull();

    rerender(<ReviewSurfaceBadge reviewSurface="headset_worn" />);
    expect(screen.getByTestId('review-surface-headset-worn')).toHaveTextContent(
      'HEADSET-WORN VERDICT · QUEST 3',
    );
    expect(screen.queryByTestId('review-surface-web-reviewed')).toBeNull();
  });

  it('renders automated and legacy unspecified surfaces distinctly', () => {
    const { rerender } = render(<ReviewSurfaceBadge reviewSurface="automated" />);
    expect(screen.getByTestId('review-surface-automated')).toHaveTextContent('AUTOMATED');

    rerender(<ReviewSurfaceBadge reviewSurface={null} />);
    expect(screen.getByTestId('review-surface-unspecified')).toHaveTextContent(
      'SURFACE UNSPECIFIED',
    );
  });
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const confirmConsoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: {
    principal_id: 'cls_maya',
    role: 'delegated_closer',
    closer_scope: { constraint_ids: ['CON-CLIN-03'], surfaces: ['quest3-webxr-runtime'] },
  },
  intent: {
    purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
    constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  },
  locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  personas: [],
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
      changed_files: [],
    },
  ],
  decisions: [],
  receipts: [],
};

describe('review-surface choice on the admin confirm screen (F3)', () => {
  const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    toolCalls.length = 0;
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
            project_id: 'prj_openclinxr',
            personas: {
              engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
              closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
              owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
            },
          });
        }
        if (url.includes('/v1/get_console_state')) {
          return json(confirmConsoleState);
        }
        if (url.includes('/v1/')) {
          const name = url.split('/v1/')[1] ?? '';
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          toolCalls.push({ name, body });
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  it('requires an explicit surface choice, defaults to neither, and records web_reviewed from the UI', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/closer']}>
        <App />
      </MemoryRouter>,
    );
    await user.click(await screen.findByTestId('cover-CON-CLIN-03'));
    await user.click(screen.getByTestId('verdict-pass'));
    fireEvent.change(screen.getByTestId('verdict-notes'), {
      target: { value: 'Observed readable charts during this browser review.' },
    });
    await user.click(screen.getByTestId('review-confirm-verdict'));

    const seal = await screen.findByTestId('confirm-strike-seal');
    const webChoice = screen.getByTestId('review-surface-choice-web-reviewed');
    const wornChoice = screen.getByTestId('review-surface-choice-headset-worn');
    // No silent headset_worn default: neither option starts pressed and
    // the seal stays disabled until an explicit choice is made.
    expect(webChoice).toHaveAttribute('aria-pressed', 'false');
    expect(wornChoice).toHaveAttribute('aria-pressed', 'false');
    expect(seal).toBeDisabled();
    expect(screen.getByTestId('receipt-CON-CLIN-03')).not.toHaveClass('green');

    await user.click(webChoice);
    expect(webChoice).toHaveAttribute('aria-pressed', 'true');
    expect(seal).toBeEnabled();

    await user.click(seal);
    await waitFor(() => {
      expect(toolCalls.some((call) => call.name === 'record_evidence')).toBe(true);
    });
    const recorded = toolCalls.find((call) => call.name === 'record_evidence');
    expect(recorded?.body).toMatchObject({
      tier: 'real_surface_verdict',
      review_surface: 'web_reviewed',
      result: 'pass',
      summary: 'Observed readable charts during this browser review.',
    });
    await waitFor(() => {
      expect(screen.getByTestId('receipt-CON-CLIN-03')).toHaveClass('green');
    });
  });

  it('records headset_worn only when the reviewer explicitly chooses it', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/closer']}>
        <App />
      </MemoryRouter>,
    );
    await user.click(await screen.findByTestId('cover-CON-CLIN-03'));
    await user.click(screen.getByTestId('verdict-pass'));
    fireEvent.change(screen.getByTestId('verdict-notes'), {
      target: { value: 'Observed smooth motion while wearing the headset.' },
    });
    await user.click(screen.getByTestId('review-confirm-verdict'));
    await user.click(await screen.findByTestId('review-surface-choice-headset-worn'));
    await user.click(screen.getByTestId('confirm-strike-seal'));
    await waitFor(() => {
      expect(toolCalls.some((call) => call.name === 'record_evidence')).toBe(true);
    });
    const recorded = toolCalls.find((call) => call.name === 'record_evidence');
    expect(recorded?.body.review_surface).toBe('headset_worn');
  });
});
