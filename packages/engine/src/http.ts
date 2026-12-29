import { isIntentMeansError } from '@intentmeans/kernel';
import type { Runtime } from './runtime.js';
import { dispatchTool } from './tools.js';

/** Opaque value of a single entity tag, or null when the tag is malformed. */
function opaqueTag(value: string): string | null {
  let candidate = value.trim();
  if (candidate.startsWith('W/')) {
    candidate = candidate.slice(2).trimStart();
  }
  if (candidate.startsWith('"')) {
    if (candidate.length < 2 || !candidate.endsWith('"')) {
      return null;
    }
    const inner = candidate.slice(1, -1);
    return inner.includes('"') ? null : inner;
  }
  if (candidate.includes('"')) {
    return null;
  }
  return candidate === '' ? null : candidate;
}

function quotedETag(etag: string): string {
  return `"${opaqueTag(etag) ?? etag}"`;
}

function ifNoneMatchMatches(header: string, etag: string): boolean {
  const expected = opaqueTag(etag);
  if (expected === null || expected === '') {
    return false;
  }
  return header.split(',').some((entry) => opaqueTag(entry) === expected);
}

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
      const etagHeader = quotedETag(etag);
      const ifNoneMatch = headers.get('if-none-match');
      if (ifNoneMatch && ifNoneMatchMatches(ifNoneMatch, etag)) {
        return { status: 304, body: null, headers: { ETag: etagHeader } };
      }
      return { status: 200, body: result, headers: { ETag: etagHeader } };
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
