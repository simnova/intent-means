import { parseApiResponse } from '@intentmeans/admin';
import { describe, expect, it } from 'vitest';

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected parseApiResponse to reject');
}

describe('parseApiResponse', () => {
  it('uses the message from a JSON error body', async () => {
    const response = new Response(JSON.stringify({ message: 'Project not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });

    const error = await captureError(parseApiResponse(response));
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Project not found');
  });

  it('falls back to trimmed text for a non-ok non-JSON body instead of throwing a SyntaxError', async () => {
    const response = new Response('  Service unavailable  ', {
      status: 503,
      headers: { 'content-type': 'text/plain' },
    });

    const error = await captureError(parseApiResponse(response));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SyntaxError);
    expect(error.message).toBe('Service unavailable');

    const second = await captureError(
      parseApiResponse(new Response('Bad Gateway', { status: 502 })),
    );
    expect(second.message).toBe('Bad Gateway');
  });

  it('falls back to HTTP status for an empty non-ok body', async () => {
    const response = new Response('', { status: 500 });

    const error = await captureError(parseApiResponse(response));
    expect(error.message).toBe('HTTP 500');
  });

  it('returns the parsed object for an ok JSON body', async () => {
    const payload = { authenticated: true, dogfood: false, oauth_configured: true };
    const response = new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    await expect(parseApiResponse(response)).resolves.toEqual(payload);
  });
});
