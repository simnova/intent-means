import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeConsoleState(projectName: string, principalId: string) {
  return {
    project: { id: `prj_${projectName.toLowerCase().replace(/[^a-z]+/g, '_')}`, name: projectName },
    viewer: { principal_id: principalId, role: 'worker' },
    intent: {
      purpose: `${projectName} purpose.`,
      constraints: [{ id: 'CON-1', invariant: 'keep' }],
    },
    locked_constraints: [{ id: 'CON-1', invariant: 'keep' }],
    bounded_contexts: [],
    ubiquitous_language: [],
    personas: [],
    pull_requests: [],
    decisions: [],
    receipts: [],
  };
}

const consoleByToken: Record<string, { projectName: string; principalId: string }> = {
  eng: { projectName: 'OpenClinXR Engine', principalId: 'wrk_engineer' },
  cls: { projectName: 'OpenClinXR Closer', principalId: 'dlg_closer' },
  own: { projectName: 'OpenClinXR Owner', principalId: 'own_owner' },
  'im-eng': { projectName: 'IntentMeans Engine', principalId: 'im_engineer' },
  'im-cls': { projectName: 'IntentMeans Closer', principalId: 'im_closer' },
  'im-own': { projectName: 'IntentMeans Owner', principalId: 'im_owner' },
};

function installThrowingStorage() {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('denied read');
  });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('denied write');
  });
}

beforeEach(() => {
  installThrowingStorage();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
          self_model: {
            project_id: 'prj_intentmeans',
            repo_full_name: 'simnova/intent-means',
            seed_key: 'intentmeans-self-model',
            closer: {
              role: 'delegated_closer',
              display_name: 'IntentMeans Closer',
              token: 'im-cls',
            },
            owner: { role: 'owner', display_name: 'IntentMeans Owner', token: 'im-own' },
            engineer: { role: 'worker', display_name: 'IntentMeans Engineer', token: 'im-eng' },
          },
        });
      }
      if (url.includes('/v1/get_console_state')) {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        const token = auth.replace('Bearer ', '');
        const fixture = consoleByToken[token] ?? {
          projectName: `Unknown ${token}`,
          principalId: 'unknown',
        };
        return json(makeConsoleState(fixture.projectName, fixture.principalId));
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('storage fallback', () => {
  it('uses defaults on denied reads and keeps both switches working on denied writes', async () => {
    const user = userEvent.setup();
    openAdmin('/');

    const projectGroup = await screen.findByRole('group', { name: 'Dogfood project' });
    const personaGroup = screen.getByRole('group', { name: 'Dogfood persona' });

    expect(within(projectGroup).getByRole('button', { name: 'OpenClinXR' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(personaGroup).getByRole('button', { name: 'engineer' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await waitFor(() =>
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent(
        'Project OpenClinXR Engine.',
      ),
    );

    await user.click(within(personaGroup).getByRole('button', { name: 'closer' }));
    expect(within(personaGroup).getByRole('button', { name: 'closer' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await waitFor(() =>
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent(
        'Project OpenClinXR Closer.',
      ),
    );

    await user.click(within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }));
    expect(
      within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() =>
      expect(screen.getByTestId('provenance-drawer-body')).toHaveTextContent(
        'Project IntentMeans Closer.',
      ),
    );
  });
});
