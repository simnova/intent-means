import { handleMcp } from '@intentmeans/engine';
import { getRuntime } from '../../../lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  try {
    const body = await request.json();
    const result = await handleMcp(await getRuntime(), body, request.headers);
    return Response.json(result.body, { status: result.status });
  } catch (error) {
    console.error('intentmeans mcp failed', error instanceof Error ? error.message : error);
    return Response.json({ error: 'UNAVAILABLE', message: 'runtime unavailable' }, { status: 503 });
  }
}
