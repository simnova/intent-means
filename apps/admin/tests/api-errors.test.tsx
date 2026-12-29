import { App } from '@intentmeans/admin';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

function openWithSessionResponse(response: Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
  render(
    <MemoryRouter initialEntries={['/']}>
      <App />
    </MemoryRouter>,
  );
}

const html = { 'content-type': 'text/html; charset=utf-8' };
const plain = { 'content-type': 'text/plain' };

describe('what the admin app shows when the API answers with an error', () => {
  it.each([
    [
      'the message from a JSON error',
      new Response('{"message":"Project not found"}', { status: 404 }),
      'Project not found',
    ],
    [
      'a short plain-text error',
      new Response('  Service unavailable  ', { status: 503, headers: plain }),
      'Service unavailable',
    ],
    ['the status for an empty error', new Response('', { status: 500 }), 'HTTP 500'],
    [
      'the status for a JSON error without a message',
      new Response('{"error":"internal_detail"}', { status: 500 }),
      'HTTP 500',
    ],
    [
      'the status for an HTML error page',
      new Response('<!doctype html><title>Bad gateway</title>', { status: 502, headers: html }),
      'HTTP 502',
    ],
    [
      'the status for HTML sent as plain text',
      new Response('<html><body>Bad gateway</body></html>', { status: 502, headers: plain }),
      'HTTP 502',
    ],
    [
      'the status for a very long plain-text error',
      new Response('stack line '.repeat(100), { status: 500, headers: plain }),
      'HTTP 500',
    ],
  ])('shows %s', async (_name, response, shown) => {
    openWithSessionResponse(response);
    expect(await screen.findByText(shown)).toBeInTheDocument();
  });
});
