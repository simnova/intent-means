import { createHmac } from 'node:crypto';
import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleWebhook,
  OPENCLOUDXR_PROJECT_ID,
  type Runtime,
  reconcileOnce,
  seedOpenCloudXrModel,
} from '@intentmeans/engine';
import { FakeGithubClient, type PullRequestFile } from '@intentmeans/github';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ID = 1485145991;
const INSTALLATION_ID = 9001;
const REPO_FULL_NAME = 'simnova/open-cloudxr';
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TRANSPORT_WIRE = 'internal/transport/wire.go';
const VIEWER_Q72_WIRE = 'internal/viewer/web/q72-wire.mjs';
const Q72_PAIR_ID = 'opencloudxr-q72-wire-parity';

type BlastRadius = {
  changed_file_count: number;
  crossed_context_count: number;
  crossed_bounded_contexts: Array<{ context_key: string; matched_paths: string[] }>;
  co_change_warnings: Array<{
    pair_id: string;
    touched_paths: string[];
    missing_counterparts: string[];
  }>;
  co_change_paired_complete: string[];
};

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

function signedHeaders(payload: string, delivery: string): Headers {
  return new Headers({
    'x-hub-signature-256': signGithubPayload('webhook-secret', payload),
    'x-github-delivery': delivery,
    'x-github-event': 'pull_request',
  });
}

describe('PR blast radius for renamed files', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;

  beforeEach(async () => {
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: REPO_ID,
      full_name: REPO_FULL_NAME,
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: INSTALLATION_ID,
    });
    github.trees.set(`${REPO_ID}:${HEAD_SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    runtime = createRuntime(await createDb({ usePglite: true }), github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });
    await seedOpenCloudXrModel(runtime);
    // The seeded worker has a placeholder id; bind it to the PR author used below.
    await runtime.db.query(
      `UPDATE principals SET github_user_id = 42 WHERE project_id = $1 AND id = 'wrk_engineer'`,
      [OPENCLOUDXR_PROJECT_ID],
    );
  });

  afterEach(async () => {
    await runtime.db.close();
  });

  async function evaluatePr(prNumber: number, files: PullRequestFile[]) {
    const branch = `feat/blast-radius-${prNumber}`;
    github.seedPr(REPO_FULL_NAME, prNumber, {
      head_sha: HEAD_SHA,
      head_branch: branch,
      base_branch: 'main',
      state: 'open',
      updated_at: '2026-12-24T00:00:00.000Z',
    });
    github.files.set(`${REPO_FULL_NAME}#${prNumber}`, files);
    const payload = JSON.stringify({
      action: 'opened',
      number: prNumber,
      pull_request: {
        number: prNumber,
        state: 'open',
        merged: false,
        user: { id: 42 },
        head: { sha: HEAD_SHA, ref: branch, repo: { id: REPO_ID } },
        base: { ref: 'main' },
      },
      repository: { id: REPO_ID },
      installation: { id: INSTALLATION_ID },
      sender: { id: 42 },
    });
    const delivered = await handleWebhook(
      runtime,
      payload,
      signedHeaders(payload, `d-pr-blast-radius-${prNumber}`),
    );
    expect(delivered.status).toBe(202);

    await reconcileOnce(runtime, `eval-blast-radius-${prNumber}`);

    const rows = await runtime.db.query(
      `SELECT scope_status, proof_status, details FROM pr_evaluations
       WHERE github_repo_id = $1 AND pr_number = $2`,
      [REPO_ID, prNumber],
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as {
      scope_status: string | null;
      proof_status: string | null;
      details: unknown;
    };
    const details =
      typeof row.details === 'string'
        ? (JSON.parse(row.details) as { blast_radius: BlastRadius })
        : (row.details as { blast_radius: BlastRadius });
    expect(details.blast_radius).toBeDefined();
    return { row, blastRadius: details.blast_radius };
  }

  it('counts both contexts and co-change sides for a rename across contexts', async () => {
    const { blastRadius } = await evaluatePr(1, [
      {
        filename: VIEWER_Q72_WIRE,
        status: 'renamed',
        previous_filename: TRANSPORT_WIRE,
      },
    ]);

    expect(blastRadius.changed_file_count).toBe(1);
    expect(blastRadius.crossed_context_count).toBe(2);
    expect(blastRadius.crossed_bounded_contexts.map((entry) => entry.context_key)).toEqual([
      'transport',
      'viewer',
    ]);
    expect(
      blastRadius.crossed_bounded_contexts.find((entry) => entry.context_key === 'transport')
        ?.matched_paths,
    ).toEqual([TRANSPORT_WIRE]);
    expect(
      blastRadius.crossed_bounded_contexts.find((entry) => entry.context_key === 'viewer')
        ?.matched_paths,
    ).toEqual([VIEWER_Q72_WIRE]);
    // Co-change evaluation received both paths, so the pair is complete.
    expect(blastRadius.co_change_paired_complete).toEqual([Q72_PAIR_ID]);
    expect(blastRadius.co_change_warnings).toEqual([]);
  });

  it('does not count the source path of a copied file', async () => {
    const { blastRadius } = await evaluatePr(1, [
      {
        filename: VIEWER_Q72_WIRE,
        status: 'copied',
        previous_filename: TRANSPORT_WIRE,
      },
    ]);

    expect(blastRadius.changed_file_count).toBe(1);
    expect(blastRadius.crossed_context_count).toBe(1);
    expect(blastRadius.crossed_bounded_contexts.map((entry) => entry.context_key)).toEqual([
      'viewer',
    ]);
    expect(blastRadius.co_change_paired_complete).toEqual([]);
    expect(blastRadius.co_change_warnings).toEqual([
      expect.objectContaining({
        pair_id: Q72_PAIR_ID,
        touched_paths: [VIEWER_Q72_WIRE],
        missing_counterparts: [TRANSPORT_WIRE],
      }),
    ]);
  });

  it('lists duplicate paths once while counting every changed file', async () => {
    const { blastRadius } = await evaluatePr(1, [
      {
        filename: VIEWER_Q72_WIRE,
        status: 'renamed',
        previous_filename: TRANSPORT_WIRE,
      },
      { filename: VIEWER_Q72_WIRE, status: 'modified' },
      { filename: TRANSPORT_WIRE, status: 'modified' },
    ]);

    expect(blastRadius.changed_file_count).toBe(3);
    expect(blastRadius.crossed_context_count).toBe(2);
    expect(
      blastRadius.crossed_bounded_contexts.find((entry) => entry.context_key === 'transport')
        ?.matched_paths,
    ).toEqual([TRANSPORT_WIRE]);
    expect(
      blastRadius.crossed_bounded_contexts.find((entry) => entry.context_key === 'viewer')
        ?.matched_paths,
    ).toEqual([VIEWER_Q72_WIRE]);
    expect(blastRadius.co_change_paired_complete).toEqual([Q72_PAIR_ID]);
  });

  it('leaves blast radius unchanged for a PR without renames', async () => {
    const { row, blastRadius } = await evaluatePr(1, [
      { filename: TRANSPORT_WIRE, status: 'modified' },
    ]);

    expect(blastRadius.changed_file_count).toBe(1);
    expect(blastRadius.crossed_context_count).toBe(1);
    expect(blastRadius.crossed_bounded_contexts.map((entry) => entry.context_key)).toEqual([
      'transport',
    ]);
    expect(blastRadius.co_change_paired_complete).toEqual([]);
    expect(blastRadius.co_change_warnings).toEqual([
      expect.objectContaining({
        pair_id: Q72_PAIR_ID,
        touched_paths: [TRANSPORT_WIRE],
        missing_counterparts: [VIEWER_Q72_WIRE],
      }),
    ]);
    expect(row.scope_status).not.toBeNull();
    expect(row.proof_status).not.toBeNull();
  });
});
