import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

// Distinct 40-char SHAs sharing the same 7-char prefix.
const SHA_A = 'abc1234aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; // 40 chars
const SHA_B = 'abc1234bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'; // 40 chars

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeState(decisionOverrides: Record<string, unknown>, contenders: unknown[]) {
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
        status: 'certified',
        surface: 'quest3-webxr-runtime',
        question: 'Which build for D-1?',
        constraint_ids: ['CON-CLIN-03'],
        current_head_sha: SHA_A,
        proof_attached: true,
        settle_unlocked: false,
        settleable_contender_id: null,
        verified_head_sha: SHA_A,
        verdict: {
          winner_id: 'D-1:opt-2',
          rationale: 'Human certified the winner on the real headset.',
          head_sha: SHA_A,
          review_surface: 'web_reviewed',
          environment_tier: 'real_device',
        },
        contenders,
        ...decisionOverrides,
      },
    ],
    receipts: [],
  };
}

function mockFetch(state: unknown) {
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
}

describe('Owner sealed contender reviewed SHA', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('exposes full reviewed SHA for sealed contender (human verdict path) with shared-prefix disambiguation', async () => {
    mockFetch(
      makeState({ status: 'open', verdict: null, proof_attached: false, settle_unlocked: false }, [
        {
          id: 'D-1:opt-1',
          label: 'Build A',
          proof_attached: true,
          current_head_sha: SHA_A,
          automated_runs: [],
          human_verdict: {
            result: 'pass',
            head_sha: SHA_A,
            summary: 'Verified on headset.',
            review_surface: 'headset_worn',
            environment_tier: 'real_device',
          },
        },
        {
          id: 'D-1:opt-2',
          label: 'Build B',
          proof_attached: true,
          current_head_sha: SHA_B,
          automated_runs: [],
          human_verdict: {
            result: 'pass',
            head_sha: SHA_B,
            summary: 'Verified on web.',
            review_surface: 'web_reviewed',
          },
        },
      ]),
    );

    openAdmin('/owner');

    const cardA = (await screen.findByText('Build A')).closest('.card') as HTMLElement;
    const cardB = screen.getByText('Build B').closest('.card') as HTMLElement;
    expect(cardA).not.toBeNull();
    expect(cardB).not.toBeNull();

    // Both sealed, both green
    expect(cardA.className).toContain('green');
    expect(cardB.className).toContain('green');

    const stamps = screen.getAllByTestId('struck-verdict-stamp');
    expect(stamps).toHaveLength(2);

    // Full reviewed SHA is exposed and selectable (text present) for each card.
    const shaA = within(cardA).getByTestId('sealed-reviewed-sha');
    const shaB = within(cardB).getByTestId('sealed-reviewed-sha');
    expect(shaA).toHaveTextContent(SHA_A);
    expect(shaB).toHaveTextContent(SHA_B);
    // They share prefix but are distinguishable by full value.
    expect(SHA_A.slice(0, 7)).toBe(SHA_B.slice(0, 7));
    expect(shaA.textContent).not.toBe(shaB.textContent);

    // Disclosure is keyboard-accessible (native details/summary).
    const disclosures = screen.getAllByTestId('sealed-reviewed-sha-disclosure');
    expect(disclosures).toHaveLength(2);
    disclosures.forEach((d) => {
      expect(d.tagName.toLowerCase()).toBe('details');
      const summary = d.querySelector('summary');
      expect(summary).not.toBeNull();
    });

    // Uses human verdict SHA, never current_head_sha (they're equal here but source is verdict).
    expect(shaA).toHaveTextContent(SHA_A);
    expect(shaB).toHaveTextContent(SHA_B);
  });

  it('exposes full reviewed SHA for certified-winner sealed path with shared-prefix disambiguation', async () => {
    mockFetch(
      makeState(
        {
          verdict: {
            winner_id: 'D-1:opt-2',
            rationale: 'Human certified the winner on the real headset.',
            head_sha: SHA_B,
            review_surface: 'web_reviewed',
            environment_tier: 'real_device',
          },
        },
        [
          {
            id: 'D-1:opt-1',
            label: 'Build A',
            proof_attached: false,
            current_head_sha: SHA_A,
            automated_runs: [],
            human_verdict: null,
          },
          {
            id: 'D-1:opt-2',
            label: 'Build B',
            proof_attached: false,
            current_head_sha: SHA_B,
            automated_runs: [],
            human_verdict: null,
          },
        ],
      ),
    );

    openAdmin('/owner');

    const cardB = (await screen.findByText('Build B')).closest('.card') as HTMLElement;
    expect(cardB).not.toBeNull();
    expect(cardB.className).toContain('green');

    // Only winner gets stamp
    const stamps = screen.getAllByTestId('struck-verdict-stamp');
    expect(stamps).toHaveLength(1);

    // Full certified verdict SHA exposed (not current_head_sha).
    const sha = within(cardB).getByTestId('sealed-reviewed-sha');
    expect(sha).toHaveTextContent(SHA_B);
    expect(sha).not.toHaveTextContent(SHA_A);
    expect(SHA_A.slice(0, 7)).toBe(SHA_B.slice(0, 7));

    const disclosure = within(cardB).getByTestId('sealed-reviewed-sha-disclosure');
    expect(disclosure.tagName.toLowerCase()).toBe('details');
    expect(disclosure.querySelector('summary')).not.toBeNull();

    // Loser remains neutral/unsealed
    const cardA = screen.getByText('Build A').closest('.card') as HTMLElement;
    expect(cardA.className).not.toContain('green');
    expect(within(cardA).queryByTestId('sealed-reviewed-sha')).toBeNull();
  });

  it('keeps unproven and stale cards neutral with no sealed stamp', async () => {
    mockFetch(
      makeState({ status: 'open', verdict: null, proof_attached: false, settle_unlocked: false }, [
        {
          id: 'D-1:opt-1',
          label: 'Build A',
          proof_attached: false, // unproven
          current_head_sha: SHA_A,
          automated_runs: [],
          human_verdict: null,
        },
        {
          id: 'D-1:opt-2',
          label: 'Build B',
          // stale: verdict pinned to different SHA than current
          proof_attached: false,
          current_head_sha: SHA_B,
          automated_runs: [],
          human_verdict: {
            result: 'pass',
            head_sha: SHA_A, // differs from current_head_sha SHA_B => stale/unproven
            summary: 'Old verdict.',
            review_surface: 'web_reviewed',
          },
        },
      ]),
    );

    openAdmin('/owner');

    const cardA = (await screen.findByText('Build A')).closest('.card') as HTMLElement;
    const cardB = screen.getByText('Build B').closest('.card') as HTMLElement;

    expect(cardA.className).not.toContain('green');
    expect(cardB.className).not.toContain('green');
    expect(screen.queryAllByTestId('struck-verdict-stamp')).toHaveLength(0);
    expect(screen.queryAllByTestId('sealed-reviewed-sha')).toHaveLength(0);
    expect(screen.queryAllByTestId('sealed-reviewed-sha-disclosure')).toHaveLength(0);
  });
});
