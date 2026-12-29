import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function makeState(contexts: unknown[]) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
      constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    bounded_contexts: contexts,
    personas: [],
    pull_requests: [],
    decisions: [],
    receipts: [],
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderMap(contexts: unknown[]) {
  const state = makeState(contexts);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({ authenticated: false, dogfood: true, oauth_configured: false });
      }
      if (url.includes('/api/dev/bootstrap')) {
        return json({
          enabled: true,
          project_id: 'prj_openclinxr',
          personas: {
            engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
            closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
            owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
          },
        });
      }
      if (url.includes('/v1/get_console_state')) {
        return json(state);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
  return openAdmin('/map');
}

function articleContaining(articles: HTMLElement[], marker: string): HTMLElement {
  const found = articles.find((article) => article.textContent?.includes(marker));
  if (!found) throw new Error(`no article contains ${JSON.stringify(marker)}`);
  return found;
}

describe('State Map bounded context status', () => {
  it('shows each context status as labeled text scoped to its own article', async () => {
    renderMap([
      {
        context_key: 'exam-encounter',
        name: 'Exam and Encounter Runtime',
        purpose: 'Turns reviewed cases into exam forms.',
        watch_paths: ['packages/openclinxr/exam-assembly/**'],
        owned_concepts: ['Exam Station'],
        upstream_contexts: [],
        downstream_contexts: ['learner-xr-runtime'],
        status: 'active',
      },
      {
        context_key: 'learner-xr-runtime',
        name: 'Learner XR Runtime',
        purpose: 'The WebXR page the learner sees.',
        watch_paths: ['apps/ui-xr/src/**'],
        owned_concepts: ['Learner Path'],
        upstream_contexts: ['exam-encounter'],
        downstream_contexts: [],
        status: 'proposed',
      },
    ]);

    const section = await screen.findByTestId('bounded-contexts');
    const articles = within(section).getAllByTestId('bounded-context');
    expect(articles).toHaveLength(2);

    const exam = articleContaining(articles, 'Turns reviewed cases into exam forms.');
    expect(
      within(exam).getByRole('heading', { name: 'Exam and Encounter Runtime' }),
    ).toBeInTheDocument();
    expect(exam).toHaveTextContent('Status: active');
    expect(exam).not.toHaveTextContent('Status: proposed');

    const runtime = articleContaining(articles, 'The WebXR page the learner sees.');
    expect(
      within(runtime).getByRole('heading', { name: 'Learner XR Runtime' }),
    ).toBeInTheDocument();
    expect(runtime).toHaveTextContent('Status: proposed');
    expect(runtime).not.toHaveTextContent('Status: active');
  });

  it('shows the empty state when no bounded contexts are recorded', async () => {
    renderMap([]);

    const section = await screen.findByTestId('bounded-contexts');
    expect(section).toHaveTextContent('No Bounded Contexts recorded for this project.');
    expect(within(section).queryAllByTestId('bounded-context')).toHaveLength(0);
  });
});
