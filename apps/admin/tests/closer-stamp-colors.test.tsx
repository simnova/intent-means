import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const stylesCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../src/styles.css'),
  'utf8',
);

const PINNED_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

// The scoped rule that keeps stamps neutral inside non-green receipt cards
// under the sealed-receipt container (App.tsx sealed-receipt).
const NEUTRAL_STAMP_SELECTOR = '[data-testid="sealed-receipt"] .card:not(.green) .stamp';

function rootToken(name: string): string {
  const rootBody = /:root\s*\{([^}]*)\}/.exec(stylesCss)?.[1] ?? '';
  const value = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(rootBody)?.[1]?.trim();
  expect(value, `styles.css should define ${name} under :root`).toBeDefined();
  return value ?? '';
}

// jsdom keeps var() tokens verbatim in computed longhands, so a computed value
// resolves one-to-one to its :root token.
function resolveTokenValue(value: string): string {
  const token = /^var\((--[\w-]+)\)$/.exec(value.trim())?.[1];
  return token ? rootToken(token) : value.trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ruleBody(selector: string): string {
  // Anchor at a rule boundary so `.stamp` does not match the tail of the
  // scoped `[data-testid="sealed-receipt"] … .stamp` selector.
  const pattern = new RegExp(`(?:^|[}\\n])\\s*${escapeRegExp(selector)}\\s*\\{([^}]*)\\}`);
  const body = pattern.exec(stylesCss)?.[1] ?? '';
  expect(body, `styles.css should define a rule for ${selector}`).not.toBe('');
  return body;
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type FixtureReceipt = {
  id: string;
  result: 'pass' | 'fail' | 'partial';
  reviewSurface: 'web_reviewed' | 'headset_worn';
};

function receiptRow({ id, result, reviewSurface }: FixtureReceipt) {
  return {
    id,
    target_type: 'constraint',
    target_id: 'CON-CLIN-03',
    definition_sha256: 'def-3',
    github_repo_id: 1230462619,
    result,
    summary: `Stored ${result} summary`,
    review_surface: reviewSurface,
    environment_tier: 'real_surface_verdict',
    head_sha: PINNED_SHA,
    actor_id: 'cls_maya',
  };
}

let receipts: Array<Record<string, unknown>> = [];

function consoleState() {
  return {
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
        head_sha: PINNED_SHA,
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
            requires_review_surface: 'headset_worn',
            accepted_kinds: ['trace'],
            watch_paths: ['apps/ui-xr/'],
            definition_sha256: 'def-3',
          },
        ],
        changed_files: [],
      },
    ],
    decisions: [],
    receipts,
  };
}

function loadAdminStyles(): HTMLStyleElement {
  const style = document.createElement('style');
  style.setAttribute('data-test', 'admin-styles');
  style.textContent = stylesCss;
  document.head.appendChild(style);
  return style;
}

async function renderConfirmCard(): Promise<HTMLElement> {
  // Simulate arriving via the closer flow, where the reviewed SHA was pinned.
  sessionStorage.setItem('im-reviewed-sha:prj_openclinxr:1230462619:13', PINNED_SHA);
  openAdmin('/closer/confirm');
  return screen.findByTestId('receipt-CON-CLIN-03');
}

// The struck 3px double frame and the Signal Green ink live in the base rule;
// overrides may retune the ink, never the stamp structure itself.
function expectStruckStampFrame(): void {
  const stampBody = ruleBody('.stamp');
  expect(stampBody).toMatch(/border:\s*3px double var\(--fi-green\)/);
  expect(stampBody).toMatch(/color:\s*var\(--fi-green\)/);
  expect(stampBody).toMatch(/background:\s*var\(--fi-green-wash\)/);
}

function expectNeutralStampColors(stamp: Element): void {
  const computed = getComputedStyle(stamp);
  expect(resolveTokenValue(computed.color)).toBe(rootToken('--fi-carbon'));
  expect(resolveTokenValue(computed.backgroundColor)).toBe(rootToken('--fi-titanium'));
  expect(resolveTokenValue(computed.color)).not.toBe(rootToken('--fi-green'));
  expect(resolveTokenValue(computed.backgroundColor)).not.toBe(rootToken('--fi-green-wash'));
  // The scoped rule reaches this stamp. jsdom drops var() values out of the
  // `border` shorthand before computed styles resolve (see
  // automated-badge.test.tsx), so the border ink is guarded where it is
  // declared: the override retunes only the ink, never the frame.
  expect(stamp.matches(NEUTRAL_STAMP_SELECTOR)).toBe(true);
  const neutralBody = ruleBody(NEUTRAL_STAMP_SELECTOR);
  expect(neutralBody).toMatch(/border-color:\s*var\(--fi-carbon\)/);
  expect(neutralBody).toMatch(/color:\s*var\(--fi-carbon\)/);
  expect(neutralBody).toMatch(/background-color:\s*var\(--fi-titanium\)/);
  expect(neutralBody).not.toMatch(/--fi-green/);
  expectStruckStampFrame();
}

describe('closer receipt stamp colors follow the card green state', () => {
  let style: HTMLStyleElement | null = null;

  beforeEach(() => {
    receipts = [];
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
          return json(consoleState());
        }
        if (url.includes('/v1/')) {
          return json({ ok: true });
        }
        return json({}, 404);
      }),
    );
  });

  afterEach(() => {
    style?.remove();
    style = null;
  });

  it('keeps the stamp neutral beside the unmet-surface warning on a web pass for a headset constraint', async () => {
    receipts = [receiptRow({ id: 'EV-UNMET-1', result: 'pass', reviewSurface: 'web_reviewed' })];
    style = loadAdminStyles();

    const card = await renderConfirmCard();
    const stamp = await within(card).findByTestId('struck-verdict-stamp');

    expect(card).not.toHaveClass('green');
    expect(stamp).toHaveTextContent('WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN) · PASS');
    expect(card).toHaveTextContent(
      'This verdict does not meet the review surface the constraint requires.',
    );
    expect(card).toHaveTextContent('receipt EV-UNMET-1');
    expect(card).toHaveTextContent('result pass');
    expectNeutralStampColors(stamp);
  });

  it('keeps the stamp neutral for a matching fail receipt', async () => {
    receipts = [receiptRow({ id: 'EV-FAIL-1', result: 'fail', reviewSurface: 'headset_worn' })];
    style = loadAdminStyles();

    const card = await renderConfirmCard();
    const stamp = await within(card).findByTestId('struck-verdict-stamp');

    expect(card).not.toHaveClass('green');
    expect(card).toHaveTextContent('receipt EV-FAIL-1');
    expect(card).toHaveTextContent('result fail');
    expectNeutralStampColors(stamp);
  });

  it('keeps the stamp neutral for a matching partial receipt', async () => {
    receipts = [
      receiptRow({ id: 'EV-PARTIAL-1', result: 'partial', reviewSurface: 'headset_worn' }),
    ];
    style = loadAdminStyles();

    const card = await renderConfirmCard();
    const stamp = await within(card).findByTestId('struck-verdict-stamp');

    expect(card).not.toHaveClass('green');
    expect(card).toHaveTextContent('receipt EV-PARTIAL-1');
    expect(card).toHaveTextContent('result partial');
    expectNeutralStampColors(stamp);
  });

  it('keeps Signal Green and its wash only for the eligible current pass', async () => {
    receipts = [receiptRow({ id: 'EV-PASS-1', result: 'pass', reviewSurface: 'headset_worn' })];
    style = loadAdminStyles();

    const card = await renderConfirmCard();
    await waitFor(() => expect(card).toHaveClass('green'));
    const stamp = within(card).getByTestId('struck-verdict-stamp');

    expect(stamp).toHaveTextContent('SEALED · REAL-SURFACE PASS');
    expect(card).toHaveTextContent('receipt EV-PASS-1');
    expect(card).toHaveTextContent('result pass');

    const computed = getComputedStyle(stamp);
    expect(resolveTokenValue(computed.color)).toBe(rootToken('--fi-green'));
    // The neutral override must not reach into a green card.
    expect(stamp.matches(NEUTRAL_STAMP_SELECTOR)).toBe(false);
    // jsdom drops the green `border`/`background` shorthands before computed
    // styles resolve, so Signal Green and its wash are guarded at their source.
    expectStruckStampFrame();
  });
});
