import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

const consoleState = {
  project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
  viewer: { principal_id: 'wrk_engineer', role: 'worker' },
  intent: {
    purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
    constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  },
  locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
  bounded_contexts: [],
  ubiquitous_language: [],
  personas: [],
  pull_requests: [],
  decisions: [],
  receipts: [],
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function bootstrapWithoutSelfModel() {
  return {
    enabled: true,
    project_id: 'prj_openclinxr',
    personas: {
      engineer: { role: 'worker', display_name: 'Org Engineer', token: 'eng' },
      closer: { role: 'delegated_closer', display_name: 'Maya', token: 'cls' },
      owner: { role: 'owner', display_name: 'Patrick', token: 'own' },
    },
  };
}

function consoleRequests(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes('/v1/get_console_state'));
}

function consoleRequestAuths(fetchMock: ReturnType<typeof vi.fn>) {
  return consoleRequests(fetchMock).map(([, init]) => {
    const headers = (init as RequestInit | undefined)?.headers as
      | Record<string, string>
      | undefined;
    return headers?.Authorization ?? headers?.authorization ?? null;
  });
}

describe('IntentMeans self-model unavailable', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('reports a failed console load using the IntentMeans engineer credential', async () => {
    sessionStorage.setItem('im-project', 'intentmeans');
    sessionStorage.setItem('im-persona', 'engineer');
    const boot = bootstrapWithoutSelfModel();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({ authenticated: false, dogfood: true, oauth_configured: false });
      }
      if (url.includes('/api/dev/bootstrap')) {
        return json({
          ...boot,
          self_model: {
            project_id: 'prj_intentmeans',
            repo_full_name: 'simnova/intent-means',
            seed_key: 'intentmeans-self-model',
            engineer: { ...boot.personas.engineer, token: 'eng-im' },
            owner: { ...boot.personas.owner, token: 'own-im' },
          },
        });
      }
      if (url.includes('/v1/get_console_state')) throw new Error('Console offline');
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    openAdmin('/');
    await waitFor(() =>
      expect(screen.getByTestId('session-status')).toHaveTextContent('Console offline'),
    );
    expect(new Set(consoleRequestAuths(fetchMock))).toEqual(new Set(['Bearer eng-im']));
  });

  it('persisted IntentMeans selection shows unavailable message with zero console fallback', async () => {
    sessionStorage.setItem('im-project', 'intentmeans');
    sessionStorage.setItem('im-persona', 'engineer');

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({ authenticated: false, dogfood: true, oauth_configured: false });
      }
      if (url.includes('/api/dev/bootstrap')) {
        return json(bootstrapWithoutSelfModel());
      }
      if (url.includes('/v1/get_console_state')) {
        return json(consoleState);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    openAdmin('/');

    expect(await screen.findByTestId('session-status')).toHaveTextContent(
      'IntentMeans self-model is unavailable in this bootstrap.',
    );
    // No prior OpenClinXR console data rendered.
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent(
      'Project OpenClinXR.',
    );
    expect(screen.getByTestId('project-intentmeans')).toHaveAttribute('aria-pressed', 'true');

    await waitFor(() => expect(consoleRequests(fetchMock)).toHaveLength(0));
    expect(consoleRequestAuths(fetchMock)).toEqual([]);
  });

  it('explicit switch to IntentMeans clears prior data and makes no fallback console request', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({ authenticated: false, dogfood: true, oauth_configured: false });
      }
      if (url.includes('/api/dev/bootstrap')) {
        return json(bootstrapWithoutSelfModel());
      }
      if (url.includes('/v1/get_console_state')) {
        return json(consoleState);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    openAdmin('/');

    await waitFor(() =>
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('Project OpenClinXR.'),
    );
    const openClinxrRequests = consoleRequests(fetchMock).length;
    expect(openClinxrRequests).toBeGreaterThan(0);
    expect(consoleRequestAuths(fetchMock).every((auth) => auth === 'Bearer eng')).toBe(true);

    await user.click(screen.getByTestId('project-intentmeans'));

    expect(await screen.findByTestId('session-status')).toHaveTextContent(
      'IntentMeans self-model is unavailable in this bootstrap.',
    );
    // Prior OpenClinXR data is cleared.
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent(
      'Project OpenClinXR.',
    );
    expect(screen.getByTestId('project-intentmeans')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('project-openclinxr')).toHaveAttribute('aria-pressed', 'false');

    // No fallback console request was issued for the IntentMeans selection.
    await waitFor(() => expect(consoleRequests(fetchMock)).toHaveLength(openClinxrRequests));
    expect(consoleRequestAuths(fetchMock).every((auth) => auth === 'Bearer eng')).toBe(true);
  });

  it('recovers by switching back to OpenClinXR after an unavailable IntentMeans selection', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/ui/session')) {
        return json({ authenticated: false, dogfood: true, oauth_configured: false });
      }
      if (url.includes('/api/dev/bootstrap')) {
        return json(bootstrapWithoutSelfModel());
      }
      if (url.includes('/v1/get_console_state')) {
        return json(consoleState);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    openAdmin('/');

    await waitFor(() =>
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('Project OpenClinXR.'),
    );

    await user.click(screen.getByTestId('project-intentmeans'));
    expect(await screen.findByTestId('session-status')).toHaveTextContent(
      'IntentMeans self-model is unavailable in this bootstrap.',
    );
    expect(screen.getByTestId('provenance-drawer-body')).not.toHaveTextContent(
      'Project OpenClinXR.',
    );

    const beforeRecovery = consoleRequests(fetchMock).length;
    await user.click(screen.getByTestId('project-openclinxr'));

    await waitFor(() =>
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent('Project OpenClinXR.'),
    );
    await waitFor(() => expect(consoleRequests(fetchMock).length).toBeGreaterThan(beforeRecovery));
    const auths = consoleRequestAuths(fetchMock);
    expect(auths.slice(beforeRecovery)).toEqual(['Bearer eng']);
    expect(auths.every((auth) => auth === 'Bearer eng')).toBe(true);
    expect(screen.getByTestId('session-status')).toHaveTextContent('Local dogfood mode');
    expect(screen.getByTestId('project-openclinxr')).toHaveAttribute('aria-pressed', 'true');
  });
});
