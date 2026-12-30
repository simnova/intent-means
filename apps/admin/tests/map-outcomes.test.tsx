import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function makeState({
  purpose,
  outcomes,
}: {
  purpose?: string;
  outcomes?: Array<{ id: string; observable: string; proof?: string }>;
}) {
  return {
    project: { id: 'prj_openclinxr', name: 'OpenClinXR' },
    viewer: { principal_id: 'wrk_engineer', role: 'worker' },
    intent: {
      ...(purpose !== undefined ? { purpose } : {}),
      constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
      ...(outcomes !== undefined ? { outcomes } : {}),
    },
    locked_constraints: [{ id: 'CON-CLIN-03', invariant: 'comfort' }],
    bounded_contexts: [],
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

function renderMap(state: ReturnType<typeof makeState>) {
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

describe('state map outcomes', () => {
  it('shows two distinct outcomes in server order with ID and observable', async () => {
    renderMap(
      makeState({
        purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
        outcomes: [
          {
            id: 'O-EXAM-REPEATABLE',
            observable: 'A learner can repeat the same exam flow without staff setup.',
          },
          {
            id: 'O-EVIDENCE-VISIBLE',
            observable: 'An instructor can see what happened after the session.',
          },
        ],
      }),
    );

    const card = await screen.findByTestId('state-map-outcomes');
    const items = within(card).getAllByTestId('state-map-outcome');
    expect(items).toHaveLength(2);
    const [first, second] = items as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent('O-EXAM-REPEATABLE');
    expect(first).toHaveTextContent('A learner can repeat the same exam flow without staff setup.');
    expect(second).toHaveTextContent('O-EVIDENCE-VISIBLE');
    expect(second).toHaveTextContent('An instructor can see what happened after the session.');
    // ID and observable are shown together in the same item.
    expect(first.textContent).toContain('O-EXAM-REPEATABLE');
    expect(first.textContent).toContain(
      'A learner can repeat the same exam flow without staff setup.',
    );

    // Purpose still renders; outcomes appear beneath it.
    const purpose = screen.getByTestId('state-map-purpose');
    expect(purpose.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows outcomes when purpose is absent', async () => {
    renderMap(
      makeState({
        outcomes: [
          {
            id: 'O-EXAM-REPEATABLE',
            observable: 'A learner can repeat the same exam flow without staff setup.',
          },
        ],
      }),
    );

    const card = await screen.findByTestId('state-map-outcomes');
    const items = within(card).getAllByTestId('state-map-outcome');
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent('O-EXAM-REPEATABLE');
    expect(items[0]).toHaveTextContent(
      'A learner can repeat the same exam flow without staff setup.',
    );
    expect(screen.queryByTestId('state-map-purpose')).toBeNull();
  });

  it('omits the outcomes section when outcomes are empty or missing', async () => {
    renderMap(
      makeState({
        purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
        outcomes: [],
      }),
    );

    await screen.findByTestId('state-map-purpose');
    expect(screen.queryByTestId('state-map-outcomes')).toBeNull();

    // Missing outcomes (property absent) is also omitted.
    renderMap(
      makeState({
        purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
      }),
    );
    await screen.findByTestId('state-map-purpose');
    expect(screen.queryByTestId('state-map-outcomes')).toBeNull();
  });

  it('shows nonblank proof as required proof under its own outcome and omits absent or blank proof', async () => {
    renderMap(
      makeState({
        purpose: 'OpenClinXR gives medical students repeatable, formative practice.',
        outcomes: [
          {
            id: 'O-EXAM-REPEATABLE',
            observable: 'A learner can repeat the same exam flow without staff setup.',
            proof:
              'OpenPencil plus multi-model design passes, then Org Engineer, Delegated Closer, and Project Owner browser flows on the real Admin UI before merge.',
          },
          {
            id: 'O-EVIDENCE-VISIBLE',
            observable: 'An instructor can see what happened after the session.',
            proof: '   ',
          },
          {
            id: 'O-REPORTS-TRUSTED',
            observable: 'A program lead can trust the weekly report without audit help.',
          },
        ],
      }),
    );

    const card = await screen.findByTestId('state-map-outcomes');
    const items = within(card).getAllByTestId('state-map-outcome');
    expect(items).toHaveLength(3);

    // Mixed outcomes keep ID and observable in server order, with or without proof.
    const [withProof, blankProof, noProof] = items as [HTMLElement, HTMLElement, HTMLElement];
    expect(withProof).toHaveTextContent('O-EXAM-REPEATABLE');
    expect(withProof).toHaveTextContent(
      'A learner can repeat the same exam flow without staff setup.',
    );
    expect(blankProof).toHaveTextContent('O-EVIDENCE-VISIBLE');
    expect(blankProof).toHaveTextContent('An instructor can see what happened after the session.');
    expect(noProof).toHaveTextContent('O-REPORTS-TRUSTED');
    expect(noProof).toHaveTextContent(
      'A program lead can trust the weekly report without audit help.',
    );

    // Nonblank proof renders once, labeled as required, under its own outcome.
    expect(screen.getAllByTestId('state-map-outcome-proof')).toHaveLength(1);
    const proof = within(withProof).getByTestId('state-map-outcome-proof');
    expect(proof).toHaveTextContent('REQUIRED PROOF');
    expect(proof).toHaveTextContent(
      'Project Owner browser flows on the real Admin UI before merge.',
    );
    expect(within(blankProof).queryByTestId('state-map-outcome-proof')).toBeNull();
    expect(within(noProof).queryByTestId('state-map-outcome-proof')).toBeNull();

    // The requirement sits beneath its outcome's ID and observable, not beside another outcome.
    const text = withProof.textContent ?? '';
    expect(text.indexOf('O-EXAM-REPEATABLE')).toBeLessThan(text.indexOf('REQUIRED PROOF'));
    expect(text.indexOf('without staff setup.')).toBeLessThan(text.indexOf('REQUIRED PROOF'));

    // A requirement is never styled as completed evidence: no green card, no
    // struck stamp, no sealed or unsealed evidence chrome on the proof itself.
    expect(card.className).not.toContain('green');
    expect(within(card).queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(proof.className).not.toMatch(/green|stamp|unsealed|sealed/);
    expect(within(proof).queryByTestId('unsealed-socket')).toBeNull();
  });
});
