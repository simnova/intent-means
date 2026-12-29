import { App } from '@intentmeans/admin';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

beforeEach(() => {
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
        return json(consoleState);
      }
      if (url.includes('/v1/')) {
        return json({ ok: true });
      }
      return json({}, 404);
    }),
  );
});

function renderApp(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

function pressedButtons(group: HTMLElement) {
  return within(group)
    .getAllByRole('button')
    .filter((button) => button.getAttribute('aria-pressed') === 'true');
}

describe('ThrowSwitch pressed prop', () => {
  it('renders no aria-pressed on action buttons when pressed is omitted', async () => {
    renderApp('/engineer');
    const action = await screen.findByTestId('copy-pinned-handoff');
    expect(action).not.toHaveAttribute('aria-pressed');
  });
});

describe('dogfood project and persona switchers', () => {
  it('exposes the initial openclinxr project and engineer persona as pressed in groups', async () => {
    renderApp();

    const projectGroup = await screen.findByRole('group', { name: 'Dogfood project' });
    const personaGroup = screen.getByRole('group', { name: 'Dogfood persona' });

    expect(screen.queryByRole('tablist')).toBeNull();

    expect(within(projectGroup).getByRole('button', { name: 'OpenClinXR' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(
      within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(pressedButtons(projectGroup)).toEqual([
      within(projectGroup).getByRole('button', { name: 'OpenClinXR' }),
    ]);

    expect(within(personaGroup).getByRole('button', { name: 'engineer' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(personaGroup).getByRole('button', { name: 'closer' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(within(personaGroup).getByRole('button', { name: 'owner' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(pressedButtons(personaGroup)).toEqual([
      within(personaGroup).getByRole('button', { name: 'engineer' }),
    ]);
  });

  it('restores the pressed project and persona from sessionStorage', async () => {
    sessionStorage.setItem('im-project', 'intentmeans');
    sessionStorage.setItem('im-persona', 'owner');

    renderApp();

    const projectGroup = await screen.findByRole('group', { name: 'Dogfood project' });
    const personaGroup = screen.getByRole('group', { name: 'Dogfood persona' });

    expect(screen.queryByRole('tablist')).toBeNull();
    expect(
      within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(within(projectGroup).getByRole('button', { name: 'OpenClinXR' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(pressedButtons(projectGroup)).toHaveLength(1);

    expect(within(personaGroup).getByRole('button', { name: 'owner' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(personaGroup).getByRole('button', { name: 'engineer' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(pressedButtons(personaGroup)).toHaveLength(1);
  });

  it('moves aria-pressed when switching both project and persona', async () => {
    const user = userEvent.setup();
    renderApp();

    const projectGroup = await screen.findByRole('group', { name: 'Dogfood project' });
    const personaGroup = screen.getByRole('group', { name: 'Dogfood persona' });

    await user.click(within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }));
    expect(
      within(projectGroup).getByRole('button', { name: 'IntentMeans self-model' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(within(projectGroup).getByRole('button', { name: 'OpenClinXR' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(pressedButtons(projectGroup)).toHaveLength(1);

    await user.click(within(personaGroup).getByRole('button', { name: 'closer' }));
    expect(within(personaGroup).getByRole('button', { name: 'closer' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(personaGroup).getByRole('button', { name: 'engineer' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(within(personaGroup).getByRole('button', { name: 'owner' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(pressedButtons(personaGroup)).toHaveLength(1);
  });
});
