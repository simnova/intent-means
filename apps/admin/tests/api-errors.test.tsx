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

  it.each([
    [
      'a truncated application/json body with charset',
      new Response('{"message":"SENTINEL', {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }),
      'SENTINEL',
    ],
    [
      'a truncated application/problem+json body with charset',
      new Response('{"error":"SENTINEL', {
        status: 502,
        headers: { 'content-type': 'application/problem+json; charset=utf-8' },
      }),
      'SENTINEL',
    ],
  ])('falls back to status for %s and hides the sentinel', async (_name, response, sentinel) => {
    openWithSessionResponse(response);
    expect(await screen.findByText(`HTTP ${response.status}`)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(sentinel))).not.toBeInTheDocument();
  });
});

describe('what the admin app shows when the session response is malformed', () => {
  it.each([
    ['an empty 200 body', new Response('', { status: 200 })],
    ['an empty JSON object', new Response('{}', { status: 200 })],
    [
      'a 200 HTML page',
      new Response('<!doctype html><html><body>ok</body></html>', { status: 200, headers: html }),
    ],
    ['JSON null', new Response('null', { status: 200 })],
    ['a JSON array', new Response('[]', { status: 200 })],
    ['missing flags', new Response('{"authenticated":true}', { status: 200 })],
    [
      'string booleans',
      new Response('{"authenticated":"true","dogfood":false,"oauth_configured":false}', {
        status: 200,
      }),
    ],
  ])('shows a session error for %s', async (_name, response) => {
    openWithSessionResponse(response);
    expect(await screen.findByText('Invalid session response')).toBeInTheDocument();
  });

  it.each([
    null,
    [],
    { github_user_id: 1 },
    { login: 'PRIVATE' },
    { login: ' ', github_user_id: 1 },
    { login: 42, github_user_id: 1 },
    { login: 'PRIVATE', github_user_id: '1' },
  ])('rejects malformed session user %j', async (user) => {
    openWithSessionResponse(
      Response.json({ authenticated: true, dogfood: false, oauth_configured: true, user }),
    );
    expect(await screen.findByText('Invalid session response')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('PRIVATE');
  });

  it('never echoes session payload data', async () => {
    openWithSessionResponse(
      new Response(
        '{"authenticated":"yes","dogfood":false,"oauth_configured":false,"secret":"TOPSECRET"}',
        { status: 200 },
      ),
    );
    expect(await screen.findByText('Invalid session response')).toBeInTheDocument();
    expect(screen.queryByText(/TOPSECRET/)).not.toBeInTheDocument();
    expect(screen.queryByText(/yes/)).not.toBeInTheDocument();
  });

  it('keeps a valid anonymous session response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return new Response(
            JSON.stringify({ authenticated: false, dogfood: false, oauth_configured: true }),
            { status: 200 },
          );
        }
        if (url.includes('/api/dev/bootstrap')) {
          return new Response('', { status: 404 });
        }
        return new Response('', { status: 404 });
      }),
    );
    openAdmin('/');
    expect(await screen.findByText('GitHub OAuth required')).toBeInTheDocument();
  });

  it('keeps a valid signed-in session response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ui/session')) {
          return new Response(
            JSON.stringify({
              authenticated: true,
              dogfood: false,
              oauth_configured: true,
              user: { login: 'octo', github_user_id: 1 },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/dev/bootstrap')) {
          return new Response('', { status: 404 });
        }
        return new Response('', { status: 404 });
      }),
    );
    openAdmin('/');
    expect(await screen.findByText('Signed in as octo')).toBeInTheDocument();
  });
});

it.each([
  { projects: {}, pending_invites: [] },
  { projects: [{ project_id: ' ', name: 'PRIVATE' }], pending_invites: [] },
  { projects: [], pending_invites: null },
  { projects: [], pending_invites: [{ id: '', project_id: 'PRIVATE' }] },
  { projects: [], pending_invites: [{ id: 'PRIVATE' }] },
])('rejects malformed admin projects %j', async (body) => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/session'))
      return Response.json({
        authenticated: true,
        dogfood: false,
        oauth_configured: true,
        user: { login: 'owner', github_user_id: 1 },
      });
    if (String(input).endsWith('/projects')) return Response.json(body);
    return new Response(null, { status: 404 });
  });
  openAdmin('/admin');
  expect(await screen.findByText('Invalid admin projects response')).toBeInTheDocument();
  expect(document.body.textContent).not.toContain('PRIVATE');
});
