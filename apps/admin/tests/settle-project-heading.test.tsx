import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const PROFILE = {
  surfaces: [
    {
      id: 'quest3-webxr-runtime',
      accepted_kinds: ['screenshot', 'trace', 'benchmark', 'unit_test'],
      metrics_schema: [],
    },
  ],
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function projectState(project: { id: string; name: string }) {
  return {
    project: { id: project.id, name: project.name, intent_version: 1 },
    viewer: { principal_id: 'own_third', role: 'owner' },
    intent: { purpose: `${project.name} purpose.`, constraints: [] },
    locked_constraints: [],
    profile: PROFILE,
    personas: [],
    bounded_contexts: [],
    ubiquitous_language: [],
    pull_requests: [],
    settled_decisions: [],
    decisions: [],
    receipts: [],
  };
}

function stubFetch(options?: {
  project?: { id: string; name: string };
  delayConsoleState?: Promise<void>;
}) {
  const project = options?.project ?? { id: 'prj_third', name: 'Third Project' };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/ui/session')) {
      return json({ authenticated: false, dogfood: true, oauth_configured: false });
    }
    if (url.includes('/api/dev/bootstrap')) {
      return json({
        enabled: true,
        project_id: project.id,
        personas: {
          engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng-third' },
          closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls-third' },
          owner: { role: 'owner', display_name: 'Owner', token: 'own-third' },
        },
        self_model: {
          project_id: 'prj_intentmeans',
          repo_full_name: 'simnova/intent-means',
          seed_key: 'intentmeans-self-model',
          owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'own-im' },
          engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'eng-im' },
        },
      });
    }
    if (url.includes('/v1/get_console_state')) {
      if (options?.delayConsoleState) {
        await options.delayConsoleState;
      }
      return json(projectState(project));
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock };
}

describe('Charter project heading', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('shows the selected project name for a third project', async () => {
    stubFetch({ project: { id: 'prj_third', name: 'Third Project' } });
    openAdmin('/owner/settle');

    await waitFor(() =>
      expect(screen.getByText('Third Project · LIVING CHARTER')).toBeInTheDocument(),
    );
    expect(screen.queryByText('OPENCLINXR · LIVING CHARTER')).not.toBeInTheDocument();
  });

  it('falls back to the project ID when the loaded name is blank', async () => {
    stubFetch({ project: { id: 'prj_blankname', name: '   ' } });
    openAdmin('/owner/settle');

    await waitFor(() =>
      expect(screen.getByText('prj_blankname · LIVING CHARTER')).toBeInTheDocument(),
    );
    expect(screen.queryByText('OPENCLINXR · LIVING CHARTER')).not.toBeInTheDocument();
  });

  it('shows a neutral heading before the project loads', async () => {
    const gate = deferred<void>();
    stubFetch({
      project: { id: 'prj_third', name: 'Third Project' },
      delayConsoleState: gate.promise,
    });
    openAdmin('/owner/settle');

    expect(screen.getByText('PROJECT · LIVING CHARTER')).toBeInTheDocument();
    expect(screen.queryByText('OPENCLINXR · LIVING CHARTER')).not.toBeInTheDocument();
    expect(screen.queryByText('Third Project · LIVING CHARTER')).not.toBeInTheDocument();

    gate.resolve();
    await waitFor(() =>
      expect(screen.getByText('Third Project · LIVING CHARTER')).toBeInTheDocument(),
    );
  });
});

it('preserves the IntentMeans self-model label', async () => {
  stubFetch({ project: { id: 'prj_intentmeans', name: 'IntentMeans self-model' } });
  sessionStorage.setItem('im-project', 'intentmeans');
  openAdmin('/owner/settle');

  await waitFor(() =>
    expect(screen.getByText('INTENTMEANS SELF-MODEL · LIVING CHARTER')).toBeInTheDocument(),
  );
  expect(screen.queryByText('IntentMeans self-model · LIVING CHARTER')).not.toBeInTheDocument();
});
