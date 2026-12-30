import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchConsole } from '../src/api.js';

const validConsole = {
  project: { id: 'prj_test', name: 'Test' },
  viewer: { principal_id: 'u1', role: 'worker', closer_scope: null },
  intent: { purpose: 'p', constraints: [] },
  locked_constraints: [],
  personas: [],
  pull_requests: [],
  decisions: [],
  receipts: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubFetch(response: Response): void {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
}

async function expectInvalidConsole(response: Response): Promise<void> {
  stubFetch(response);
  const error = await fetchConsole('tok').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe('Invalid console response');
}

describe('fetchConsole response validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a valid console state', async () => {
    stubFetch(jsonResponse(validConsole));
    await expect(fetchConsole('tok')).resolves.toEqual(validConsole);
  });

  it('rejects an empty 200 body', async () => {
    await expectInvalidConsole(new Response('', { status: 200 }));
  });

  it('rejects invalid JSON that parses as empty state', async () => {
    await expectInvalidConsole(new Response('<!doctype html><html>ok</html>', { status: 200 }));
  });

  it('rejects null', async () => {
    await expectInvalidConsole(jsonResponse(null));
  });

  it('rejects an array', async () => {
    await expectInvalidConsole(jsonResponse([{ project: { id: 'x' }, intent: {} }]));
  });

  it('rejects when project is missing', async () => {
    await expectInvalidConsole(jsonResponse({ intent: { purpose: 'p' } }));
  });

  it('rejects when project.id is blank', async () => {
    await expectInvalidConsole(
      jsonResponse({ project: { id: '   ', name: 'Test' }, intent: { purpose: 'p' } }),
    );
  });

  it('rejects when project.id is missing', async () => {
    await expectInvalidConsole(
      jsonResponse({ project: { name: 'Test' }, intent: { purpose: 'p' } }),
    );
  });

  it('rejects when intent is missing', async () => {
    await expectInvalidConsole(jsonResponse({ project: { id: 'prj_test', name: 'Test' } }));
  });

  it('rejects when intent is not an object', async () => {
    await expectInvalidConsole(
      jsonResponse({ project: { id: 'prj_test', name: 'Test' }, intent: [] }),
    );
  });

  it('rejects without echoing payload secrets', async () => {
    const sentinel = 'SENTINEL_SECRET_SHOULD_NOT_LEAK';
    stubFetch(
      jsonResponse({
        project: { id: '', name: sentinel },
        intent: { purpose: sentinel },
        secret: sentinel,
      }),
    );
    const error = await fetchConsole('tok').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Invalid console response');
    expect((error as Error).message).not.toContain(sentinel);
  });

  it('preserves non-2xx error handling', async () => {
    stubFetch(jsonResponse({ message: 'Nope' }, 500));
    const error = await fetchConsole('tok').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Nope');
  });
});
