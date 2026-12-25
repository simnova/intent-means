import { handleWebhook, reconcileOnce } from '@intentmeans/engine';
import { isIntentMeansError } from '@intentmeans/kernel';
import { after } from 'next/server';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  try {
    const runtime = await getRuntime();
    const result = await handleWebhook(runtime, rawBody, request.headers);
    if (runtime.config?.autoReconcile !== false) {
      after(async () => {
        try {
          await reconcileOnce(runtime, crypto.randomUUID());
        } catch (error) {
          console.error(
            'intentmeans webhook reconcile failed',
            error instanceof Error ? error.message : error,
          );
        }
      });
    }
    return Response.json(result.body, { status: result.status });
  } catch (error) {
    if (isIntentMeansError(error)) {
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
    console.error('intentmeans webhook failed', error instanceof Error ? error.message : error);
    return Response.json({ error: 'UNAVAILABLE', message: 'webhook unavailable' }, { status: 503 });
  }
}
