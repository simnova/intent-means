import {
  createRuntime,
  handleHttpTool,
  OPENCLINXR_PROJECT_ID,
  type Runtime,
  seedDevConsole,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

type ErrorBody = { error: string; message: string };
type GlossaryTermBody = {
  glossary_term: {
    term_key: string;
    canonical_term: string;
    definition: string;
    bounded_context_key: string | null;
    status: string;
  };
};
type BoundedContextBody = { bounded_context: { context_key: string; status: string } };

describe('glossary terms on archived bounded contexts', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await openTestDb();
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function upsertContext(token: string, body: Record<string, unknown> = {}) {
    const result = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'scratch-context',
        name: 'Scratch',
        purpose: 'Temporary context',
        watch_paths: ['tmp/**'],
        owned_concepts: ['Scratch'],
        ...body,
      },
      auth(token),
    );
    expect(result.status).toBe(200);
    return result;
  }

  async function upsertTerm(token: string, body: Record<string, unknown>) {
    return handleHttpTool(runtime, 'upsert_glossary_term', body, auth(token));
  }

  async function archiveContext(token: string) {
    const result = await handleHttpTool(
      runtime,
      'archive_bounded_context',
      { context_key: 'scratch-context' },
      auth(token),
    );
    expect(result.status).toBe(200);
    return result;
  }

  async function termRow(termKey: string) {
    const rows = await runtime.db.query<Record<string, unknown>>(
      `SELECT term_key, canonical_term, definition, bounded_context_key,
              forbidden_aliases, examples, status
       FROM glossary_terms WHERE project_id = $1 AND term_key = $2`,
      [OPENCLINXR_PROJECT_ID, termKey],
    );
    return rows[0];
  }

  async function upsertEventCount(termKey: string): Promise<number> {
    const rows = await runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM events
       WHERE project_id = $1 AND kind = 'glossary_term_upserted' AND ref_id = $2`,
      [OPENCLINXR_PROJECT_ID, termKey],
    );
    return Number(rows[0]?.n);
  }

  function scratchTermBody(definition: string, overrides: Record<string, unknown> = {}) {
    return {
      term_key: 'scratch-term',
      canonical_term: 'Scratch Term',
      definition,
      bounded_context_key: 'scratch-context',
      forbidden_aliases: ['scratch-alias'],
      ...overrides,
    };
  }

  it('rejects an active term on an archived context without mutating the row or emitting an event', async () => {
    const tokens = await seedDevConsole(runtime);
    await upsertContext(tokens.owner);

    const created = await upsertTerm(tokens.owner, scratchTermBody('Original definition'));
    expect(created.status).toBe(200);

    const before = await termRow('scratch-term');
    expect(before).toMatchObject({
      canonical_term: 'Scratch Term',
      definition: 'Original definition',
      bounded_context_key: 'scratch-context',
      status: 'active',
    });
    const eventsBefore = await upsertEventCount('scratch-term');
    expect(eventsBefore).toBe(1);

    await archiveContext(tokens.owner);

    const rejected = await upsertTerm(
      tokens.owner,
      scratchTermBody('Changed definition', { status: 'active' }),
    );
    expect(rejected.status).toBe(422);
    const error = rejected.body as ErrorBody;
    expect(error.error).toBe('VALIDATION_ERROR');
    expect(error.message).toContain('scratch-context');
    expect(error.message).toContain('archived');

    expect(await termRow('scratch-term')).toEqual(before);
    expect(await upsertEventCount('scratch-term')).toBe(eventsBefore);

    const rejectedCreate = await upsertTerm(tokens.owner, {
      term_key: 'brand-new-term',
      canonical_term: 'Brand New Term',
      definition: 'Should not be saved',
      bounded_context_key: 'scratch-context',
      status: 'active',
    });
    expect(rejectedCreate.status).toBe(422);
    expect((rejectedCreate.body as ErrorBody).error).toBe('VALIDATION_ERROR');
    expect(await termRow('brand-new-term')).toBeUndefined();
    expect(await upsertEventCount('brand-new-term')).toBe(0);
  });

  it('returns NOT_FOUND for an unknown bounded context', async () => {
    const tokens = await seedDevConsole(runtime);

    const active = await upsertTerm(tokens.owner, {
      term_key: 'orphan-term',
      canonical_term: 'Orphan Term',
      definition: 'Points nowhere',
      bounded_context_key: 'missing-context',
      status: 'active',
    });
    expect(active.status).toBe(404);
    const activeError = active.body as ErrorBody;
    expect(activeError.error).toBe('NOT_FOUND');
    expect(activeError.message).toContain('missing-context');
    expect(await termRow('orphan-term')).toBeUndefined();
    expect(await upsertEventCount('orphan-term')).toBe(0);

    const archived = await upsertTerm(tokens.owner, {
      term_key: 'orphan-term',
      canonical_term: 'Orphan Term',
      definition: 'Points nowhere',
      bounded_context_key: 'missing-context',
      status: 'archived',
    });
    expect(archived.status).toBe(404);
    expect((archived.body as ErrorBody).error).toBe('NOT_FOUND');
    expect(await termRow('orphan-term')).toBeUndefined();
  });

  it('allows an archived term to reference an archived context', async () => {
    const tokens = await seedDevConsole(runtime);
    await upsertContext(tokens.owner);
    const created = await upsertTerm(tokens.owner, scratchTermBody('Original definition'));
    expect(created.status).toBe(200);

    await archiveContext(tokens.owner);

    const retired = await upsertTerm(
      tokens.owner,
      scratchTermBody('Retired definition', { status: 'archived' }),
    );
    expect(retired.status).toBe(200);
    const term = (retired.body as GlossaryTermBody).glossary_term;
    expect(term.status).toBe('archived');
    expect(term.definition).toBe('Retired definition');
    expect(term.bounded_context_key).toBe('scratch-context');
    expect(await termRow('scratch-term')).toMatchObject({
      definition: 'Retired definition',
      bounded_context_key: 'scratch-context',
      status: 'archived',
    });
  });

  it('allows terms with no context and terms on active contexts', async () => {
    const tokens = await seedDevConsole(runtime);
    await upsertContext(tokens.owner);

    const onContext = await upsertTerm(tokens.owner, scratchTermBody('On a context'));
    expect(onContext.status).toBe(200);
    expect((onContext.body as GlossaryTermBody).glossary_term.bounded_context_key).toBe(
      'scratch-context',
    );

    const withoutContext = await upsertTerm(tokens.owner, {
      term_key: 'shared-term',
      canonical_term: 'Shared Term',
      definition: 'No context',
    });
    expect(withoutContext.status).toBe(200);
    expect((withoutContext.body as GlossaryTermBody).glossary_term.bounded_context_key).toBeNull();

    const withNullContext = await upsertTerm(tokens.owner, {
      term_key: 'null-context-term',
      canonical_term: 'Null Context Term',
      definition: 'Explicitly no context',
      bounded_context_key: null,
      status: 'active',
    });
    expect(withNullContext.status).toBe(200);
    expect((withNullContext.body as GlossaryTermBody).glossary_term.bounded_context_key).toBeNull();
  });

  it('allows an active term after the context is reactivated', async () => {
    const tokens = await seedDevConsole(runtime);
    await upsertContext(tokens.owner);
    const created = await upsertTerm(tokens.owner, scratchTermBody('Original definition'));
    expect(created.status).toBe(200);

    await archiveContext(tokens.owner);

    const rejected = await upsertTerm(tokens.owner, scratchTermBody('Changed definition'));
    expect(rejected.status).toBe(422);

    const reactivated = await upsertContext(tokens.owner, { status: 'active' });
    expect((reactivated.body as BoundedContextBody).bounded_context.status).toBe('active');

    const saved = await upsertTerm(tokens.owner, scratchTermBody('Changed definition'));
    expect(saved.status).toBe(200);
    expect((saved.body as GlossaryTermBody).glossary_term.definition).toBe('Changed definition');
    expect(await termRow('scratch-term')).toMatchObject({
      definition: 'Changed definition',
      bounded_context_key: 'scratch-context',
      status: 'active',
    });
  });

  it('hides scoped terms from default reads when context is archived, keeps shared terms/history, ignores other projects, restores on reactivation', async () => {
    const tokens = await seedDevConsole(runtime);

    const upsert = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'checkout',
        name: 'Checkout',
        purpose: 'Checkout flow',
        watch_paths: ['src/checkout/**'],
      },
      auth(tokens.owner),
    );
    expect(upsert.status).toBe(200);

    expect(
      (
        await handleHttpTool(
          runtime,
          'upsert_glossary_term',
          {
            term_key: 'cart',
            canonical_term: 'Cart',
            definition: 'A buyer cart.',
            bounded_context_key: 'checkout',
            status: 'active',
          },
          auth(tokens.owner),
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await handleHttpTool(
          runtime,
          'upsert_glossary_term',
          {
            term_key: 'money',
            canonical_term: 'Money',
            definition: 'Shared monetary concept.',
            bounded_context_key: null,
            status: 'active',
          },
          auth(tokens.owner),
        )
      ).status,
    ).toBe(200);

    const list = async (includeArchived = false) => {
      const res = await handleHttpTool(
        runtime,
        'list_glossary_terms',
        { include_archived: includeArchived },
        auth(tokens.owner),
      );
      expect(res.status).toBe(200);
      return (
        res.body as {
          glossary_terms: Array<{
            term_key: string;
            status: string;
            bounded_context_key: string | null;
          }>;
        }
      ).glossary_terms;
    };
    const consoleTerms = async () => {
      const res = await handleHttpTool(runtime, 'get_console_state', {}, auth(tokens.owner));
      expect(res.status).toBe(200);
      return (
        res.body as {
          ubiquitous_language: Array<{
            term_key: string;
            status: string;
            bounded_context_key: string | null;
          }>;
        }
      ).ubiquitous_language;
    };
    const keys = (terms: Array<{ term_key: string }>) => terms.map((t) => t.term_key);

    expect(keys(await list())).toEqual(expect.arrayContaining(['cart', 'money']));
    expect(keys(await consoleTerms())).toEqual(expect.arrayContaining(['cart', 'money']));

    const archived = await handleHttpTool(
      runtime,
      'archive_bounded_context',
      { context_key: 'checkout' },
      auth(tokens.owner),
    );
    expect(archived.status).toBe(200);

    // Default reads (and admin/console glossary) hide the scoped term; shared remains.
    const afterArchive = await list();
    expect(keys(afterArchive)).toEqual(expect.arrayContaining(['money']));
    expect(keys(afterArchive)).not.toContain('cart');
    const afterArchiveConsole = await consoleTerms();
    expect(keys(afterArchiveConsole)).toEqual(expect.arrayContaining(['money']));
    expect(keys(afterArchiveConsole)).not.toContain('cart');

    // include_archived=true preserves history; term row was not mutated.
    const history = await list(true);
    expect(keys(history)).toEqual(expect.arrayContaining(['cart', 'money']));
    expect(history.find((t) => t.term_key === 'cart')).toMatchObject({
      status: 'active',
      bounded_context_key: 'checkout',
    });

    // Another project with the same active context key cannot restore visibility.
    await runtime.db.query(
      `INSERT INTO projects (id, name, intent_version, profile)
       VALUES ($1, $2, 0, $3::jsonb)`,
      ['proj_other_same_key', 'Other', JSON.stringify({ rules: [], surfaces: [] })],
    );
    await runtime.db.query(
      `INSERT INTO bounded_contexts (
         project_id, context_key, name, purpose, watch_paths, owned_concepts,
         upstream_contexts, downstream_contexts, status, created_at, updated_at
       ) VALUES ($1, 'checkout', 'Checkout', 'Other', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'active', now(), now())`,
      ['proj_other_same_key'],
    );

    const afterOtherProject = await list();
    expect(keys(afterOtherProject)).toEqual(expect.arrayContaining(['money']));
    expect(keys(afterOtherProject)).not.toContain('cart');
    expect(keys(await consoleTerms())).not.toContain('cart');

    // Reactivation restores the term without mutating the term row.
    const reactivated = await handleHttpTool(
      runtime,
      'upsert_bounded_context',
      {
        context_key: 'checkout',
        name: 'Checkout',
        purpose: 'Checkout flow',
        watch_paths: ['src/checkout/**'],
        status: 'active',
      },
      auth(tokens.owner),
    );
    expect(reactivated.status).toBe(200);

    const afterReactivate = await list();
    expect(keys(afterReactivate)).toEqual(expect.arrayContaining(['cart', 'money']));
    expect(keys(await consoleTerms())).toEqual(expect.arrayContaining(['cart', 'money']));
    expect(await termRow('cart')).toMatchObject({
      status: 'active',
      bounded_context_key: 'checkout',
    });
  });
});
