import { createDb } from '@intentmeans/db';
import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('HTTP If-None-Match handling for get_intent_context', () => {
  let runtime: Runtime;
  let ownerToken: string;

  beforeAll(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
    ownerToken = (await seedDevConsole(runtime)).owner;
  });

  afterAll(async () => {
    await runtime.db.close();
  });

  function contextHeaders(ifNoneMatch?: string): Headers {
    const headers = new Headers({ authorization: `Bearer ${ownerToken}` });
    if (ifNoneMatch !== undefined) {
      headers.set('if-none-match', ifNoneMatch);
    }
    return headers;
  }

  async function getContext(ifNoneMatch?: string, body: Record<string, unknown> = {}) {
    return handleHttpTool(runtime, 'get_intent_context', body, contextHeaders(ifNoneMatch));
  }

  async function baselineEtag(): Promise<string> {
    const capsule = await getContext();
    expect(capsule.status).toBe(200);
    const etag = (capsule.body as { etag: string }).etag;
    expect(etag).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(capsule.headers?.ETag).toBe(`"${etag}"`);
    return etag;
  }

  function expectNotModified(res: Awaited<ReturnType<typeof getContext>>, etag: string): void {
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
    expect(res.headers?.ETag).toBe(`"${etag}"`);
  }

  function expectFullCapsule(res: Awaited<ReturnType<typeof getContext>>, etag: string): void {
    expect(res.status).toBe(200);
    expect(res.headers?.ETag).toBe(`"${etag}"`);
    const body = res.body as { etag: string; purpose: string };
    expect(body.etag).toBe(etag);
    expect(body.purpose).toBeTruthy();
  }

  it('sends a quoted strong ETag header on 200 while the body etag stays unquoted', async () => {
    const capsule = await getContext();
    expect(capsule.status).toBe(200);
    const body = capsule.body as { etag: string };
    expect(body.etag).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(capsule.headers?.ETag).toBe(`"${body.etag}"`);
  });

  it('returns 304 with a null body for a quoted tag', async () => {
    const etag = await baselineEtag();
    expectNotModified(await getContext(`"${etag}"`), etag);
  });

  it('returns 304 for a W/ weak tag', async () => {
    const etag = await baselineEtag();
    expectNotModified(await getContext(`W/"${etag}"`), etag);
  });

  it('returns 304 when the tag matches anywhere in a comma-separated list', async () => {
    const etag = await baselineEtag();
    const other = `"sha256:${'0'.repeat(64)}"`;
    expectNotModified(await getContext(`${other}, "${etag}", W/"sha256:${'f'.repeat(64)}"`), etag);
    expectNotModified(await getContext(`W/"sha256:${'f'.repeat(64)}", ${etag}`), etag);
  });

  it('returns 304 for the old unquoted form', async () => {
    const etag = await baselineEtag();
    expectNotModified(await getContext(etag), etag);
  });

  it('returns 200 with the full body for a different tag', async () => {
    const etag = await baselineEtag();
    const different = `sha256:${'0'.repeat(64)}`;
    expect(different).not.toBe(etag);
    expectFullCapsule(await getContext(`"${different}"`), etag);
  });

  it('returns 200 with the full body for malformed tags', async () => {
    const etag = await baselineEtag();
    expectFullCapsule(await getContext(`"${etag}`), etag);
    expectFullCapsule(await getContext(`"${etag}extra`), etag);
    expectFullCapsule(await getContext('not-an-etag'), etag);
  });

  it('never returns 304 for partial or substring matches', async () => {
    const etag = await baselineEtag();
    expectFullCapsule(await getContext(`"${etag.slice(0, 20)}"`), etag);
    expectFullCapsule(await getContext(`"${etag.slice('sha256:'.length)}"`), etag);
    expectFullCapsule(await getContext(`"x${etag}"`), etag);
  });

  it('leaves the body if_none_match parameter unquoted and unchanged', async () => {
    const etag = await baselineEtag();
    const res = await getContext(undefined, { if_none_match: etag });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ not_modified: true, etag });
    expect(res.headers?.ETag).toBe(`"${etag}"`);
  });
});
