import { handleHttpTool } from '@intentmeans/engine';
import { getRuntime } from '../../../lib/runtime';

export const runtime = 'nodejs';

export async function POST(
  request: Request,
  context: { params: Promise<{ name: string }> },
): Promise<Response> {
  try {
    const { name } = await context.params;
    const text = await request.text();
    let body: unknown = {};
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        return Response.json(
          { error: 'VALIDATION_ERROR', message: 'Invalid JSON body' },
          { status: 400 },
        );
      }
    }
    const result = await handleHttpTool(await getRuntime(), name, body, request.headers);
    if (result.status === 304) {
      return new Response(null, { status: 304, headers: result.headers });
    }
    return Response.json(result.body, { status: result.status, headers: result.headers });
  } catch (error) {
    console.error('intentmeans tool failed', error instanceof Error ? error.message : error);
    return Response.json({ error: 'UNAVAILABLE', message: 'runtime unavailable' }, { status: 503 });
  }
}
