import { handleWebhook } from '@intentmeans/engine';
import { isIntentMeansError } from '@intentmeans/kernel';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  try {
    const result = await handleWebhook(await getRuntime(), rawBody, request.headers);
    return Response.json(result.body, { status: result.status });
  } catch (error) {
    if (isIntentMeansError(error)) {
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
    console.error('intentmeans webhook failed', error instanceof Error ? error.message : error);
    return Response.json({ error: 'UNAVAILABLE', message: 'webhook unavailable' }, { status: 503 });
  }
}
