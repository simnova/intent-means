import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const inviteId = 'inv/a b%c?d#e';
const encodedInviteId = 'inv%2Fa%20b%25c%3Fd%23e';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(decisionResponse: () => Response) {
  const fetchMock = vi.fn<typeof fetch>(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/ui/session')) {
      return json({
        authenticated: true,
        dogfood: false,
        oauth_configured: true,
        user: { login: 'owner', github_user_id: 1 },
      });
    }
    if (url.includes('/api/dev/bootstrap')) return new Response('', { status: 404 });
    if (url.endsWith('/api/ui/admin/projects') && (init?.method ?? 'GET') === 'GET') {
      return json({
        projects: [],
        pending_invites: [
          {
            id: inviteId,
            project_id: 'prj_1',
            project_name: 'Project One',
            github_login: 'alice',
            github_user_id: 7,
            role: 'worker',
            invited_by: 'own_1',
            created_at: '2026-01-01T00:00:00Z',
            expires_at: '2026-01-15T00:00:00Z',
          },
        ],
      });
    }
    if (url.includes('/api/ui/admin/invites/')) {
      return decisionResponse();
    }
    return new Response('', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const cases = [
  {
    action: 'accept',
    name: 'acceptAdminInvite',
    label: `ACCEPT Project One (worker, ${inviteId})`,
  },
  {
    action: 'decline',
    name: 'declineAdminInvite',
    label: `DECLINE Project One (worker, ${inviteId})`,
  },
] as const;

describe('invite decision API requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(cases)(
    '$name posts the once-encoded invite ID to the correct action',
    async ({ action, label }) => {
      const fetchMock = installFetch(() => new Response(null, { status: 204 }));
      const user = userEvent.setup();
      openAdmin('/admin');

      await user.click(await screen.findByRole('button', { name: label }));

      const calls = fetchMock.mock.calls.filter(([input, init]) => {
        const url = String(input);
        return url.includes('/api/ui/admin/invites/') && (init?.method ?? 'GET') === 'POST';
      });
      expect(calls).toHaveLength(1);
      const [url, init] = calls[0]!;
      expect(String(url)).toBe(`/api/ui/admin/invites/${encodedInviteId}/${action}`);
      expect(init?.method).toBe('POST');
      expect(init?.credentials).toBe('same-origin');
      expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
      expect(init?.body).toBe('{}');
    },
  );

  it.each(cases)('$name rejects a 403 without retry', async ({ label }) => {
    const fetchMock = installFetch(() => new Response(null, { status: 403 }));
    const user = userEvent.setup();
    openAdmin('/admin');

    await user.click(await screen.findByRole('button', { name: label }));

    expect(await screen.findByText('HTTP 403')).toBeInTheDocument();
    const calls = fetchMock.mock.calls.filter(([input, init]) => {
      const url = String(input);
      return url.includes('/api/ui/admin/invites/') && (init?.method ?? 'GET') === 'POST';
    });
    expect(calls).toHaveLength(1);
  });
});
