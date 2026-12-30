import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Same name, same role, different projects: only the project ID distinguishes
// the rows, so each full ID must be readable in its own row before acting.
const twinInvites = [
  {
    id: 'inv_alpha',
    project_id: 'prj_twin_alpha_6f4c2b9e',
    project_name: 'Twin Project',
    github_login: 'pat',
    github_user_id: 42,
    role: 'worker',
    invited_by: 'own_1',
    created_at: '2026-01-01T00:00:00Z',
    expires_at: '2026-01-15T00:00:00Z',
  },
  {
    id: 'inv_omega',
    project_id: 'prj_twin_omega_3d8e1a7c',
    project_name: 'Twin Project',
    github_login: 'pat',
    github_user_id: 42,
    role: 'worker',
    invited_by: 'own_9',
    created_at: '2026-01-02T00:00:00Z',
    expires_at: '2026-01-16T00:00:00Z',
  },
];

function installFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({
          authenticated: true,
          dogfood: false,
          oauth_configured: true,
          user: { login: 'pat', github_user_id: 42 },
        });
      }
      if (url.includes('/api/dev/bootstrap')) return json({}, 404);
      if (url.endsWith('/api/ui/admin/projects')) {
        return json({ projects: [], pending_invites: twinInvites });
      }
      return json({}, 404);
    }),
  );
}

describe('pending invite project IDs', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('shows each full project ID in its own row for same-name, same-role invites', async () => {
    installFetch();
    openAdmin('/admin');

    const rowAlpha = await screen.findByTestId('pending-invite-inv_alpha');
    const rowOmega = await screen.findByTestId('pending-invite-inv_omega');

    // The full ID is rendered, not a truncation of it.
    expect(within(rowAlpha).getByTestId('pending-invite-project-id-inv_alpha')).toHaveTextContent(
      'prj_twin_alpha_6f4c2b9e',
    );
    expect(within(rowOmega).getByTestId('pending-invite-project-id-inv_omega')).toHaveTextContent(
      'prj_twin_omega_3d8e1a7c',
    );

    // Each ID lands in the correct row, alongside the shared name.
    expect(within(rowAlpha).getByText('Twin Project')).toBeInTheDocument();
    expect(within(rowOmega).getByText('Twin Project')).toBeInTheDocument();
    expect(within(rowAlpha).queryByText('prj_twin_omega_3d8e1a7c')).not.toBeInTheDocument();
    expect(within(rowOmega).queryByText('prj_twin_alpha_6f4c2b9e')).not.toBeInTheDocument();

    // The decision buttons stay available while the IDs are on screen.
    expect(within(rowAlpha).getByTestId('accept-invite-inv_alpha')).toBeEnabled();
    expect(within(rowAlpha).getByTestId('decline-invite-inv_alpha')).toBeEnabled();
    expect(within(rowOmega).getByTestId('accept-invite-inv_omega')).toBeEnabled();
    expect(within(rowOmega).getByTestId('decline-invite-inv_omega')).toBeEnabled();
  });
});

const stylesPath = join(dirname(fileURLToPath(import.meta.url)), '../src/styles.css');
const css = readFileSync(stylesPath, 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^{}]*)\\}`).exec(css);
  expect(match, `styles.css should define a rule for ${selector}`).not.toBeNull();
  return match?.[1] ?? '';
}

describe('pending invite project ID styling', () => {
  it('marks the ID line as secondary text using existing tokens only', () => {
    const body = ruleBody('.pending-invite-project-id');
    expect(body).toMatch(/color:\s*var\(--fi-graphite\)/);
    expect(body).not.toMatch(/--fi-green|gradient|box-shadow|text-shadow|border|background/);
  });

  it('keeps long IDs wrapping instead of clipping on narrow viewports', () => {
    // The ID line is also .mono; that base class must allow breaking anywhere
    // so a full project ID never overflows or gets cut off.
    expect(ruleBody('.mono')).toMatch(/overflow-wrap:\s*anywhere/);
  });
});
