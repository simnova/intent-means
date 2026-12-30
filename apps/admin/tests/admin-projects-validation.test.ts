import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAdminProjects } from '../src/api';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const validProject = { project_id: 'prj_1', name: 'Demo', role: 'owner' };
const validInvite = {
  id: 'inv_1',
  project_id: 'prj_1',
  project_name: 'Demo',
  github_login: 'octo',
  github_user_id: 1,
  role: 'admin',
  invited_by: 'own_1',
  created_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-01-15T00:00:00Z',
};

const STABLE_ERROR = 'Invalid admin projects response';

async function expectInvalid(body: unknown): Promise<void> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => jsonResponse(body)),
  );
  await expect(fetchAdminProjects()).rejects.toThrow(STABLE_ERROR);
}

describe('fetchAdminProjects response validation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns valid populated responses', async () => {
    const response = { projects: [validProject], pending_invites: [validInvite] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(response)),
    );

    await expect(fetchAdminProjects()).resolves.toEqual(response);
  });

  it('preserves valid empty lists', async () => {
    const response = { projects: [], pending_invites: [] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(response)),
    );

    await expect(fetchAdminProjects()).resolves.toEqual(response);
  });

  it('preserves normal HTTP errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: 'Nope' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );

    await expect(fetchAdminProjects()).rejects.toThrow('Nope');
  });

  it('rejects when projects is not an array', async () => {
    await expectInvalid({ projects: {}, pending_invites: [] });
  });

  it('rejects when pending_invites is not an array', async () => {
    await expectInvalid({ projects: [], pending_invites: null });
  });

  it('rejects when projects is missing', async () => {
    await expectInvalid({ pending_invites: [] });
  });

  it('rejects when pending_invites is missing', async () => {
    await expectInvalid({ projects: [] });
  });

  it('rejects a null project row', async () => {
    await expectInvalid({ projects: [null], pending_invites: [] });
  });

  it('rejects a project row with a missing project ID', async () => {
    await expectInvalid({
      projects: [{ name: 'Demo', role: 'owner' }],
      pending_invites: [],
    });
  });

  it('rejects a project row with a blank project ID', async () => {
    await expectInvalid({
      projects: [{ ...validProject, project_id: '   ' }],
      pending_invites: [],
    });
  });

  it('rejects a null pending invite row', async () => {
    await expectInvalid({ projects: [], pending_invites: [null] });
  });

  it('rejects a pending invite row with a missing action ID', async () => {
    const { id: _id, ...invite } = validInvite;
    await expectInvalid({ projects: [], pending_invites: [invite] });
  });

  it('rejects a pending invite row with a blank action ID', async () => {
    await expectInvalid({
      projects: [],
      pending_invites: [{ ...validInvite, id: '' }],
    });
  });

  it('rejects a non-object response', async () => {
    await expectInvalid([]);
  });

  it('rejects null response', async () => {
    await expectInvalid(null);
  });

  it('does not leak payload data in validation errors', async () => {
    const secret = 'SECRET_PROJECT_NAME';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ projects: [{ project_id: '', name: secret }], pending_invites: [] }),
      ),
    );

    const err = await fetchAdminProjects().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(STABLE_ERROR);
    expect((err as Error).message).not.toContain(secret);
    expect((err as Error).message).not.toContain('prj_');
  });
});
