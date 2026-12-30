import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const stylesCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../src/styles.css'),
  'utf8',
);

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
  receipts: [
    {
      id: 'ev_1',
      target_type: 'constraint',
      target_id: 'CON-CLIN-03',
      definition_sha256: 'def-3',
      github_repo_id: 1230462619,
      result: 'pass',
      summary: 'Automated check recorded',
      review_surface: 'automated',
      head_sha: '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      actor_id: 'agent_runner',
    },
  ],
};

function loadAdminStyles(): HTMLStyleElement {
  const style = document.createElement('style');
  style.setAttribute('data-test', 'admin-styles');
  style.textContent = stylesCss;
  document.head.appendChild(style);
  return style;
}

describe('ReviewSurfaceBadge (automated)', () => {
  let style: HTMLStyleElement | null = null;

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
          return json(confirmConsoleState);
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

  it('renders AUTOMATED · UNSEALED with a visible dashed border and transparent background', async () => {
    style = loadAdminStyles();
    openAdmin('/closer/confirm');

    const badge = await screen.findByTestId('review-surface-automated');
    expect(badge).toHaveTextContent('AUTOMATED · UNSEALED');

    const computed = getComputedStyle(badge);

    // Shared base rule (.review-surface-badge) supplies the visible border;
    // the automated modifier must keep it dashed (never solid) and unfilled.
    expect(computed.borderTopStyle).toBe('dashed');
    expect(computed.borderRightStyle).toBe('dashed');
    expect(computed.borderBottomStyle).toBe('dashed');
    expect(computed.borderLeftStyle).toBe('dashed');
    for (const width of [
      computed.borderTopWidth,
      computed.borderRightWidth,
      computed.borderBottomWidth,
      computed.borderLeftWidth,
    ]) {
      expect(width).not.toBe('0px');
      expect(width).not.toBe('0');
    }

    // Transparent / unfilled: a filled base background would fail this.
    expect(['rgba(0, 0, 0, 0)', 'transparent']).toContain(computed.backgroundColor);
    // Guard the shared base rule itself (a var()-based fill can be dropped by
    // jsdom before computed styles resolve, masking the regression).
    const baseRule = stylesCss.match(/\.review-surface-badge\s*\{([^}]*)\}/);
    expect(baseRule?.[1]).not.toMatch(/\bbackground(?:-color)?\s*:/);
  });
});
