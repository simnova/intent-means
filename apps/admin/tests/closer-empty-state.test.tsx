import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const consoleState = {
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

function renderAt(path: string) {
  return openAdmin(path);
}

describe('closer empty starting state', () => {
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
          return json(consoleState);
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

  it('starts with no verdict pressed, empty notes, and confirm disabled until both are entered', async () => {
    const user = userEvent.setup();
    renderAt('/closer');

    const notes = await screen.findByTestId('verdict-notes');
    expect(notes).toHaveValue('');
    for (const value of ['pass', 'tweak', 'fail']) {
      expect(screen.getByTestId(`verdict-${value}`)).toHaveAttribute('aria-pressed', 'false');
    }
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();

    await user.click(screen.getByTestId('cover-CON-CLIN-03'));
    // A covered constraint and valid notes are not enough: a verdict is still required.
    fireEvent.change(notes, { target: { value: 'Valid observation notes' } });
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();

    await user.click(screen.getByTestId('verdict-pass'));
    expect(screen.getByTestId('verdict-pass')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('review-confirm-verdict')).toBeEnabled();

    // Notes trimmed below 8 characters keep confirm disabled.
    fireEvent.change(notes, { target: { value: '  short  ' } });
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();
    fireEvent.change(notes, { target: { value: '        ' } });
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();

    // Padded seven-character notes show seven trimmed characters and stay blocked.
    fireEvent.change(notes, { target: { value: '  1234567  ' } });
    expect(screen.getByTestId('verdict-notes-guidance')).toHaveTextContent('7/8');
    expect(screen.getByTestId('review-confirm-verdict')).toBeDisabled();

    // Eight trimmed characters satisfy the notes gate when other conditions are met.
    fireEvent.change(notes, { target: { value: '  12345678  ' } });
    expect(screen.getByTestId('verdict-notes-guidance')).toHaveTextContent('8/8');
    expect(screen.getByTestId('review-confirm-verdict')).toBeEnabled();

    fireEvent.change(notes, { target: { value: '  Valid observation notes  ' } });
    expect(screen.getByTestId('review-confirm-verdict')).toBeEnabled();
  });

  it('cannot seal when opening /closer/confirm directly, even after choosing a review surface', async () => {
    const user = userEvent.setup();
    renderAt('/closer/confirm');

    const seal = await screen.findByTestId('confirm-strike-seal');
    expect(seal).toBeDisabled();

    await user.click(screen.getByTestId('review-surface-choice-web-reviewed'));
    expect(screen.getByTestId('review-surface-choice-web-reviewed')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(seal).toBeDisabled();

    // The seal() guard also refuses, so no tool is called even if the
    // click reaches the handler.
    fireEvent.click(seal);
    expect(toolCalls.filter((call) => call.name === 'confirm_human_verdict')).toEqual([]);
    expect(toolCalls.filter((call) => call.name === 'record_evidence')).toEqual([]);
    expect(screen.getByTestId('receipt-CON-CLIN-03')).not.toHaveClass('green');
  });

  it('carries the entered verdict and notes to confirm and records exactly them', async () => {
    const user = userEvent.setup();
    renderAt('/closer');

    const notes = await screen.findByTestId('verdict-notes');
    await user.click(screen.getByTestId('cover-CON-CLIN-03'));
    await user.click(screen.getByTestId('verdict-tweak'));
    const enteredNotes = 'Reviewer note: steady motion, readable charts.';
    fireEvent.change(notes, { target: { value: enteredNotes } });
    await user.click(screen.getByTestId('review-confirm-verdict'));

    const seal = await screen.findByTestId('confirm-strike-seal');
    expect(screen.getByText(/After: Pass \(tweak\)/)).toBeInTheDocument();
    expect(screen.getByText(enteredNotes)).toBeInTheDocument();
    expect(seal).toBeDisabled();

    await user.click(screen.getByTestId('review-surface-choice-web-reviewed'));
    expect(seal).toBeEnabled();
    await user.click(seal);

    await waitFor(() => {
      expect(toolCalls.some((call) => call.name === 'record_evidence')).toBe(true);
    });
    const recorded = toolCalls.find((call) => call.name === 'record_evidence');
    expect(recorded?.body.summary).toBe(enteredNotes);
    expect(recorded?.body).toMatchObject({
      target_type: 'constraint',
      target_id: 'CON-CLIN-03',
      head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      tier: 'real_surface_verdict',
      review_surface: 'web_reviewed',
      result: 'partial',
      summary: enteredNotes,
    });
    expect(toolCalls.some((call) => call.name === 'confirm_human_verdict')).toBe(true);
  });
});
