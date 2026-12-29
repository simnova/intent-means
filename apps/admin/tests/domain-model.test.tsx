import {
  BoundedContextMap,
  type BoundedContextView,
  type GlossaryTermView,
  UbiquitousLanguageList,
} from '@intentmeans/admin';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

function context(overrides: Partial<BoundedContextView> = {}): BoundedContextView {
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

function term(overrides: Partial<GlossaryTermView> = {}): GlossaryTermView {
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
  it('renders its empty state with no context articles', () => {
    render(<BoundedContextMap contexts={[]} />);

    expect(screen.getByTestId('bounded-contexts')).toHaveTextContent(
      'No Bounded Contexts recorded for this project.',
    );
    expect(screen.queryAllByTestId('bounded-context')).toHaveLength(0);
  });

  it('shows ownership and upstream/downstream direction per context without swapping or leaking', () => {
    render(
      <BoundedContextMap
        contexts={[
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
        ]}
      />,
    );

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

  it('falls back for missing watch paths and owned concepts without affecting populated contexts', () => {
    render(
      <BoundedContextMap
        contexts={[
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
        ]}
      />,
    );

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
});

describe('UbiquitousLanguageList', () => {
  it('renders its empty state with no glossary articles', () => {
    render(<UbiquitousLanguageList terms={[]} />);

    expect(screen.getByTestId('ubiquitous-language')).toHaveTextContent(
      'No glossary terms recorded for this project.',
    );
    expect(screen.queryAllByTestId('glossary-term')).toHaveLength(0);
  });

  it('distinguishes shared-kernel terms from context-specific terms article by article', () => {
    render(
      <UbiquitousLanguageList
        terms={[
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
        ]}
      />,
    );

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

  it("shows each term's forbidden aliases only on its own article, and omits the line when there are none", () => {
    render(
      <UbiquitousLanguageList
        terms={[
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
        ]}
      />,
    );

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
});
