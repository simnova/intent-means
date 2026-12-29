import { afterEach, describe, expect, it, vi } from 'vitest';

type CallTool = (token: string, name: string, body: unknown) => Promise<unknown>;
const apiModule = '../src/api' + '.js';
const { callTool } = (await import(apiModule)) as { callTool: CallTool };

describe('callTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('POSTs each tool call to its endpoint with the given bearer token and exact JSON body', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/record_evidence')) {
        return new Response(
          JSON.stringify({
            evidence_id: 'ev_1',
            review_surface: 'web_reviewed',
            environment_tier: 'real',
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (url.endsWith('/v1/confirm_human_verdict')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const recordEvidenceToken = 'synthetic-token-record-evidence-aaa';
    const confirmVerdictToken = 'synthetic-token-confirm-verdict-bbb';
    const fullSha = '0123456789abcdef0123456789abcdef01234567';

    // Modeled on App.tsx: closer records evidence for a constraint on a specific PR head.
    const recordEvidenceBody = {
      target_type: 'constraint',
      target_id: 'C-UX-EVIDENCE-SCARCITY',
      github_repo_id: 5252,
      head_sha: fullSha,
      kind: 'qa_screenshot_set',
      uri: 'intentmeans://closer/5252/pull/77',
      tier: 'real_surface_verdict',
      review_surface: 'web_reviewed',
      result: 'pass',
      summary: 'Reviewed the admin surface in a real browser.',
    };

    // Modeled on App.tsx: closer re-confirms the pinned head before writing.
    const confirmVerdictBody = {
      expected_head_sha: fullSha,
      github_repo_id: 5252,
      pr_number: 77,
    };

    const recordResult = await callTool(recordEvidenceToken, 'record_evidence', recordEvidenceBody);
    const confirmResult = await callTool(
      confirmVerdictToken,
      'confirm_human_verdict',
      confirmVerdictBody,
    );

    expect(recordResult).toEqual({
      evidence_id: 'ev_1',
      review_surface: 'web_reviewed',
      environment_tier: 'real',
    });
    expect(confirmResult).toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [recordInput, recordInit] = fetchMock.mock.calls[0]!;
    expect(String(recordInput)).toBe('/v1/record_evidence');
    expect(recordInit?.method).toBe('POST');
    expect(new Headers(recordInit?.headers).get('content-type')).toBe('application/json');
    expect(new Headers(recordInit?.headers).get('authorization')).toBe(
      `Bearer ${recordEvidenceToken}`,
    );
    expect(JSON.parse(String(recordInit?.body))).toEqual(recordEvidenceBody);

    const [confirmInput, confirmInit] = fetchMock.mock.calls[1]!;
    expect(String(confirmInput)).toBe('/v1/confirm_human_verdict');
    expect(confirmInit?.method).toBe('POST');
    expect(new Headers(confirmInit?.headers).get('content-type')).toBe('application/json');
    expect(new Headers(confirmInit?.headers).get('authorization')).toBe(
      `Bearer ${confirmVerdictToken}`,
    );
    expect(JSON.parse(String(confirmInit?.body))).toEqual(confirmVerdictBody);

    // No previous token or payload leaks between sequential calls.
    expect(new Headers(confirmInit?.headers).get('authorization')).not.toBe(
      `Bearer ${recordEvidenceToken}`,
    );
    expect(JSON.parse(String(confirmInit?.body))).not.toMatchObject({ target_type: 'constraint' });
    expect(JSON.parse(String(recordInit?.body))).not.toMatchObject({ pr_number: 77 });
  });

  it('surfaces a rejected HTTP response as an error without retrying', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ message: 'Head moved; re-review required' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      callTool('synthetic-token-rejected', 'confirm_human_verdict', {
        expected_head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        github_repo_id: 5252,
        pr_number: 77,
      }),
    ).rejects.toThrow('Head moved; re-review required');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
