import { generateKeyPairSync } from 'node:crypto';
import { LiveGithubClient } from '@intentmeans/github';
import { describe, expect, it, vi } from 'vitest';

describe('M19 live-client protection audit', () => {
  it('M19: live-client audit rejects bypassable / non-strict / missing-bypass_actors / unrelated-ruleset pins', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const live = new LiveGithubClient('99', pem);
    const pin = (strict: boolean, id?: number) => ({
      type: 'required_status_checks',
      ruleset_id: id,
      parameters: {
        strict_required_status_checks_policy: strict,
        required_status_checks: [{ context: 'IntentMeans / Scope Gate', integration_id: 99 }],
      },
    });
    const other = {
      type: 'required_status_checks',
      ruleset_id: 2,
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: 'lint' }],
      },
    };
    const rest = [
      { type: 'pull_request', ruleset_id: 1 },
      { type: 'non_fast_forward', ruleset_id: 1 },
      { type: 'deletion', ruleset_id: 1 },
    ];
    const rs = (id: number, o: Record<string, unknown> = {}) => ({
      id,
      target: 'branch',
      enforcement: 'active',
      bypass_actors: [],
      conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
      rules: [],
      ...o,
    });

    const run = async (rules: unknown[], rulesets: unknown[]) => {
      vi.stubGlobal('fetch', async (u: string) => {
        const j = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
        if (u.includes('access_tokens')) return j({ token: 't' });
        if (u.includes('/protection')) return j({}, 404);
        if (u.includes('/rules/branches')) return j(rules);
        const m = u.match(/rulesets\/(\d+)$/);
        if (m) return j(rulesets.find((r) => (r as { id?: number }).id === Number(m[1])));
        return j(rulesets);
      });
      const result = await live.auditBranchProtection(1, 'a/b', 'main', 99);
      vi.unstubAllGlobals();
      return result;
    };

    const r1 = await run([pin(false, 1), other, ...rest], [rs(1), rs(2, { bypass_actors: [{}] })]);
    expect(r1.ok).toBe(false);

    const r2 = await run(rest, [
      rs(1),
      rs(3, {
        conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/heads/m?in'] } },
        rules: [pin(true)],
      }),
    ]);
    expect(r2.ok).toBe(false);

    const r3 = await run([pin(true, 1), ...rest], [rs(1)]);
    expect(r3.ok).toBe(true);
  });
});
