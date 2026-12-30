import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

type BoundedContextView = ReturnType<typeof context>;
type GlossaryTermView = ReturnType<typeof term>;

const PURPOSE = 'Practice project for the domain-model page.';

/** Opens the owner's settle page with this domain model, and waits until its data is shown. */
async function openDomainModel(model: {
  contexts?: BoundedContextView[];
  terms?: GlossaryTermView[];
}): Promise<void> {
  const intent = { purpose: PURPOSE, constraints: [] };
  const persona = (role: string) => ({ role, display_name: role, token: role });
  const answers: Array<[string, unknown]> = [
    ['/api/ui/session', { authenticated: false, dogfood: true, oauth_configured: false }],
    [
      '/api/dev/bootstrap',
      {
        enabled: true,
        project_id: 'prj_shop',
        personas: {
          engineer: persona('worker'),
          closer: persona('delegated_closer'),
          owner: persona('owner'),
        },
      },
    ],
    [
      '/v1/get_console_state',
      {
        project: { id: 'prj_shop', name: 'Shop' },
        viewer: { principal_id: 'own', role: 'owner' },
        intent,
        locked_constraints: [],
        bounded_contexts: model.contexts ?? [],
        ubiquitous_language: model.terms ?? [],
        personas: [],
        pull_requests: [],
        decisions: [],
        receipts: [],
      },
    ],
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const answer = answers.find(([route]) => String(input).includes(route));
      return new Response(JSON.stringify(answer?.[1] ?? {}), { status: answer ? 200 : 404 });
    }),
  );
  openAdmin('/owner/settle');
  await screen.findAllByText(PURPOSE, { exact: false });
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    context_key: 'ctx-ordering',
    name: 'Ordering',
    purpose: 'Accepts and tracks customer orders.',
    watch_paths: ['apps/orders/**', 'packages/order-rules/**'],
    owned_concepts: ['Order', 'Fulfilment'],
    upstream_contexts: ['ctx-catalog'],
    downstream_contexts: ['ctx-fulfilment', 'ctx-reporting'],
    status: 'active',
    ...overrides,
  };
}

function term(overrides: Record<string, unknown> = {}) {
  return {
    term_key: 'order',
    canonical_term: 'Order',
    definition: 'A customer commitment to buy specific products.',
    bounded_context_key: 'ctx-ordering',
    forbidden_aliases: ['purchase request'],
    examples: [],
    status: 'active',
    ...overrides,
  };
}

// Locate an <article> by a marker (purpose/definition) that is unique to its
// fixture, so every assertion below stays scoped to that one article and
// cannot pass by matching text rendered for a sibling entry.
function articleContaining(articles: HTMLElement[], marker: string): HTMLElement {
  const found = articles.find((article) => article.textContent?.includes(marker));
  if (!found) throw new Error(`no article contains ${JSON.stringify(marker)}`);
  return found;
}

describe('BoundedContextMap', () => {
  it('renders its empty state with no context articles', async () => {
    await openDomainModel({ contexts: [] });

    expect(screen.getByTestId('bounded-contexts')).toHaveTextContent(
      'No Bounded Contexts recorded for this project.',
    );
    expect(screen.queryAllByTestId('bounded-context')).toHaveLength(0);
  });

  it('shows ownership and upstream/downstream direction per context without swapping or leaking', async () => {
    await openDomainModel({
      contexts: [
        context(),
        context({
          context_key: 'ctx-catalog',
          name: 'Catalog',
          purpose: 'Owns the product catalogue.',
          watch_paths: ['apps/catalog/**'],
          owned_concepts: ['Product'],
          upstream_contexts: [],
          downstream_contexts: ['ctx-ordering'],
        }),
      ],
    });

    const articles = screen.getAllByTestId('bounded-context');
    expect(articles).toHaveLength(2);

    const ordering = articleContaining(articles, 'Accepts and tracks customer orders.');
    expect(within(ordering).getByRole('heading', { name: 'Ordering' })).toBeInTheDocument();
    expect(within(ordering).getByText('ctx-ordering')).toBeInTheDocument();
    expect(ordering).toHaveTextContent('apps/orders/** · packages/order-rules/**');
    expect(ordering).toHaveTextContent(
      'Owns Order, Fulfilment. Upstream ctx-catalog. Downstream ctx-fulfilment, ctx-reporting.',
    );
    // Direction is not interchangeable: catalog is upstream of ordering only.
    expect(ordering.textContent).not.toContain('Downstream ctx-catalog');
    expect(ordering.textContent).not.toContain('Owns Product');
    expect(ordering.textContent).not.toContain('apps/catalog/**');

    const catalog = articleContaining(articles, 'Owns the product catalogue.');
    expect(within(catalog).getByRole('heading', { name: 'Catalog' })).toBeInTheDocument();
    expect(within(catalog).getByText('ctx-catalog')).toBeInTheDocument();
    expect(catalog).toHaveTextContent('apps/catalog/**');
    expect(catalog).toHaveTextContent('Owns Product. Upstream none. Downstream ctx-ordering.');
    // Reciprocal direction: ordering is downstream of catalog, never upstream.
    expect(catalog.textContent).not.toContain('Upstream ctx-ordering');
    expect(catalog.textContent).not.toContain('Downstream ctx-fulfilment');
    expect(catalog.textContent).not.toContain('Owns Order');
    expect(catalog.textContent).not.toContain('apps/orders/**');
  });

  it('falls back for missing watch paths and owned concepts without affecting populated contexts', async () => {
    await openDomainModel({
      contexts: [
        context(),
        context({
          context_key: 'ctx-legacy',
          name: 'Legacy Import',
          purpose: 'Placeholder awaiting recorded paths and concepts.',
          watch_paths: [],
          owned_concepts: [],
          upstream_contexts: [],
          downstream_contexts: [],
          status: 'draft',
        }),
      ],
    });

    const articles = screen.getAllByTestId('bounded-context');
    const sparse = articleContaining(articles, 'Placeholder awaiting recorded paths and concepts.');
    expect(within(sparse).getByText('no watch paths')).toBeInTheDocument();
    expect(sparse).toHaveTextContent('Owns no named concepts. Upstream none. Downstream none.');

    const populated = articleContaining(articles, 'Accepts and tracks customer orders.');
    expect(populated.textContent).not.toContain('no watch paths');
    expect(populated.textContent).not.toContain('no named concepts');
    expect(populated).toHaveTextContent('apps/orders/** · packages/order-rules/**');
    expect(populated).toHaveTextContent('Owns Order, Fulfilment.');
  });

  it('shows "Not recorded" only for blank or whitespace-only context status', async () => {
    await openDomainModel({
      contexts: [
        context({
          context_key: 'ctx-empty',
          name: 'Empty Status',
          purpose: 'Context with an empty status.',
          status: '',
        }),
        context({
          context_key: 'ctx-whitespace',
          name: 'Whitespace Status',
          purpose: 'Context with a whitespace-only status.',
          status: '   ',
        }),
        context({
          context_key: 'ctx-draft',
          name: 'Draft Context',
          purpose: 'Context with an explicit draft status.',
          status: 'draft',
        }),
      ],
    });

    const articles = screen.getAllByTestId('bounded-context');
    expect(articles).toHaveLength(3);

    const empty = articleContaining(articles, 'Context with an empty status.');
    expect(empty).toHaveTextContent('Status: Not recorded');
    expect(empty).not.toHaveTextContent('Status: active');

    const whitespace = articleContaining(articles, 'Context with a whitespace-only status.');
    expect(whitespace).toHaveTextContent('Status: Not recorded');
    expect(whitespace).not.toHaveTextContent('Status: active');

    const draft = articleContaining(articles, 'Context with an explicit draft status.');
    expect(draft).toHaveTextContent('Status: draft');
    expect(draft).not.toHaveTextContent('Not recorded');
    expect(draft).not.toHaveTextContent('Status: active');
  });
});

describe('UbiquitousLanguageList', () => {
  it('renders its empty state with no glossary articles', async () => {
    await openDomainModel({ terms: [] });

    expect(screen.getByTestId('ubiquitous-language')).toHaveTextContent(
      'No glossary terms recorded for this project.',
    );
    expect(screen.queryAllByTestId('glossary-term')).toHaveLength(0);
  });

  it('distinguishes shared-kernel terms from context-specific terms article by article', async () => {
    await openDomainModel({
      terms: [
        term({
          term_key: 'intent',
          canonical_term: 'Intent',
          definition: 'The durable human-owned purpose recorded for a project.',
          bounded_context_key: null,
          forbidden_aliases: ['wish'],
        }),
        term(),
        term({
          term_key: 'product',
          canonical_term: 'Product',
          definition: 'An item offered for sale in the catalogue.',
          bounded_context_key: 'ctx-catalog',
          forbidden_aliases: [],
        }),
      ],
    });

    const articles = screen.getAllByTestId('glossary-term');
    expect(articles).toHaveLength(3);

    const shared = articleContaining(articles, 'The durable human-owned purpose recorded');
    expect(within(shared).getByText('Intent · SHARED KERNEL')).toBeInTheDocument();
    expect(shared.textContent).not.toContain('ctx-ordering');
    expect(shared.textContent).not.toContain('ctx-catalog');

    const ordering = articleContaining(articles, 'A customer commitment to buy');
    expect(within(ordering).getByText('Order · ctx-ordering')).toBeInTheDocument();
    expect(ordering.textContent).not.toContain('SHARED KERNEL');
    expect(ordering.textContent).not.toContain('ctx-catalog');

    const catalog = articleContaining(articles, 'An item offered for sale');
    expect(within(catalog).getByText('Product · ctx-catalog')).toBeInTheDocument();
    expect(catalog.textContent).not.toContain('SHARED KERNEL');
    expect(catalog.textContent).not.toContain('ctx-ordering');
  });

  it("shows each term's forbidden aliases only on its own article, and omits the line when there are none", async () => {
    await openDomainModel({
      terms: [
        term({
          term_key: 'intent',
          canonical_term: 'Intent',
          definition: 'The durable human-owned purpose recorded for a project.',
          bounded_context_key: null,
          forbidden_aliases: ['wish', 'backlog item'],
        }),
        term({ forbidden_aliases: ['purchase request', 'checkout basket'] }),
        term({
          term_key: 'product',
          canonical_term: 'Product',
          definition: 'An item offered for sale in the catalogue.',
          bounded_context_key: 'ctx-catalog',
          forbidden_aliases: [],
        }),
      ],
    });

    const articles = screen.getAllByTestId('glossary-term');
    const shared = articleContaining(articles, 'The durable human-owned purpose recorded');
    const ordering = articleContaining(articles, 'A customer commitment to buy');
    const catalog = articleContaining(articles, 'An item offered for sale');

    expect(shared).toHaveTextContent('Do not conflate with: wish, backlog item');
    expect(within(shared).queryByText(/purchase request/)).toBeNull();
    expect(within(shared).queryByText(/checkout basket/)).toBeNull();

    expect(ordering).toHaveTextContent('Do not conflate with: purchase request, checkout basket');
    expect(within(ordering).queryByText(/wish/)).toBeNull();
    expect(within(ordering).queryByText(/backlog item/)).toBeNull();

    // No aliases declared: no conflation line at all, and no sibling alias leaks in.
    expect(within(catalog).queryByText(/Do not conflate with:/)).toBeNull();
    expect(catalog.textContent).not.toContain('wish');
    expect(catalog.textContent).not.toContain('purchase request');

    // Document-wide: each alias lives in exactly one article — its own term's.
    for (const alias of ['wish', 'backlog item', 'purchase request', 'checkout basket']) {
      const owners = articles.filter((article) => article.textContent?.includes(alias));
      expect(owners).toHaveLength(1);
    }
    expect(articles.filter((article) => article.textContent?.includes('wish'))).toEqual([shared]);
    expect(articles.filter((article) => article.textContent?.includes('purchase request'))).toEqual(
      [ordering],
    );
  });

  it('renders examples as a labeled list in supplied order on the owning term only', async () => {
    await openDomainModel({
      terms: [
        term({
          term_key: 'intent',
          canonical_term: 'Intent',
          definition: 'The durable human-owned purpose recorded for a project.',
          bounded_context_key: null,
          forbidden_aliases: ['wish'],
          examples: ['Record the project purpose before coding.', 'Pin the decision to a SHA.'],
        }),
        term({
          forbidden_aliases: ['purchase request'],
          examples: [],
        }),
      ],
    });

    const articles = screen.getAllByTestId('glossary-term');
    expect(articles).toHaveLength(2);

    const withExamples = articleContaining(articles, 'The durable human-owned purpose recorded');
    const withoutExamples = articleContaining(articles, 'A customer commitment to buy');

    // Placement: definition, then examples label/list, then forbidden aliases.
    const text = withExamples.textContent ?? '';
    expect(text.indexOf('The durable human-owned purpose recorded for a project.')).toBeLessThan(
      text.indexOf('Examples'),
    );
    expect(text.indexOf('Examples')).toBeLessThan(
      text.indexOf('Record the project purpose before coding.'),
    );
    expect(text.indexOf('Record the project purpose before coding.')).toBeLessThan(
      text.indexOf('Pin the decision to a SHA.'),
    );
    expect(text.indexOf('Pin the decision to a SHA.')).toBeLessThan(
      text.indexOf('Do not conflate with: wish'),
    );

    expect(within(withExamples).getByText('Examples')).toBeInTheDocument();
    expect(
      within(withExamples)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Record the project purpose before coding.', 'Pin the decision to a SHA.']);
    // No leakage into the adjacent term.
    expect(within(withExamples).queryByText('purchase request')).toBeNull();

    // Zero examples: omit label and list entirely, keep other content.
    expect(within(withoutExamples).queryByText('Examples')).toBeNull();
    expect(within(withoutExamples).queryByRole('list')).toBeNull();
    expect(withoutExamples).toHaveTextContent('Do not conflate with: purchase request');
    expect(
      within(withoutExamples).queryByText('Record the project purpose before coding.'),
    ).toBeNull();
    expect(within(withoutExamples).queryByText('Pin the decision to a SHA.')).toBeNull();
  });

  it('shows each recorded status on its own article and does not infer active for blank input', async () => {
    await openDomainModel({
      terms: [
        term({
          term_key: 'intent',
          canonical_term: 'Intent',
          definition: 'The durable human-owned purpose recorded for a project.',
          bounded_context_key: null,
          status: 'draft',
        }),
        term({
          status: 'deprecated',
        }),
        term({
          term_key: 'product',
          canonical_term: 'Product',
          definition: 'An item offered for sale in the catalogue.',
          bounded_context_key: 'ctx-catalog',
          forbidden_aliases: [],
          status: '',
        }),
        term({
          term_key: 'shipment',
          canonical_term: 'Shipment',
          definition: 'A dispatch of goods to a customer.',
          bounded_context_key: 'ctx-fulfilment',
          forbidden_aliases: [],
          status: '   ',
        }),
      ],
    });

    const articles = screen.getAllByTestId('glossary-term');
    const draft = articleContaining(articles, 'The durable human-owned purpose recorded');
    const deprecated = articleContaining(articles, 'A customer commitment to buy');
    const blank = articleContaining(articles, 'An item offered for sale');
    const whitespace = articleContaining(articles, 'A dispatch of goods to a customer.');

    expect(draft).toHaveTextContent('Status: draft');
    expect(deprecated).toHaveTextContent('Status: deprecated');

    // Each status stays with its own term.
    expect(draft.textContent).not.toContain('deprecated');
    expect(deprecated.textContent).not.toContain('draft');

    // Blank or whitespace-only input renders as "Not recorded", never inferred as active.
    expect(blank).toHaveTextContent('Status: Not recorded');
    expect(whitespace).toHaveTextContent('Status: Not recorded');
    expect(blank.textContent).not.toMatch(/\bactive\b/i);
    expect(whitespace.textContent).not.toMatch(/\bactive\b/i);
    expect(draft.textContent).not.toMatch(/\bactive\b/i);
    expect(deprecated.textContent).not.toMatch(/\bactive\b/i);

    // Fallback appears only on affected articles.
    expect(draft.textContent).not.toContain('Not recorded');
    expect(deprecated.textContent).not.toContain('Not recorded');
  });
});
