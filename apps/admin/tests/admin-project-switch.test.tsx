import { AdminProjectPage } from '@intentmeans/admin';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const session = {
  authenticated: true,
  oauth_configured: true,
  user: { login: 'owner', github_user_id: 1 },
};

function member(project_id: string, principal_id: string, github_login: string) {
  return {
    principal_id,
    project_id,
    role: 'owner',
    github_user_id: 1,
    github_login,
    frozen_at: null,
    revoked_at: null,
    status: 'active',
  };
}

function token(project_id: string, id: string, principal_id: string) {
  return {
    id,
    project_id,
    principal_id,
    principal_role: 'owner',
    github_login: principal_id,
    github_user_id: 1,
    issued_by: null,
    expires_at: '2027-01-01T00:00:00Z',
    revoked_at: null,
    status: 'active',
  };
}

function invite(project_id: string, id: string, github_login: string) {
  return {
    id,
    project_id,
    github_login,
    github_user_id: 2,
    role: 'worker',
    closer_scope: null,
    invited_by: 'own_1',
    created_at: '2026-01-01T00:00:00Z',
    expires_at: '2026-01-15T00:00:00Z',
    accepted_at: null,
    accepted_principal_id: null,
    revoked_at: null,
    status: 'pending',
  };
}

type ProjectData = {
  viewer_role: string;
  members: ReturnType<typeof member>[];
  tokens: ReturnType<typeof token>[];
  invites: ReturnType<typeof invite>[];
  membersError?: string;
  tokensError?: string;
  invitesError?: string;
};

type Overrides = {
  members?: (projectId: string) => Promise<Response>;
  issue?: (projectId: string) => Promise<Response>;
};

function makeFetch(data: Record<string, ProjectData>, overrides: Overrides = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.endsWith('/api/ui/admin/projects') && method === 'GET') {
      return json({
        projects: [
          { project_id: 'prj_a', name: 'Project A', role: 'owner' },
          { project_id: 'prj_b', name: 'Project B', role: 'owner' },
        ],
        pending_invites: [],
      });
    }

    const match = url.match(/\/projects\/([^/]+)\/(members|tokens|invites)(?:\/([^/]+))?/);
    if (!match) return json({}, 404);
    const projectId = decodeURIComponent(match[1] ?? '');
    const resource = match[2];
    const entry = data[projectId];
    if (!entry) return json({ message: 'unknown project' }, 404);

    if (resource === 'members' && method === 'GET') {
      if (overrides.members) return overrides.members(projectId);
      if (entry.membersError) return json({ message: entry.membersError }, 500);
      return json({
        project_id: projectId,
        viewer_role: entry.viewer_role,
        members: entry.members,
      });
    }
    if (resource === 'tokens' && method === 'GET') {
      if (entry.tokensError) return json({ message: entry.tokensError }, 403);
      return json({ project_id: projectId, viewer_role: entry.viewer_role, tokens: entry.tokens });
    }
    if (resource === 'tokens' && method === 'POST') {
      if (overrides.issue) return overrides.issue(projectId);
      return json({
        token: `TOKEN_FOR_${projectId}`,
        token_record: token(projectId, 'tok_new', 'own_1'),
        warning: 'This token is shown only once. Copy it now.',
      });
    }
    if (resource === 'tokens' && method === 'DELETE') {
      return json({});
    }
    if (resource === 'members' && method === 'DELETE') {
      return json({});
    }
    if (resource === 'invites' && method === 'GET') {
      if (entry.invitesError) return json({ message: entry.invitesError }, 403);
      return json({ project_id: projectId, invites: entry.invites });
    }
    if (resource === 'invites' && method === 'POST') {
      return json({ invite: invite(projectId, 'inv_new', 'new_invitee') }, 201);
    }
    if (resource === 'invites' && method === 'DELETE') {
      return json({});
    }
    return json({}, 404);
  });
}

function NavHelper() {
  const navigate = useNavigate();
  return (
    <div>
      <button
        type="button"
        data-testid="go-prj-a"
        onClick={() => navigate('/admin/projects/prj_a')}
      >
        go A
      </button>
      <button
        type="button"
        data-testid="go-prj-b"
        onClick={() => navigate('/admin/projects/prj_b')}
      >
        go B
      </button>
    </div>
  );
}

function renderProject(projectId = 'prj_a') {
  return render(
    <MemoryRouter initialEntries={[`/admin/projects/${projectId}`]}>
      <NavHelper />
      <Routes>
        <Route path="/admin/projects/:projectId" element={<AdminProjectPage session={session} />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function expectMemberShown(githubLogin: string) {
  await waitFor(() => {
    expect(screen.getByTestId('members-table')).toHaveTextContent(githubLogin);
  });
}

const projectA: ProjectData = {
  viewer_role: 'owner',
  members: [member('prj_a', 'own_a', 'alice_a')],
  tokens: [token('prj_a', 'tok_a', 'own_a')],
  invites: [invite('prj_a', 'inv_a', 'invitee_a')],
};

const projectB: ProjectData = {
  viewer_role: 'owner',
  members: [member('prj_b', 'own_b', 'bob_b')],
  tokens: [token('prj_b', 'tok_b', 'own_b')],
  invites: [invite('prj_b', 'inv_b', 'invitee_b')],
};

describe('AdminProjectPage project switching', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('immediately removes A token, members, tokens, invites, role and form input on switch to B', async () => {
    const user = userEvent.setup();
    const membersB = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      makeFetch(
        { prj_a: projectA, prj_b: projectB },
        {
          members: (pid) =>
            pid === 'prj_b'
              ? membersB.promise
              : Promise.resolve(
                  json({ project_id: pid, viewer_role: 'owner', members: projectA.members }),
                ),
        },
      ),
    );

    renderProject('prj_a');

    await expectMemberShown('alice_a');
    expect(screen.getByTestId('tokens-table')).toHaveTextContent('tok_a');
    expect(screen.getByTestId('invites-table')).toHaveTextContent('inv_a');

    await user.selectOptions(screen.getByTestId('issue-token-principal'), 'own_a');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('TOKEN_FOR_prj_a');

    await user.type(screen.getByTestId('invite-login'), 'half-filled');

    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_b');

    // B heading is up but B members have not loaded yet: nothing from A may show.
    expect(screen.getByRole('heading', { name: 'Project prj_b' })).toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    expect(screen.queryByText(/TOKEN_FOR_prj_a/)).not.toBeInTheDocument();
    expect(screen.queryByText(/alice_a/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Your role:/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-project-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('issue-token-submit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invite-login')).not.toBeInTheDocument();
    expect(screen.getByTestId('members-table')).not.toHaveTextContent('alice_a');
    expect(screen.getByTestId('tokens-table')).not.toHaveTextContent('tok_a');
    expect(screen.getByTestId('invites-table')).not.toHaveTextContent('inv_a');

    await act(async () => {
      membersB.resolve(
        json({ project_id: 'prj_b', viewer_role: 'owner', members: projectB.members }),
      );
    });

    await expectMemberShown('bob_b');
    expect(screen.getByTestId('tokens-table')).toHaveTextContent('tok_b');
    expect(screen.getByTestId('tokens-table')).not.toHaveTextContent('tok_a');
    expect(screen.getByTestId('invites-table')).toHaveTextContent('inv_b');
    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    // Form state reset: the half-filled A invite login is gone.
    expect(screen.getByTestId('invite-login')).toHaveValue('');
  });

  it("shows only B's error and no A data or owner controls when B load fails", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      makeFetch({
        prj_a: projectA,
        prj_b: { ...projectB, membersError: 'Project B is unavailable' },
      }),
    );

    renderProject('prj_a');
    await expectMemberShown('alice_a');

    await user.selectOptions(screen.getByTestId('issue-token-principal'), 'own_a');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(await screen.findByTestId('issued-token-value')).toBeInTheDocument();

    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_b');

    expect(await screen.findByTestId('admin-project-error')).toHaveTextContent(
      'Project B is unavailable',
    );
    expect(screen.getByRole('heading', { name: 'Project prj_b' })).toBeInTheDocument();
    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    expect(screen.queryByText(/alice_a/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Your role:/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('issue-token-submit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('invite-login')).not.toBeInTheDocument();
    expect(screen.getByTestId('members-table')).not.toHaveTextContent('alice_a');
    expect(screen.getByTestId('tokens-table')).not.toHaveTextContent('tok_a');
    expect(screen.getByTestId('invites-table')).not.toHaveTextContent('inv_a');
    expect(screen.queryAllByRole('button', { name: 'REVOKE' })).toHaveLength(0);
  });

  it('never shows a late A load on B', async () => {
    const user = userEvent.setup();
    const membersA = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      makeFetch(
        { prj_a: projectA, prj_b: projectB },
        {
          members: (pid) =>
            pid === 'prj_a'
              ? membersA.promise
              : Promise.resolve(
                  json({ project_id: pid, viewer_role: 'owner', members: projectB.members }),
                ),
        },
      ),
    );

    renderProject('prj_a');
    expect(screen.getByRole('heading', { name: 'Project prj_a' })).toBeInTheDocument();

    // Switch to B before A's members ever resolve, then let B load fully.
    await user.click(screen.getByTestId('go-prj-b'));
    await expectMemberShown('bob_b');

    await act(async () => {
      membersA.resolve(
        json({ project_id: 'prj_a', viewer_role: 'owner', members: projectA.members }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId('members-table')).toHaveTextContent('bob_b');
    expect(screen.getByTestId('members-table')).not.toHaveTextContent('alice_a');
    expect(screen.queryByText(/alice_a/)).not.toBeInTheDocument();
    expect(screen.getByTestId('tokens-table')).toHaveTextContent('tok_b');
    expect(screen.getByTestId('tokens-table')).not.toHaveTextContent('tok_a');
  });

  it('never shows a late A token-issue response on B', async () => {
    const user = userEvent.setup();
    const issueA = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      makeFetch(
        { prj_a: projectA, prj_b: projectB },
        {
          issue: (pid) =>
            pid === 'prj_a'
              ? issueA.promise
              : Promise.resolve(
                  json({
                    token: 'TOKEN_FOR_prj_b',
                    token_record: token(pid, 'tok_b_new', 'own_b'),
                    warning: 'shown only once',
                  }),
                ),
        },
      ),
    );

    renderProject('prj_a');
    await expectMemberShown('alice_a');

    await user.selectOptions(screen.getByTestId('issue-token-principal'), 'own_a');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();

    // Switch while A's issue request is still in flight; B loads fully.
    await user.selectOptions(screen.getByTestId('project-switcher'), 'prj_b');
    await expectMemberShown('bob_b');

    await act(async () => {
      issueA.resolve(
        json({
          token: 'TOKEN_A_LATE',
          token_record: token('prj_a', 'tok_a_new', 'own_a'),
          warning: 'shown only once',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId('members-table')).toHaveTextContent('bob_b');
    expect(screen.queryByTestId('issued-token-panel')).not.toBeInTheDocument();
    expect(screen.queryByText(/TOKEN_A_LATE/)).not.toBeInTheDocument();
  });

  it('keeps the issued token visible through a reload within the same project', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', makeFetch({ prj_a: projectA }));

    renderProject('prj_a');
    await expectMemberShown('alice_a');

    await user.selectOptions(screen.getByTestId('issue-token-principal'), 'own_a');
    await user.click(screen.getByTestId('issue-token-submit'));
    expect(await screen.findByTestId('issued-token-value')).toHaveTextContent('TOKEN_FOR_prj_a');

    // Revoking triggers a reload of the same project; the one-time token stays.
    await user.click(screen.getByTestId('revoke-token-tok_a'));

    await waitFor(() => {
      expect(screen.getByTestId('issued-token-value')).toHaveTextContent('TOKEN_FOR_prj_a');
    });
    expect(screen.getByTestId('issued-token-panel')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Project prj_a' })).toBeInTheDocument();
  });
});
