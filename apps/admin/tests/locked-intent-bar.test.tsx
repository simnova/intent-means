import { App, LockedIntentBar } from '@intentmeans/admin';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

describe('LockedIntentBar', () => {
  it('shows the real charter version and locked badge when constraints are locked', () => {
    render(<LockedIntentBar intentVersion={7} constraints={['C-UX-ANTI-SLOP', 'C-UX-OTHER']} />);

    const bar = screen.getByTestId('locked-intent-bar');
    expect(bar).toHaveTextContent('CHARTER V7');
    expect(bar).toHaveTextContent('IMMUTABLE WITHOUT FORMAL AMENDMENT');
    expect(bar).toHaveTextContent('CHARTER LOCKED');
    expect(bar).toHaveTextContent('C-UX-ANTI-SLOP · C-UX-OTHER');
    expect(bar.textContent).not.toContain('CHARTER V4');
  });

  it('shows neither a version nor a locked badge while console state is missing', () => {
    const { rerender } = render(<LockedIntentBar constraints={[]} />);

    let bar = screen.getByTestId('locked-intent-bar');
    expect(bar.textContent).not.toMatch(/CHARTER V\d+/);
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
    expect(bar.textContent?.toLowerCase()).not.toContain('immutable');

    // Constraint ids still render when passed, without inventing a version.
    rerender(<LockedIntentBar constraints={['C-UX-ANTI-SLOP']} />);
    bar = screen.getByTestId('locked-intent-bar');
    expect(bar).toHaveTextContent('C-UX-ANTI-SLOP');
    expect(bar.textContent).not.toMatch(/CHARTER V\d+/);
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
  });

  it('says no charter is recorded at version 0', () => {
    render(<LockedIntentBar intentVersion={0} constraints={[]} />);

    const bar = screen.getByTestId('locked-intent-bar');
    expect(bar).toHaveTextContent('No charter is recorded');
    expect(bar.textContent).not.toMatch(/CHARTER V\d+/);
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
    expect(bar.textContent?.toLowerCase()).not.toContain('immutable');
  });

  it('says a charter with no locked constraints has none, without claiming immutability', () => {
    render(<LockedIntentBar intentVersion={3} constraints={[]} />);

    const bar = screen.getByTestId('locked-intent-bar');
    expect(bar).toHaveTextContent('CHARTER V3');
    expect(bar).toHaveTextContent(/no locked constraints/i);
    expect(bar.textContent?.toLowerCase()).not.toContain('immutable');
    expect(bar.textContent).not.toContain('CHARTER LOCKED');
    expect(bar.textContent).not.toContain('remain immutable');
  });
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('LockedIntentBar on the state-map page', () => {
  it('takes the charter version from console state project.intent_version', async () => {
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
          return json({
            project: { id: 'prj_openclinxr', name: 'OpenClinXR', intent_version: 7 },
            viewer: { principal_id: 'wrk_engineer', role: 'worker' },
            intent: {
              purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
              constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
            },
            locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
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
      }),
    );

    render(
      <MemoryRouter initialEntries={['/map']}>
        <App />
      </MemoryRouter>,
    );

    const bar = await screen.findByTestId('locked-intent-bar');
    await waitFor(() => expect(bar).toHaveTextContent('CHARTER V7'));
    expect(bar).toHaveTextContent('CHARTER LOCKED');
    expect(bar).toHaveTextContent('CON-CLIN-03');
    expect(bar.textContent).not.toContain('CHARTER V4');
  });
});
