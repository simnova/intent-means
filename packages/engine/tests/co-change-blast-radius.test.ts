import { createDb } from '@intentmeans/db';
import {
  createRuntime,
  handleHttpTool,
  OPENCLOUDXR_PROJECT_ID,
  type Runtime,
  seedOpenCloudXrModel,
} from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { hashToken } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const OPEN_CLOUDXR_REPO_ID = 1485145991;
const OWNER_TOKEN = 'co-change-blast-radius-test-token';
const HEAD_SHA = '2222222222222222222222222222222222222222';

type BlastRadius = {
  changed_file_count: number;
  crossed_context_count: number;
  crossed_bounded_contexts: Array<{ context_key: string }>;
  co_change_warnings: Array<{
    pair_id: string;
    label: string;
    touched_paths: string[];
    missing_counterparts: string[];
    parity_test_paths: string[];
    rationale: string;
  }>;
  co_change_paired_complete: string[];
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('OpenCloudXR co-change blast radius', () => {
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

  async function blastForPaths(paths: string[]): Promise<BlastRadius> {
    await seedOpenCloudXrModel(runtime);
    await runtime.db.query(
      `INSERT INTO tokens (id, project_id, principal_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        'tok_co_change_blast_radius',
        OPENCLOUDXR_PROJECT_ID,
        'own_patrick',
        hashToken(OWNER_TOKEN),
        new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      ],
    );
    await runtime.db.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status, touched_constraints, details, needs_eval
       ) VALUES ($1, 1, $2, $1, $3, 'feat/co-change-test', 'main', 3, 3, 'open', 'spill', 'pending', $4::jsonb, $5::jsonb, false)`,
      [
        OPEN_CLOUDXR_REPO_ID,
        OPENCLOUDXR_PROJECT_ID,
        HEAD_SHA,
        JSON.stringify([]),
        JSON.stringify({ changed_files: paths.map((path) => ({ path })) }),
      ],
    );

    const consoleState = await handleHttpTool(runtime, 'get_console_state', {}, auth(OWNER_TOKEN));
    expect(consoleState.status).toBe(200);
    const body = consoleState.body as {
      pull_requests: Array<{ blast_radius: BlastRadius }>;
    };
    const blast = body.pull_requests[0]?.blast_radius;
    expect(blast).toBeDefined();
    return blast!;
  }

  it('surfaces q72-wire.mjs and its parity test when wire.go is edited alone', async () => {
    const blast = await blastForPaths(['internal/transport/wire.go']);

    expect(blast.changed_file_count).toBe(1);
    expect(blast.crossed_context_count).toBe(blast.crossed_bounded_contexts.length);
    expect(blast.crossed_bounded_contexts.map((entry) => entry.context_key)).toEqual(['transport']);
    expect(blast.co_change_paired_complete).toEqual([]);
    expect(blast.co_change_warnings).toHaveLength(1);
    expect(blast.co_change_warnings[0]).toMatchObject({
      pair_id: 'opencloudxr-q72-wire-parity',
      touched_paths: ['internal/transport/wire.go'],
      missing_counterparts: ['internal/viewer/web/q72-wire.mjs'],
      parity_test_paths: ['internal/viewer/test/q72_wire_ltr.test.mjs'],
    });
    expect(blast.co_change_warnings[0]?.rationale).toContain('byte-for-byte');
  });

  it('surfaces wire.go when q72-wire.mjs is edited alone', async () => {
    const blast = await blastForPaths(['./internal/viewer/web/q72-wire.mjs']);

    expect(blast.changed_file_count).toBe(1);
    expect(blast.co_change_paired_complete).toEqual([]);
    expect(blast.co_change_warnings).toHaveLength(1);
    expect(blast.co_change_warnings[0]).toMatchObject({
      pair_id: 'opencloudxr-q72-wire-parity',
      touched_paths: ['internal/viewer/web/q72-wire.mjs'],
      missing_counterparts: ['internal/transport/wire.go'],
      parity_test_paths: ['internal/viewer/test/q72_wire_ltr.test.mjs'],
    });
  });

  it('reports paired_complete and no warning when both sides of a pair are touched', async () => {
    const blast = await blastForPaths([
      'internal/transport/wire.go',
      'internal/viewer/web/q72-wire.mjs',
    ]);

    expect(blast.changed_file_count).toBe(2);
    expect(blast.co_change_warnings).toEqual([]);
    expect(blast.co_change_paired_complete).toEqual(['opencloudxr-q72-wire-parity']);
  });

  it('is silent for paths outside every pair', async () => {
    const blast = await blastForPaths(['README.md']);

    expect(blast.changed_file_count).toBe(1);
    expect(blast.co_change_warnings).toEqual([]);
    expect(blast.co_change_paired_complete).toEqual([]);
    expect(blast.crossed_bounded_contexts).toEqual([]);
  });

  it('surfaces the audio wire and health summary counterparts together', async () => {
    const blast = await blastForPaths([
      'internal/transport/audio_wire.go',
      'internal/transport/health_summary.go',
    ]);

    expect(blast.changed_file_count).toBe(2);
    expect(blast.co_change_warnings.map((warning) => warning.pair_id)).toEqual([
      'opencloudxr-audio-wire-parity',
      'opencloudxr-health-summary-parity',
    ]);
    expect(blast.co_change_warnings.map((warning) => warning.missing_counterparts)).toEqual([
      ['internal/viewer/test/audio_wire.test.mjs'],
      ['internal/viewer/web/dashboard-helpers.mjs'],
    ]);
    expect(blast.co_change_warnings.map((warning) => warning.parity_test_paths)).toEqual([
      ['internal/viewer/test/audio_wire.test.mjs'],
      [],
    ]);
  });
});
