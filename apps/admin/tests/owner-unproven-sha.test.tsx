import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const DECISION_HEAD = 'dec1decaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REVIEWED_A = 'aaaaaaa1111111111111111111111111111111111';
const CURRENT_A = 'bbbbbbb1111111111111111111111111111111111';
const REVIEWED_B = 'ccccccc2222222222222222222222222222222222';
const CURRENT_B = 'ddddddd2222222222222222222222222222222222';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type ContenderOverrides = {
  reviewedSha?: string | null;
  currentSha?: string | null;
  result?: string;
  reviewSurface?: string | null;
  environmentTier?: string | null;
};

function contender(
  id: string,
  label: string,
  {
    reviewedSha = REVIEWED_A,
    currentSha = CURRENT_A,
    result = 'pass',
    reviewSurface = 'web_reviewed',
    environmentTier,
  }: ContenderOverrides = {},
) {
  return {
    id: `${id}:${label}`,
    label,
    proof_attached: false,
    current_head_sha: currentSha,
    automated_runs: [],
    human_verdict: {
      result,
      head_sha: reviewedSha,
      summary: `${label} human review`,
      review_surface: reviewSurface,
      environment_tier: environmentTier ?? null,
    },
  };
}

function stateWith(contenders: ReturnType<typeof contender>[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'own_patrick', role: 'owner' },
    intent: { purpose: 'Practice.', constraints: [] },
    locked_constraints: [],
    profile: { surfaces: [] },
    personas: [],
    pull_requests: [],
    decisions: [
      {
        id: 'D-1',
        version: 4,
        status: 'awaiting_real_surface',
        surface: 'quest3-webxr-runtime',
        question: 'Which build for D-1?',
        constraint_ids: [],
        current_head_sha: DECISION_HEAD,
        proof_attached: false,
        settle_unlocked: false,
        settleable_contender_id: null,
        verified_head_sha: null,
        contenders,
      },
    ],
    receipts: [],
  };
}

async function contenderCard(label: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { name: label });
  const card = heading.closest('.card');
  if (!(card instanceof HTMLElement)) throw new Error(`No card for ${label}`);
  return card;
}

function renderOwner(contenders: ReturnType<typeof contender>[]) {
  const consoleState = stateWith(contenders);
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
  openAdmin('/owner');
}

describe('Owner unproven contender SHA labels', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('labels each contender with its own reviewed and current SHA', async () => {
    renderOwner([
      contender('D-1', 'Build A', { reviewedSha: REVIEWED_A, currentSha: CURRENT_A }),
      contender('D-1', 'Build B', { reviewedSha: REVIEWED_B, currentSha: CURRENT_B }),
    ]);

    const cardA = await contenderCard('Build A');
    const cardB = await contenderCard('Build B');
    await screen.findAllByTestId('unproven-human-verdict');

    expect(within(cardA).getByTestId('unproven-reviewed-sha')).toHaveTextContent(REVIEWED_A);
    expect(within(cardA).getByTestId('unproven-current-sha')).toHaveTextContent(CURRENT_A);
    expect(within(cardA).getByTestId('unproven-current-sha')).not.toHaveTextContent(CURRENT_B);
    expect(within(cardB).getByTestId('unproven-reviewed-sha')).toHaveTextContent(REVIEWED_B);
    expect(within(cardB).getByTestId('unproven-current-sha')).toHaveTextContent(CURRENT_B);
    expect(within(cardB).getByTestId('unproven-current-sha')).not.toHaveTextContent(CURRENT_A);
    expect(within(cardA).getByTestId('unproven-current-sha')).not.toHaveTextContent(DECISION_HEAD);
    expect(within(cardB).getByTestId('unproven-current-sha')).not.toHaveTextContent(DECISION_HEAD);
  });

  it('distinguishes full SHAs that share the same seven-character prefix', async () => {
    const sharedPrefix = 'abcdef1';
    const reviewed = `${sharedPrefix}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.slice(0, 40);
    const current = `${sharedPrefix}bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`.slice(0, 40);
    const siblingCurrent = `${sharedPrefix}ccccccccccccccccccccccccccccccccc`.slice(0, 40);
    renderOwner([
      contender('D-1', 'Build A', { reviewedSha: reviewed, currentSha: current }),
      contender('D-1', 'Build B', {
        reviewedSha: `${sharedPrefix}ddddddddddddddddddddddddddddddddd`.slice(0, 40),
        currentSha: siblingCurrent,
      }),
    ]);

    const cardA = await contenderCard('Build A');
    const cardB = await contenderCard('Build B');
    await screen.findAllByTestId('unproven-human-verdict');

    expect(within(cardA).getByTestId('unproven-reviewed-sha')).toHaveTextContent(reviewed);
    expect(within(cardA).getByTestId('unproven-current-sha')).toHaveTextContent(current);
    expect(within(cardB).getByTestId('unproven-current-sha')).toHaveTextContent(siblingCurrent);
    expect(within(cardA).getByTestId('unproven-reviewed-sha')).not.toHaveTextContent(current);
    expect(within(cardA).getByTestId('unproven-current-sha')).not.toHaveTextContent(siblingCurrent);
    expect(within(cardA).getByTitle(reviewed)).toBeInTheDocument();
    expect(within(cardA).getByTitle(current)).toBeInTheDocument();
  });

  it('keeps equal heads with rejected proof unsealed without inferring a cause', async () => {
    renderOwner([contender('D-1', 'Build A', { reviewedSha: REVIEWED_A, currentSha: REVIEWED_A })]);

    const verdict = await screen.findByTestId('unproven-human-verdict');
    const card = await contenderCard('Build A');
    expect(within(verdict).getByTestId('unproven-reviewed-sha')).toHaveTextContent(REVIEWED_A);
    expect(within(verdict).getByTestId('unproven-current-sha')).toHaveTextContent(REVIEWED_A);
    expect(verdict).toHaveTextContent('NOT VALID FOR THE CURRENT HEAD OR REQUIRED SURFACE');
    expect(verdict).not.toHaveTextContent(/advanced|newer commit/i);
    expect(card).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.getByTestId('settle-decision-locked')).toBeDisabled();
    expect(screen.queryByTestId('settle-decision')).toBeNull();
  });

  it('shows current SHA unavailable when the contender has no current head', async () => {
    renderOwner([
      contender('D-1', 'Build A', { reviewedSha: REVIEWED_A, currentSha: null }),
      contender('D-1', 'Build B', { reviewedSha: REVIEWED_B, currentSha: CURRENT_B }),
    ]);

    const cardA = await contenderCard('Build A');
    const cardB = await contenderCard('Build B');
    await screen.findAllByTestId('unproven-human-verdict');

    const currentA = within(cardA).getByTestId('unproven-current-sha');
    expect(currentA).toHaveTextContent('Current SHA unavailable');
    expect(currentA).not.toHaveTextContent(DECISION_HEAD);
    expect(currentA).not.toHaveTextContent(CURRENT_B);
    expect(currentA).not.toHaveTextContent('null');
    expect(within(cardA).getByTestId('unproven-reviewed-sha')).toHaveTextContent(REVIEWED_A);
    expect(within(cardB).getByTestId('unproven-current-sha')).toHaveTextContent(CURRENT_B);
    expect(cardA).not.toHaveClass('green');
    expect(screen.getByTestId('settle-decision-locked')).toBeDisabled();
  });

  it('shows the recorded web surface on a matching-SHA pass that lacks required proof', async () => {
    renderOwner([
      contender('D-1', 'Build A', {
        reviewedSha: REVIEWED_A,
        currentSha: REVIEWED_A,
        result: 'pass',
        reviewSurface: 'web_reviewed',
        environmentTier: 'local_preview',
      }),
    ]);

    const verdict = await screen.findByTestId('unproven-human-verdict');
    const card = await contenderCard('Build A');

    expect(verdict).toHaveTextContent(
      'HUMAN VERDICT · PASS · NOT VALID FOR THE CURRENT HEAD OR REQUIRED SURFACE',
    );
    expect(within(verdict).getByTestId('unproven-reviewed-sha')).toHaveTextContent(REVIEWED_A);
    expect(within(verdict).getByTestId('unproven-current-sha')).toHaveTextContent(REVIEWED_A);

    const surface = within(card).getByTestId('review-surface-web-reviewed');
    expect(surface).toHaveTextContent('WEB-REVIEWED VERDICT');
    expect(surface).toHaveTextContent('NOT HEADSET-WORN');
    expect(within(card).getByTestId('environment-tier')).toHaveTextContent('local_preview');
    expect(within(card).queryByTestId('review-surface-headset-worn')).toBeNull();
    expect(within(card).queryByTestId('review-surface-unspecified')).toBeNull();

    expect(card).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.getByTestId('settle-decision-locked')).toBeDisabled();
    expect(screen.queryByTestId('settle-decision')).toBeNull();
  });

  it('marks a missing review surface as unspecified on an unproven verdict', async () => {
    renderOwner([
      contender('D-1', 'Build A', {
        reviewedSha: REVIEWED_A,
        currentSha: REVIEWED_A,
        result: 'pass',
        reviewSurface: null,
      }),
    ]);

    const verdict = await screen.findByTestId('unproven-human-verdict');
    const card = await contenderCard('Build A');

    expect(verdict).toHaveTextContent('NOT VALID FOR THE CURRENT HEAD OR REQUIRED SURFACE');
    const surface = within(card).getByTestId('review-surface-unspecified');
    expect(surface).toHaveTextContent('HUMAN VERDICT · SURFACE UNSPECIFIED');
    expect(within(card).queryByTestId('review-surface-web-reviewed')).toBeNull();
    expect(within(card).queryByTestId('review-surface-headset-worn')).toBeNull();

    expect(card).not.toHaveClass('green');
    expect(screen.queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(screen.getByTestId('settle-decision-locked')).toBeDisabled();
    expect(screen.queryByTestId('settle-decision')).toBeNull();
  });
});
