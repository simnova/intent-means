import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchProjectInvites, fetchProjectMembers, fetchProjectTokens } from '../src/api.js';

type InventoryCase = {
  name: string;
  call: (projectId: string) => Promise<unknown>;
  collectionKey: 'members' | 'tokens' | 'invites';
  validRow: Record<string, unknown>;
};

const cases: InventoryCase[] = [
  {
    name: 'fetchProjectMembers',
    call: fetchProjectMembers,
    collectionKey: 'members',
    validRow: {
      principal_id: 'p1',
      project_id: 'prj_a',
      role: 'owner',
      github_user_id: 1,
      github_login: 'octo',
      frozen_at: null,
      revoked_at: null,
      status: 'active',
    },
  },
  {
    name: 'fetchProjectTokens',
    call: fetchProjectTokens,
    collectionKey: 'tokens',
    validRow: {
      id: 'tok_1',
      project_id: 'prj_a',
      principal_id: 'p1',
      principal_role: 'owner',
      github_login: 'octo',
      github_user_id: 1,
      issued_by: 'p1',
      expires_at: '2026-02-01T00:00:00Z',
      revoked_at: null,
      status: 'active',
    },
  },
  {
    name: 'fetchProjectInvites',
    call: fetchProjectInvites,
    collectionKey: 'invites',
    validRow: {
      id: 'inv_1',
      project_id: 'prj_a',
      github_login: 'octo',
      github_user_id: 1,
      role: 'engineer',
      closer_scope: null,
      invited_by: 'p1',
      created_at: '2026-01-01T00:00:00Z',
      expires_at: '2026-01-15T00:00:00Z',
      accepted_at: null,
      accepted_principal_id: null,
      revoked_at: null,
      status: 'pending',
    },
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mockJson(body: unknown, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => jsonResponse(body, status)),
  );
}

const SAFE_ERROR = 'Invalid project inventory response';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(cases)('$name inventory scope guard', ({ call, collectionKey, validRow }) => {
  it('preserves a valid empty response', async () => {
    const body = { project_id: 'prj_a', viewer_role: 'owner', [collectionKey]: [] };
    mockJson(body);
    await expect(call('prj_a')).resolves.toEqual(body);
  });

  it('preserves a valid populated response', async () => {
    const body = {
      project_id: 'prj_a',
      viewer_role: 'owner',
      [collectionKey]: [validRow],
    };
    mockJson(body);
    await expect(call('prj_a')).resolves.toEqual(body);
  });

  it('rejects an envelope with a missing project_id', async () => {
    mockJson({ viewer_role: 'owner', [collectionKey]: [] });
    await expect(call('prj_a')).rejects.toThrow(SAFE_ERROR);
  });

  it('rejects an envelope project_id that does not match the request', async () => {
    mockJson({ project_id: 'prj_OTHER', viewer_role: 'owner', [collectionKey]: [] });
    const error = await call('prj_a').then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(SAFE_ERROR);
    expect((error as Error).message).not.toContain('prj_OTHER');
    expect((error as Error).message).not.toContain('prj_a');
  });

  it('rejects a row with a missing project_id', async () => {
    const { project_id: _omit, ...rowWithoutId } = validRow;
    mockJson({ project_id: 'prj_a', viewer_role: 'owner', [collectionKey]: [rowWithoutId] });
    await expect(call('prj_a')).rejects.toThrow(SAFE_ERROR);
  });

  it('rejects a mixed-project row', async () => {
    const mixed = { ...validRow, project_id: 'prj_B' };
    mockJson({ project_id: 'prj_a', viewer_role: 'owner', [collectionKey]: [validRow, mixed] });
    const error = await call('prj_a').then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(SAFE_ERROR);
    expect((error as Error).message).not.toContain('prj_B');
  });

  it('rejects a malformed collection that is not an array', async () => {
    mockJson({ project_id: 'prj_a', viewer_role: 'owner', [collectionKey]: {} });
    await expect(call('prj_a')).rejects.toThrow(SAFE_ERROR);
  });

  it('rejects a missing collection', async () => {
    mockJson({ project_id: 'prj_a', viewer_role: 'owner' });
    await expect(call('prj_a')).rejects.toThrow(SAFE_ERROR);
  });

  it('rejects a malformed non-object envelope', async () => {
    mockJson([validRow]);
    await expect(call('prj_a')).rejects.toThrow(SAFE_ERROR);
  });

  it('rejects a malformed row entry', async () => {
    mockJson({ project_id: 'prj_a', viewer_role: 'owner', [collectionKey]: [null] });
    await expect(call('prj_a')).rejects.toThrow(SAFE_ERROR);
  });

  it('preserves existing HTTP errors', async () => {
    mockJson({ message: 'Forbidden' }, 403);
    await expect(call('prj_a')).rejects.toThrow('Forbidden');
  });
});
