import { handleMcp, handleMcpGet } from '@intentmeans/engine';
import { getRuntime } from '../../../lib/runtime';

export const runtime = 'nodejs';

function mcpResponse(result: { status: number; body: unknown; headers?: Record<string, string> }) {
  const headers = new Headers(result.headers);
  if (result.body === '' || result.body === null || result.body === undefined) {
    return new Response(null, { status: result.status, headers });
  }
  if (typeof result.body === 'string') {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'text/plain; charset=utf-8');
    }
    return new Response(result.body, { status: result.status, headers });
  }
  return Response.json(result.body, { status: result.status, headers });
}

export async function GET(request: Request): Promise<Response> {
  return mcpResponse(handleMcpGet(request.headers, '/api/mcp'));
}

export async function POST(request: Request): Promise<Response> {
  try {
    const body = await request.json();
    const result = await handleMcp(await getRuntime(), body, request.headers);
    return mcpResponse(result);
  } catch (error) {
    console.error('intentmeans mcp failed', error instanceof Error ? error.message : error);
    return Response.json({ error: 'UNAVAILABLE', message: 'runtime unavailable' }, { status: 503 });
  }
}

export async function OPTIONS(): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-headers':
        'authorization, content-type, mcp-session-id, mcp-protocol-version',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    },
  });
}
