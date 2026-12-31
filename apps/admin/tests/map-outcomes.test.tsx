import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAdmin } from './helpers/open-admin.js';

function makeState({
  purpose,
  outcomes,
  pulls = [],
}: {
  pulls?: unknown[];
  purpose?: string;
  outcomes?: Array<{
    id: string;
    observable: string;
    proof?: string;
    status?: string;
    parent_outcome_id?: string;
    watch_paths?: unknown[];
  }>;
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
    pull_requests: pulls,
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

  it('shows each supplied outcome status beside its own outcome and treats achieved and retired proof as historical criteria', async () => {
    renderMap(
      makeState({
        outcomes: [
          {
            id: 'O-ACTIVE',
            observable: 'Active outcome needs fresh proof.',
            proof: 'Active proof must be demonstrated before settlement.',
            status: 'active',
          },
          {
            id: 'O-ACHIEVED',
            observable: 'Achieved outcome was already demonstrated.',
            proof: 'Achieved proof recorded when the outcome was met.',
            status: 'achieved',
          },
          {
            id: 'O-RETIRED',
            observable: 'Retired outcome no longer applies.',
            proof: 'Retired proof kept for historical context only.',
            status: 'retired',
          },
          {
            id: 'O-LEGACY',
            observable: 'Legacy outcome has no status field.',
            proof: 'Legacy proof still reads as required.',
          },
        ],
      }),
    );

    const card = await screen.findByTestId('state-map-outcomes');
    const items = within(card).getAllByTestId('state-map-outcome');
    expect(items).toHaveLength(4);
    const [active, achieved, retired, legacy] = items as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];

    // Each supplied status is plain text scoped to its own outcome.
    expect(within(active).getByTestId('state-map-outcome-status')).toHaveTextContent(
      'Status: active',
    );
    expect(within(achieved).getByTestId('state-map-outcome-status')).toHaveTextContent(
      'Status: achieved',
    );
    expect(within(retired).getByTestId('state-map-outcome-status')).toHaveTextContent(
      'Status: retired',
    );
    expect(within(legacy).queryByTestId('state-map-outcome-status')).toBeNull();
    expect(achieved).not.toHaveTextContent('Status: active');
    expect(retired).not.toHaveTextContent('Status: achieved');
    expect(active).not.toHaveTextContent('Status: retired');

    // Active keeps required proof; legacy missing status keeps that display.
    const activeProof = within(active).getByTestId('state-map-outcome-proof');
    expect(activeProof).toHaveTextContent('REQUIRED PROOF');
    expect(activeProof).not.toHaveTextContent('HISTORICAL CRITERIA');
    const legacyProof = within(legacy).getByTestId('state-map-outcome-proof');
    expect(legacyProof).toHaveTextContent('REQUIRED PROOF');
    expect(legacyProof).not.toHaveTextContent('HISTORICAL CRITERIA');

    // Achieved and retired proof is historical criteria, never outstanding work.
    for (const [item, proofText] of [
      [achieved, 'Achieved proof recorded when the outcome was met.'],
      [retired, 'Retired proof kept for historical context only.'],
    ] as const) {
      const proof = within(item).getByTestId('state-map-outcome-proof');
      expect(proof).toHaveTextContent('HISTORICAL CRITERIA');
      expect(proof).toHaveTextContent(proofText);
      expect(proof).not.toHaveTextContent('REQUIRED PROOF');
    }

    // Status sits beside its outcome and proof sits beneath both.
    const achievedText = achieved.textContent ?? '';
    expect(achievedText.indexOf('O-ACHIEVED')).toBeLessThan(
      achievedText.indexOf('Status: achieved'),
    );
    expect(achievedText.indexOf('Status: achieved')).toBeLessThan(
      achievedText.indexOf('HISTORICAL CRITERIA'),
    );

    // Historical proof stays plain text: no green, stamp, seal, or socket chrome.
    expect(card.className).not.toContain('green');
    expect(within(card).queryByTestId('struck-verdict-stamp')).toBeNull();
    expect(within(achieved).queryByTestId('unsealed-socket')).toBeNull();
    expect(within(retired).queryByTestId('unsealed-socket')).toBeNull();
    for (const proof of within(card).getAllByTestId('state-map-outcome-proof')) {
      expect(proof.className).not.toMatch(/green|stamp|unsealed|sealed/);
    }
  });

  it('shows nested outcomes in server order with each child naming its immediate parent', async () => {
    renderMap(
      makeState({
        outcomes: [
          {
            id: 'O-GRANDCHILD',
            observable: 'Grandchild outcome.',
            parent_outcome_id: 'O-CHILD',
          },
          {
            id: 'O-ROOT',
            observable: 'Root outcome.',
          },
          {
            id: 'O-CHILD',
            observable: 'Child outcome.',
            parent_outcome_id: 'O-ROOT',
          },
        ],
      }),
    );

    const card = await screen.findByTestId('state-map-outcomes');
    const items = within(card).getAllByTestId('state-map-outcome');
    expect(items).toHaveLength(3);
    const [grandchild, root, child] = items as [HTMLElement, HTMLElement, HTMLElement];

    // Mixed server order is preserved and each outcome appears once.
    expect(grandchild).toHaveTextContent('O-GRANDCHILD');
    expect(root).toHaveTextContent('O-ROOT');
    expect(child).toHaveTextContent('O-CHILD');
    expect(items.map((item) => item.querySelector('strong')?.textContent)).toEqual([
      'O-GRANDCHILD',
      'O-ROOT',
      'O-CHILD',
    ]);

    // Each child names its immediate parent; root has no parent label.
    expect(within(grandchild).getByTestId('state-map-outcome-parent')).toHaveTextContent(
      'Parent: O-CHILD',
    );
    expect(within(child).getByTestId('state-map-outcome-parent')).toHaveTextContent(
      'Parent: O-ROOT',
    );
    expect(within(root).queryByTestId('state-map-outcome-parent')).toBeNull();
    expect(root).not.toHaveTextContent('Parent:');
  });

  it('shows watch paths beside each outcome on /map, naming a repo known from its pull requests, including a repo-wide entry and omitting a missing list', async () => {
    renderMap(
      makeState({
        pulls: [{ github_repo_id: 5252, repo_full_name: 'simnova/intent-means' }],
        outcomes: [
          {
            id: 'O-ADMIN',
            observable: 'Admin map shows watched scope before claim.',
            proof: 'Org Engineer sees watched paths on the real Admin UI before merge.',
            status: 'active',
            watch_paths: [
              { prefix: '', github_repo_id: 5252 },
              {
                prefix: 'apps/admin/',
                github_repo_id: 5252,
              },
              { prefix: 'apps/admin/', github_repo_id: 9999 },
            ],
          },
          {
            id: 'O-OPS',
            observable: 'Operations outcome has no declared watch paths.',
            proof: 'Operations proof remains visible.',
          },
        ],
      }),
    );

    const card = await screen.findByTestId('state-map-outcomes');
    const items = within(card).getAllByTestId('state-map-outcome');
    expect(items).toHaveLength(2);
    const [admin, ops] = items as [HTMLElement, HTMLElement];

    // Proof and status preserved.
    expect(within(admin).getByTestId('state-map-outcome-status')).toHaveTextContent(
      'Status: active',
    );
    expect(within(admin).getByTestId('state-map-outcome-proof')).toHaveTextContent(
      'REQUIRED PROOF',
    );
    expect(within(admin).getByTestId('state-map-outcome-proof')).toHaveTextContent(
      'Org Engineer sees watched paths on the real Admin UI before merge.',
    );
    expect(within(ops).queryByTestId('state-map-outcome-status')).toBeNull();
    expect(within(ops).getByTestId('state-map-outcome-proof')).toHaveTextContent('REQUIRED PROOF');

    // Repo-wide empty prefix renders as all paths, named by repo.
    const adminPaths = within(admin).getAllByTestId('state-map-outcome-watch-path');
    expect(adminPaths.map((el) => el.textContent)).toEqual([
      'Watch path: simnova/intent-means · all paths',
      'Watch path: simnova/intent-means · apps/admin/',
      'Watch path: GitHub repository 9999 · apps/admin/',
    ]);

    // Identical prefixes in different repos are distinguished by name or ID.
    expect(adminPaths[1]).toHaveTextContent('simnova/intent-means · apps/admin/');
    expect(adminPaths[2]).toHaveTextContent('GitHub repository 9999 · apps/admin/');
    expect(adminPaths[1]?.textContent).not.toEqual(adminPaths[2]?.textContent);

    // Missing/omitted list renders nothing and implies no unrestricted access.
    expect(within(ops).queryByTestId('state-map-outcome-watch-paths')).toBeNull();
    expect(within(ops).queryByTestId('state-map-outcome-watch-path')).toBeNull();
    expect(ops).not.toHaveTextContent('Watch path');
    expect(ops).not.toHaveTextContent('all paths');
    expect(ops).not.toHaveTextContent('unrestricted');
  });
});
