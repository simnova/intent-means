import { createDb } from '@intentmeans/db';
import { createRuntime, handleHttpTool, type Runtime, seedDevConsole } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HEAD_SHA = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const STALE_SHA = '8b4d110aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REPO_ID = 1230462619;
const PR_NUMBER = 13;
const OTHER_HEAD_SHA = 'f00df00df00df00df00df00df00df00df00df00d';
const OTHER_REPO_ID = 999000111;
const OTHER_PR_NUMBER = 77;

type ErrorBody = { error: string; message: string };

describe('confirm_human_verdict stale-head guard', () => {
  let runtime: Runtime;

  beforeEach(async () => {
    const db = await createDb({ usePglite: true });
    runtime = createRuntime(db, new FakeGithubClient(), {
      webhookSecret: 'webhook-secret',
      autoReconcile: false,
    });
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  function confirm(token: string, body: unknown) {
    return handleHttpTool(
      runtime,
      'confirm_human_verdict',
      body,
      new Headers({ authorization: `Bearer ${token}` }),
    );
  }

  function exactBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      expected_head_sha: HEAD_SHA,
      github_repo_id: REPO_ID,
      pr_number: PR_NUMBER,
      ...overrides,
    };
  }

  it('returns ok only on an exact full-SHA match', async () => {
    const tokens = await seedDevConsole(runtime);

    const closer = await confirm(tokens.closer, exactBody());
    expect(closer.status).toBe(200);
    expect(closer.body).toEqual({ ok: true, stale: false });

    const owner = await confirm(tokens.owner, exactBody());
    expect(owner.status).toBe(200);
    expect(owner.body).toEqual({ ok: true, stale: false });
  });

  const invalidBodies: Array<[string, unknown]> = [
    ['missing expected_head_sha', { github_repo_id: REPO_ID, pr_number: PR_NUMBER }],
    ['empty expected_head_sha', exactBody({ expected_head_sha: '   ' })],
    ['non-string expected_head_sha', exactBody({ expected_head_sha: 42 })],
    ['missing github_repo_id', { expected_head_sha: HEAD_SHA, pr_number: PR_NUMBER }],
    ['missing pr_number', { expected_head_sha: HEAD_SHA, github_repo_id: REPO_ID }],
    ['non-positive github_repo_id', exactBody({ github_repo_id: 0 })],
    ['negative pr_number', exactBody({ pr_number: -1 })],
    ['fractional pr_number', exactBody({ pr_number: PR_NUMBER + 0.5 })],
    ['string github_repo_id', exactBody({ github_repo_id: String(REPO_ID) })],
    ['empty body', {}],
  ];

  for (const [name, body] of invalidBodies) {
    it(`returns VALIDATION_ERROR for ${name}`, async () => {
      const tokens = await seedDevConsole(runtime);
      const result = await confirm(tokens.closer, body);
      expect(result.status).toBe(422);
      expect((result.body as ErrorBody).error).toBe('VALIDATION_ERROR');
    });
  }

  it('returns NOT_FOUND for an unknown PR in the project', async () => {
    const tokens = await seedDevConsole(runtime);

    const unknownPr = await confirm(tokens.closer, exactBody({ pr_number: 999999 }));
    expect(unknownPr.status).toBe(404);
    expect((unknownPr.body as ErrorBody).error).toBe('NOT_FOUND');

    const unknownRepo = await confirm(tokens.closer, exactBody({ github_repo_id: 999999999 }));
    expect(unknownRepo.status).toBe(404);
    expect((unknownRepo.body as ErrorBody).error).toBe('NOT_FOUND');
  });

  it('returns NOT_FOUND for a PR belonging to another project', async () => {
    const tokens = await seedDevConsole(runtime);
    await runtime.db.query(
      `INSERT INTO projects (id, name, intent_version, profile)
       VALUES ('prj_other_confirm', 'Other Project', 0, '{}'::jsonb)`,
    );
    await runtime.db.query(
      `INSERT INTO project_repos (
         id, project_id, github_repo_id, installation_id, repo_full_name, default_branch,
         enforcement_status
       ) VALUES ($1, 'prj_other_confirm', $2, 9001, 'simnova/other-confirm', 'main', 'notify_only')`,
      ['repo_other_confirm', OTHER_REPO_ID],
    );
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status,
         touched_constraints, details, needs_eval
       ) VALUES ($1, $2, 'prj_other_confirm', $1, $3, 'feat/other', 'main', 3, 3, 'open', 'ok',
         'verified', $4::jsonb, $5::jsonb, false)`,
      [OTHER_REPO_ID, OTHER_PR_NUMBER, OTHER_HEAD_SHA, JSON.stringify([]), JSON.stringify({})],
    );

    // Even with the other project's exact head SHA, the guard must not borrow it.
    const result = await confirm(tokens.closer, {
      expected_head_sha: OTHER_HEAD_SHA,
      github_repo_id: OTHER_REPO_ID,
      pr_number: OTHER_PR_NUMBER,
    });
    expect(result.status).toBe(404);
    expect((result.body as ErrorBody).error).toBe('NOT_FOUND');
  });

  it('returns SHA_MISMATCH for a one-character SHA prefix', async () => {
    const tokens = await seedDevConsole(runtime);
    const result = await confirm(tokens.closer, exactBody({ expected_head_sha: HEAD_SHA[0] }));
    expect(result.status).toBe(422);
    expect((result.body as ErrorBody).error).toBe('SHA_MISMATCH');
    expect((result.body as ErrorBody).message).toMatch(/STALE_HEAD/);
  });

  it('returns SHA_MISMATCH for a short SHA prefix', async () => {
    const tokens = await seedDevConsole(runtime);
    const result = await confirm(
      tokens.closer,
      exactBody({ expected_head_sha: HEAD_SHA.slice(0, 7) }),
    );
    expect(result.status).toBe(422);
    expect((result.body as ErrorBody).error).toBe('SHA_MISMATCH');
    expect((result.body as ErrorBody).message).toMatch(/STALE_HEAD/);
  });

  it('returns SHA_MISMATCH for a different full SHA', async () => {
    const tokens = await seedDevConsole(runtime);
    const result = await confirm(tokens.closer, exactBody({ expected_head_sha: STALE_SHA }));
    expect(result.status).toBe(422);
    expect((result.body as ErrorBody).error).toBe('SHA_MISMATCH');
    expect((result.body as ErrorBody).message).toBe(
      'STALE_HEAD: a newer commit landed mid-review; verdict blocked',
    );
  });

  it('keeps the role check unchanged for workers', async () => {
    const tokens = await seedDevConsole(runtime);
    const result = await confirm(tokens.engineer, exactBody());
    expect(result.status).toBe(403);
    expect((result.body as ErrorBody).error).toBe('FORBIDDEN_ROLE');
  });
});
