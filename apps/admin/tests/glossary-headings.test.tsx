import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PURPOSE = 'Practice project for the domain-model page.';

async function openDomainModel(terms: Array<Record<string, unknown>>): Promise<void> {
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
        bounded_contexts: [],
        ubiquitous_language: terms,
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

describe('Glossary term headings', () => {
  it('renders one level-three heading per term with accessible names distinguishing a bounded context from SHARED KERNEL', async () => {
    await openDomainModel([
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
    ]);

    const headings = screen.getAllByRole('heading', { level: 3 });
    expect(headings).toHaveLength(3);

    expect(
      screen.getByRole('heading', { level: 3, name: 'Intent · SHARED KERNEL' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 3, name: 'Order · ctx-ordering' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 3, name: 'Product · ctx-catalog' }),
    ).toBeInTheDocument();
  });

  it('renders no level-three term headings when there are no terms', async () => {
    await openDomainModel([]);

    expect(screen.getByTestId('ubiquitous-language')).toHaveTextContent(
      'No glossary terms recorded for this project.',
    );
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0);
  });
});
