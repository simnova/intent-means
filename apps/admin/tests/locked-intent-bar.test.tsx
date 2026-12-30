import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LockedIntentBar } from '../src/components.js';
import { openAdmin } from './helpers/open-admin.js';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Opens the state-map page with the given console state, or with a failing console read. */
function openMap(consoleState: { intentVersion?: number; constraintIds: string[] } | null) {
  const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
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
      if (!consoleState) return json({ error: 'console unavailable' }, 500);
      const constraints = consoleState.constraintIds.map((id) => ({ id, invariant: 'comfort' }));
      return json({
        project: {
          id: 'prj_openclinxr',
          name: 'OpenClinXR',
          intent_version: consoleState.intentVersion,
        },
        viewer: { principal_id: 'wrk_engineer', role: 'worker' },
        intent: {
          purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
          constraints,
        },
        locked_constraints: constraints,
        bounded_contexts: [],
        personas: [],
        pull_requests: [],
        decisions: [],
        receipts: [],
      });
    }
    if (url.includes('/v1/')) {
      return json({ ok: true });
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchStub);
  openAdmin('/map');
  return fetchStub;
}

async function loadedBar() {
  await screen.findByTestId('state-map-purpose');
  return screen.getByTestId('locked-intent-bar');
}

describe('LockedIntentBar on the state-map page', () => {
  it('shows the charter version from console state and the locked badge', async () => {
    openMap({ intentVersion: 7, constraintIds: ['C-UX-ANTI-SLOP', 'C-UX-OTHER'] });

    const bar = await loadedBar();
    expect(bar).toHaveTextContent('CHARTER V7');
    expect(bar).toHaveTextContent('IMMUTABLE WITHOUT FORMAL AMENDMENT');
    expect(bar).toHaveTextContent('CHARTER LOCKED');
    expect(bar).toHaveTextContent('C-UX-ANTI-SLOP · C-UX-OTHER');
    expect(bar.textContent).not.toContain('CHARTER V4');
  });

  it('shows neither a version nor a locked badge while console state is missing', async () => {
    const fetchStub = openMap(null);
    await waitFor(() =>
      expect(fetchStub.mock.calls.map((call) => String(call[0]))).toContain(
        '/v1/get_console_state',
      ),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    const bar = screen.getByTestId('locked-intent-bar');
    expect(bar).toHaveTextContent('Console state has not loaded yet.');
    expect(bar.textContent).not.toMatch(/CHARTER V\d+/);
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
    expect(bar.textContent?.toLowerCase()).not.toContain('immutable');
  });

  it('lists constraint ids without inventing a version', async () => {
    openMap({ constraintIds: ['C-UX-ANTI-SLOP'] });

    const bar = await loadedBar();
    expect(bar).toHaveTextContent('C-UX-ANTI-SLOP');
    expect(bar.textContent).not.toMatch(/CHARTER V\d+/);
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
  });

  it('says no charter is recorded at version 0', async () => {
    openMap({ intentVersion: 0, constraintIds: [] });

    const bar = await loadedBar();
    expect(bar).toHaveTextContent('No charter is recorded');
    expect(bar.textContent).not.toMatch(/CHARTER V\d+/);
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
    expect(bar.textContent?.toLowerCase()).not.toContain('immutable');
  });

  it('says a charter with no locked constraints has none, without claiming immutability', async () => {
    openMap({ intentVersion: 3, constraintIds: [] });

    const bar = await loadedBar();
    expect(bar).toHaveTextContent('CHARTER V3');
    expect(bar).toHaveTextContent(/no locked constraints/i);
    expect(bar.textContent?.toLowerCase()).not.toContain('immutable');
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
  });
});

describe('LockedIntentBar direct component cases', () => {
  it('treats a fractional positive version as unrecorded but retains constraint IDs', () => {
    const view = render(
      <LockedIntentBar intentVersion={1.5} constraints={['C-UX-ANTI-SLOP', 'C-UX-OTHER']} />,
    );

    const bar = view.container.querySelector('[data-testid="locked-intent-bar"]');
    expect(bar).not.toBeNull();
    const element = bar as HTMLElement;
    expect(element).toHaveTextContent('C-UX-ANTI-SLOP · C-UX-OTHER');
    expect(element.textContent).not.toMatch(/CHARTER V/);
    expect(element.textContent).not.toContain('CHARTER LOCKED');
    expect(element.textContent?.toLowerCase()).not.toContain('immutable');
    expect(element).toHaveAttribute('aria-label', 'DURABLE INTENT');
    view.unmount();
  });

  it('treats an unsafe positive version as unrecorded but retains constraint IDs', () => {
    const view = render(
      <LockedIntentBar
        intentVersion={Number.MAX_SAFE_INTEGER + 1}
        constraints={['C-UX-ANTI-SLOP', 'C-UX-OTHER']}
      />,
    );

    const bar = view.container.querySelector('[data-testid="locked-intent-bar"]');
    expect(bar).not.toBeNull();
    const element = bar as HTMLElement;
    expect(element).toHaveTextContent('C-UX-ANTI-SLOP · C-UX-OTHER');
    expect(element.textContent).not.toMatch(/CHARTER V/);
    expect(element.textContent).not.toContain('CHARTER LOCKED');
    expect(element.textContent?.toLowerCase()).not.toContain('immutable');
    expect(element).toHaveAttribute('aria-label', 'DURABLE INTENT');
    view.unmount();
  });
});
