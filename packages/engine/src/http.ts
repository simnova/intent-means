import { isIntentMeansError } from '@intentmeans/kernel';
import type { Runtime } from './runtime.js';
import { dispatchTool } from './tools.js';

export async function handleHttpTool(
  runtime: Runtime,
  name: string,
  body: unknown,
  headers: Headers,
): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
  try {
    const toolName = name === 'context' ? 'get_intent_context' : name;
    const result = await dispatchTool(runtime, toolName, body, headers);
    if (
      result &&
      typeof result === 'object' &&
      'etag' in result &&
      typeof (result as { etag: unknown }).etag === 'string'
    ) {
      const etag = (result as { etag: string }).etag;
      const ifNoneMatch = headers.get('if-none-match');
      if (ifNoneMatch && ifNoneMatch === etag) {
        return { status: 304, body: null, headers: { ETag: etag } };
      }
      return { status: 200, body: result, headers: { ETag: etag } };
    }
    if (result && typeof result === 'object' && 'not_modified' in result) {
      return { status: 200, body: result };
    }
    return { status: 200, body: result };
  } catch (error) {
    if (isIntentMeansError(error)) {
      return { status: error.status, body: { error: error.code, message: error.message } };
    }
    console.error('intentmeans http tool failed', error instanceof Error ? error.message : error);
    return {
      status: 500,
      body: {
        error: 'INTERNAL',
        message: 'internal error',
      },
    };
  }
}
