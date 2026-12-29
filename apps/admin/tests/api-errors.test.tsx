import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function openWithSessionResponse(response: Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
  openAdmin('/');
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

  it.each([
    ['JSON null message', '{"message":null}', 'null'],
    ['JSON object message', '{"message":{"detail":"boom"}}', '[object Object]'],
    ['JSON markup message', '{"message":"<b>boom</b>"}', '<b>boom</b>'],
    ['JSON whitespace message', '{"message":"   "}', ''],
    ['201-character JSON message', JSON.stringify({ message: 'b'.repeat(201) }), 'b'.repeat(201)],
  ])(
    'falls back to status for %s and hides the rejected content',
    async (_name, body, rejected) => {
      openWithSessionResponse(new Response(body, { status: 500 }));
      expect(await screen.findByText('HTTP 500')).toBeInTheDocument();
      if (rejected) {
        expect(screen.queryByText(rejected)).not.toBeInTheDocument();
      }
    },
  );

  it('shows a 200-character JSON message', async () => {
    const message = 'a'.repeat(200);
    openWithSessionResponse(new Response(JSON.stringify({ message }), { status: 500 }));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });
});
