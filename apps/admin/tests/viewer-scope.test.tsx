import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function setup(role = 'delegated_closer') {
  const projects = ['a', 'b', 'missing'].map((project_id) => ({
    project_id,
    name: project_id,
    role,
  }));
  let resolveRead!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    resolveRead = resolve;
  });
  let sawB = false;
  let waiting = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/ui/session'))
      return Response.json({
        authenticated: true,
        dogfood: false,
        oauth_configured: true,
        user: { login: 'self', github_user_id: 2 },
      });
    if (url.includes('/api/dev/bootstrap')) return Response.json({}, { status: 404 });
    if (url.endsWith('/admin/projects')) return Response.json({ projects, pending_invites: [] });
    const project_id = url.split('/').at(-2);
    if (url.endsWith('/members')) {
      if (project_id === 'b') sawB = true;
      if (project_id === 'a' && sawB) {
        waiting = true;
        return pending;
      }
      return Response.json({
        project_id,
        viewer_role: role,
        members: [],
        viewer_closer_scope:
          project_id === 'missing'
            ? null
            : { constraint_ids: [`C-${project_id}`], surfaces: [`surface-${project_id}`] },
      });
    }
    return Response.json({ project_id, tokens: [], invites: [] });
  });
  openAdmin('/admin/projects/a');
  return { resolveRead, isWaiting: () => waiting };
}

it('replaces scope on navigation and ignores a late response from a previous project', async () => {
  const { resolveRead, isWaiting } = setup();
  const select = (value: string) =>
    fireEvent.change(screen.getByTestId('project-switcher'), { target: { value } });
  await screen.findByText(/Constraints: C-a · Surfaces: surface-a/);
  select('b');
  await screen.findByText(/Constraints: C-b · Surfaces: surface-b/);
  expect(screen.queryByText(/C-a/)).toBeNull();
  select('a');
  await waitFor(() => expect(isWaiting()).toBe(true));
  expect(screen.queryByText(/C-b/)).toBeNull();
  window.history.back();
  await screen.findByText(/Constraints: C-b/);
  await act(async () =>
    resolveRead(
      Response.json({
        project_id: 'a',
        members: [],
        viewer_role: 'delegated_closer',
        viewer_closer_scope: { constraint_ids: ['late'], surfaces: [] },
      }),
    ),
  );
  expect(screen.queryByText(/Constraints: late/)).toBeNull();
  select('missing');
  await screen.findByText(/Scope unavailable/);
  expect(screen.queryByText(/C-b/)).toBeNull();
  expect(screen.getByTestId('owner-only-message')).toBeInTheDocument();
});

it.each(['worker', 'owner'])('hides scope for %s', async (role) => {
  setup(role);
  await screen.findByText(/Your role/);
  expect(screen.queryByText(/Constraints: C-a|Scope unavailable/)).toBeNull();
});
