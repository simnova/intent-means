import { screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

it.each([
  ['members', { project_id: 'other', members: [] }],
  ['tokens', { project_id: 'demo', tokens: [{ project_id: 'other', id: 'foreign' }] }],
  ['invites', { project_id: 'demo', invites: [null] }],
] as const)('rejects invalid %s in the project view', async (key, response) => {
  const routes: Record<string, unknown> = {
    '/api/ui/session': {
      authenticated: true,
      dogfood: false,
      oauth_configured: true,
      user: { login: 'owner', github_user_id: 1 },
    },
    '/api/ui/admin/projects': {
      projects: [{ project_id: 'demo', name: 'Demo', role: 'owner' }],
      pending_invites: [],
    },
    '/api/ui/admin/projects/demo/members': {
      project_id: 'demo',
      viewer_role: 'owner',
      members: [],
    },
    '/api/ui/admin/projects/demo/tokens': { project_id: 'demo', tokens: [] },
    '/api/ui/admin/projects/demo/invites': { project_id: 'demo', invites: [] },
    [`/api/ui/admin/projects/demo/${key}`]: response,
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const data = routes[String(input)];
    return Response.json(data ?? {}, { status: data ? 200 : 404 });
  });

  openAdmin('/admin/projects/demo');

  expect(await screen.findByText('Invalid project inventory response')).toBeInTheDocument();
});
