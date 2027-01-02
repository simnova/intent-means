import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// OAuth is configured and no local bootstrap exists, so the dogfood-only
// screens cannot load console state. The session decides which visitor opens them.
const demo = { project_id: 'prj_demo', name: 'Demo', role: 'owner' };
const other = { project_id: 'other', name: 'Other', role: 'worker' };

function mapResponse(id: string) {
  return json({
    project: { id },
    intent: {
      purpose: `Purpose of ${id}`,
      outcomes: [{ id: 'O1', observable: 'Visible outcome' }],
    },
    bounded_contexts: [
      {
        context_key: 'billing',
        name: 'Billing',
        watch_paths: [],
        owned_concepts: [],
        upstream_contexts: [],
        downstream_contexts: [],
      },
    ],
  });
}

function stubNoDogfood(
  session: unknown,
  projects = [demo],
  read: (id: string) => Response | Promise<Response> = mapResponse,
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/ui/session')) return json(session);
    if (url.includes('/api/dev/bootstrap')) return json({}, 404);
    const match = url.match(/^\/api\/ui\/admin\/projects\/([^/]+)\/console$/);
    if (match?.[1]) return read(match[1]);
    if (url.includes('/api/ui/admin/projects')) {
      return json({
        projects,
        pending_invites: [],
      });
    }
    return json({}, 404);
  });
}

const signedInSession = {
  authenticated: true,
  dogfood: false,
  oauth_configured: true,
  user: { login: 'octo', github_user_id: 1 },
};

const signedOutSession = {
  authenticated: false,
  dogfood: false,
  oauth_configured: true,
};

describe('unavailable dogfood screens with OAuth configured', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['/', '/closer'])(
    'on %s a signed-in user gets an Admin link for their projects, not another OAuth start',
    async (path) => {
      vi.stubGlobal('fetch', stubNoDogfood(signedInSession));
      openAdmin(path);

      const adminLink = await screen.findByTestId('admin-projects-link');
      expect(adminLink).toHaveAttribute('href', '/admin');
      expect(adminLink).toHaveTextContent('Open Admin');
      expect(screen.getByText(/You are signed in as octo/)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /sign in with github/i })).not.toBeInTheDocument();
    },
  );

  it.each([
    ['/', '/api/auth/github'],
    ['/closer?project=other', '/api/auth/github'],
    ['/map', '/api/auth/github?redirect=%2Fmap'],
    ['/map/?redirect=//example.org', '/api/auth/github?redirect=%2Fmap'],
  ])('on %s a signed-out user still gets the GitHub sign-in link', async (path, href) => {
    vi.stubGlobal('fetch', stubNoDogfood(signedOutSession));
    openAdmin(path);

    const signIn = await screen.findByRole('link', { name: /sign in with github/i });
    expect(signIn).toHaveAttribute('href', href);
    expect(screen.queryByTestId('admin-projects-link')).not.toBeInTheDocument();
  });

  it('returns to the requested membership after GitHub sign-in', async () => {
    vi.stubGlobal('fetch', stubNoDogfood(signedOutSession));
    openAdmin('/map/?project=team%26one%2Btwo&redirect=//example.org&extra=1#ignored');
    const signIn = await screen.findByRole<HTMLAnchorElement>('link', {
      name: /sign in with github/i,
    });
    const start = new URL(signIn.href);
    expect(start.pathname).toBe('/api/auth/github');
    expect([...start.searchParams]).toEqual([['redirect', '/map?project=team%26one%2Btwo']]);

    const team = { ...other, project_id: 'team&one+two' };
    vi.stubGlobal(
      'fetch',
      stubNoDogfood(signedInSession, [demo, team], (id) => mapResponse(decodeURIComponent(id))),
    );
    openAdmin(start.searchParams.get('redirect') ?? '/');
    expect(await screen.findByTestId('state-map-purpose')).toHaveTextContent(
      'Purpose of team&one+two',
    );
  });

  it('follows the authenticated link from / to the Admin project list', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', stubNoDogfood(signedInSession));
    openAdmin('/');

    await user.click(await screen.findByTestId('admin-projects-link'));

    expect(await screen.findByTestId('project-link-prj_demo')).toHaveTextContent('Demo');
    expect(screen.getByTestId('admin-user-login')).toHaveTextContent('octo');
    expect(screen.queryByTestId('admin-projects-link')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /sign in with github/i })).not.toBeInTheDocument();
  });

  it('opens the only membership with its purpose, outcomes and bounded contexts', async () => {
    vi.stubGlobal('fetch', stubNoDogfood(signedInSession));
    openAdmin('/map');
    expect(await screen.findByTestId('state-map-purpose')).toHaveTextContent('Purpose of prj_demo');
    expect(screen.getByTestId('state-map-outcomes')).toHaveTextContent('Visible outcome');
    expect(screen.getByTestId('bounded-contexts')).toHaveTextContent('Billing');
  });

  it('keeps Open Admin without memberships', async () => {
    vi.stubGlobal('fetch', stubNoDogfood(signedInSession, []));
    openAdmin('/map');
    expect(await screen.findByTestId('admin-projects-link')).toHaveAttribute('href', '/admin');
  });

  it('distinguishes same-named memberships and reads only the chosen project', async () => {
    const read = vi.fn(mapResponse);
    const first = { ...demo, project_id: 'demo+one' };
    vi.stubGlobal('fetch', stubNoDogfood(signedInSession, [first, demo, other], read));
    openAdmin('/map');
    expect(await screen.findByRole('link', { name: 'Demo (demo+one)' })).toHaveAttribute(
      'href',
      '/map?project=demo%2Bone',
    );
    const second = screen.getByRole('link', { name: 'Demo (prj_demo)' });
    expect(second).toHaveAttribute('href', '/map?project=prj_demo');
    expect(screen.getByRole('link', { name: 'Other' })).toHaveTextContent(/^Other$/);
    expect(read).not.toHaveBeenCalled();
    await userEvent.click(second);
    expect(await screen.findByTestId('state-map-purpose')).toHaveTextContent('Purpose of prj_demo');
    expect(new Set(read.mock.calls.map(([id]) => id))).toEqual(new Set(['prj_demo']));
  });

  it.each([
    '/map?project=other',
    '/engineer',
    '/engineer/handoff?pr=13',
    '/closer?repo=1230462619&pr=13',
    '/closer/confirm?repo=1230462619&pr=13',
    '/owner',
    '/owner/settle?decision=demo%2Bone',
  ])('preserves %s on retry after a failed session lookup', async (url) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({}, 503)),
    );
    openAdmin(url);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your session');
    expect(screen.getByRole('link', { name: 'Retry' })).toHaveAttribute('href', url);
    expect(screen.queryByTestId('bounded-contexts')).toBeNull();
  });

  it('retries a failed read without showing an empty charter', async () => {
    const read = vi.fn(mapResponse).mockReturnValueOnce(json({}, 503));
    vi.stubGlobal('fetch', stubNoDogfood(signedInSession, [demo], read));
    openAdmin('/map');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
    expect(screen.queryByTestId('bounded-contexts')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('state-map-purpose')).toHaveTextContent('Purpose of prj_demo');
  });

  it('ignores a delayed console after navigating to another project', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const read = vi.fn((id: string) => (id === 'prj_demo' ? pending : mapResponse(id)));
    vi.stubGlobal('fetch', stubNoDogfood(signedInSession, [demo, other], read));
    openAdmin('/map?project=prj_demo');
    await waitFor(() => expect(read).toHaveBeenCalledWith('prj_demo'));
    act(() => {
      window.history.pushState(null, '', '/map?project=other');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByTestId('state-map-purpose')).toHaveTextContent('Purpose of other');
    await act(async () => {
      finish(mapResponse('prj_demo'));
      await pending;
    });
    expect(screen.getByTestId('state-map-purpose')).toHaveTextContent('Purpose of other');
  });
});
