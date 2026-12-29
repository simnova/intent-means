import { POST } from '@intentmeans/api/routes/v1';
import type { Runtime } from '@intentmeans/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handleHttpTool: vi.fn(),
  getRuntime: vi.fn(),
}));

vi.mock('@intentmeans/engine', () => ({ handleHttpTool: mocks.handleHttpTool }));
vi.mock('../src/lib/runtime', () => ({ getRuntime: mocks.getRuntime }));

function postRequest(body?: string): Request {
  return new Request('http://localhost:3000/v1/context', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body }),
  });
}

function params(name = 'context'): { params: Promise<{ name: string }> } {
  return { params: Promise.resolve({ name }) };
}

describe('POST /v1/<tool> malformed JSON', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.handleHttpTool.mockReset();
    mocks.getRuntime.mockReset();
    mocks.getRuntime.mockResolvedValue({} as Runtime);
    mocks.handleHttpTool.mockResolvedValue({ status: 200, body: { ok: true } });
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('returns 400 for truncated JSON without calling the tool handler', async () => {
    const response = await POST(postRequest('{"paths":["apps/'), params());

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: 'VALIDATION_ERROR', message: 'Invalid JSON body' });
    expect(JSON.stringify(body)).not.toContain('paths');
    expect(mocks.handleHttpTool).not.toHaveBeenCalled();
    expect(mocks.getRuntime).not.toHaveBeenCalled();
  });

  it('passes empty and whitespace-only bodies to the handler as {}', async () => {
    for (const body of ['', '  \n\t ']) {
      mocks.handleHttpTool.mockClear();
      const response = await POST(postRequest(body), params());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(mocks.handleHttpTool).toHaveBeenCalledTimes(1);
      expect(mocks.handleHttpTool.mock.calls[0]?.[1]).toBe('context');
      expect(mocks.handleHttpTool.mock.calls[0]?.[2]).toEqual({});
    }
  });

  it('passes valid JSON through unchanged and preserves response headers', async () => {
    mocks.handleHttpTool.mockResolvedValueOnce({
      status: 200,
      body: { capsule: true },
      headers: { ETag: '"abc"', 'x-tool': 'context' },
    });
    const payload = { repo: 'owner/repo', paths: ['apps/api'] };

    const response = await POST(postRequest(JSON.stringify(payload)), params());

    expect(response.status).toBe(200);
    expect(response.headers.get('ETag')).toBe('"abc"');
    expect(response.headers.get('x-tool')).toBe('context');
    expect(await response.json()).toEqual({ capsule: true });
    expect(mocks.handleHttpTool.mock.calls[0]?.[2]).toEqual(payload);
  });

  it('preserves 304 responses from the handler', async () => {
    mocks.handleHttpTool.mockResolvedValueOnce({
      status: 304,
      body: null,
      headers: { ETag: '"abc"' },
    });

    const response = await POST(postRequest(JSON.stringify({ repo: 'owner/repo' })), params());

    expect(response.status).toBe(304);
    expect(response.headers.get('ETag')).toBe('"abc"');
    expect(await response.text()).toBe('');
  });

  it('still returns 503 when getting the runtime fails', async () => {
    mocks.getRuntime.mockRejectedValueOnce(new Error('boom'));

    const response = await POST(postRequest(JSON.stringify({ repo: 'owner/repo' })), params());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'UNAVAILABLE',
      message: 'runtime unavailable',
    });
    expect(mocks.handleHttpTool).not.toHaveBeenCalled();
  });

  it('still returns 503 when reading the body fails', async () => {
    const request = {
      text: async () => {
        throw new Error('read failed');
      },
      headers: new Headers(),
    } as unknown as Request;

    const response = await POST(request, params());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'UNAVAILABLE',
      message: 'runtime unavailable',
    });
    expect(mocks.handleHttpTool).not.toHaveBeenCalled();
    expect(mocks.getRuntime).not.toHaveBeenCalled();
  });
});
