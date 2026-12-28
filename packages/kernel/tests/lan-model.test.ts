import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createPgliteLanModelStore, parseLanModelMap } from '@intentmeans/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { type LanTeamServer, startLanTeamServer } from './helpers/lan-server.js';

const tmpRoots: string[] = [];
const servers: LanTeamServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined);
  }
  for (const dir of tmpRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

const FIXTURE_SCHEMA = `
CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, intent_version INTEGER NOT NULL DEFAULT 0, profile JSONB NOT NULL DEFAULT '{}');
CREATE TABLE project_repos (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, github_repo_id BIGINT NOT NULL, installation_id BIGINT NOT NULL DEFAULT 1, repo_full_name TEXT NOT NULL, default_branch TEXT NOT NULL DEFAULT 'main', enforcement_status TEXT NOT NULL DEFAULT 'notify_only');
CREATE TABLE principals (project_id TEXT NOT NULL, id TEXT NOT NULL, role TEXT NOT NULL, github_user_id BIGINT NOT NULL, PRIMARY KEY (project_id, id));
CREATE TABLE tokens (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE intent_versions (project_id TEXT NOT NULL, version INTEGER NOT NULL, purpose TEXT NOT NULL, end_state TEXT NOT NULL, outcomes JSONB NOT NULL, constraints JSONB NOT NULL, forbidden JSONB NOT NULL, unlocked JSONB NOT NULL, actor_id TEXT NOT NULL, PRIMARY KEY (project_id, version));
CREATE TABLE decisions (project_id TEXT NOT NULL, id TEXT NOT NULL, outcome_id TEXT NOT NULL, surface TEXT, constraint_ids JSONB NOT NULL DEFAULT '[]', status TEXT NOT NULL, question TEXT NOT NULL, budget JSONB, contenders JSONB NOT NULL DEFAULT '[]', provisional_contender_id TEXT, verdict JSONB, triggers JSONB NOT NULL DEFAULT '[]', supersedes_id TEXT, external_ref TEXT, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (project_id, id));
CREATE TABLE evidence (project_id TEXT NOT NULL, id TEXT NOT NULL, github_repo_id BIGINT, head_sha TEXT, target_type TEXT NOT NULL, target_id TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'agent_harness', kind TEXT NOT NULL DEFAULT 'test', uri TEXT NOT NULL, result TEXT NOT NULL, actor_id TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (project_id, id));
CREATE TABLE bounded_contexts (project_id TEXT NOT NULL, context_key TEXT NOT NULL, name TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '', watch_paths JSONB NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', PRIMARY KEY (project_id, context_key));
CREATE TABLE events (id BIGSERIAL PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT, payload JSONB NOT NULL DEFAULT '{}', at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE pr_evaluations (github_repo_id BIGINT NOT NULL, pr_number INTEGER NOT NULL, project_id TEXT NOT NULL, outcome_id TEXT, pr_state TEXT NOT NULL DEFAULT 'open', head_branch TEXT, base_branch TEXT, scope_status TEXT, proof_status TEXT, PRIMARY KEY (github_repo_id, pr_number));
`;

async function createModelDb(): Promise<string> {
  const dir = makeTmpDir('lan-model-db-');
  const db = new PGlite(dir);
  await db.waitReady;
  await db.exec(FIXTURE_SCHEMA);
  const q = async (sql: string, params: unknown[] = []) => db.query(sql, params);
  await q(
    `INSERT INTO projects (id, name, intent_version, profile) VALUES
     ('prj_test','Test Project',1,$1::jsonb),('prj_prop','Proposal Project',1,$2::jsonb)`,
    [
      JSON.stringify({
        surfaces: [
          { id: 'surf-1', accepted_kinds: ['test'], metrics_schema: [] },
          { id: 'surf-2', accepted_kinds: ['test'], metrics_schema: [] },
        ],
      }),
      JSON.stringify({
        surfaces: [{ id: 'surf-p', accepted_kinds: ['test'], metrics_schema: [] }],
      }),
    ],
  );
  await q(
    `INSERT INTO project_repos (id, project_id, github_repo_id, repo_full_name) VALUES
     ('repo_test','prj_test',111,'owner/TestRepo'),
     ('repo_cloud','prj_test',222,'owner/CloudRepo'),
     ('repo_prop','prj_prop',333,'owner/PropRepo')`,
  );
  await q(
    `INSERT INTO principals (project_id, id, role, github_user_id) VALUES
     ('prj_test','own_test','owner',9001),
     ('prj_test','wrk_test','worker',9002),
     ('prj_prop','own_prop','owner',9101),
     ('prj_prop','wrk_prop','worker',9102)`,
  );
  await q(
    `INSERT INTO tokens (id, project_id, principal_id, token_hash) VALUES ('tok1','prj_test','own_test','SECRET_TOKEN_HASH_SHOULD_NOT_LEAK')`,
  );
  await q(
    `INSERT INTO intent_versions (project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id) VALUES
     ($1,1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,'own_test')`,
    [
      'prj_test',
      'Test purpose',
      'Test end state',
      JSON.stringify([
        {
          id: 'OUT-1',
          definition_sha256: 'def-out-1',
          status: 'active',
          domain: 'runtime',
          surface: 'surf-1',
          observable: 'Outcome one is observable',
          proof: 'tests',
          watch_paths: [
            { prefix: 'src/a/', github_repo_id: 111 },
            { prefix: 'cloud/', github_repo_id: 222 },
          ],
        },
        {
          id: 'OUT-2',
          definition_sha256: 'def-out-2',
          status: 'active',
          domain: 'runtime',
          surface: 'surf-1',
          observable: 'Outcome two is observable',
          watch_paths: [{ prefix: 'src/b/', github_repo_id: 111 }],
        },
      ]),
      JSON.stringify([
        {
          id: 'CON-1',
          definition_sha256: 'def-con-1',
          status: 'active',
          surface: 'surf-1',
          invariant: 'Must not break outcome one',
          blocks_merge: true,
          watch_paths: [{ prefix: 'src/a/', github_repo_id: 111 }],
        },
      ]),
      JSON.stringify(['never do x']),
      JSON.stringify(['may do y']),
    ],
  );
  await q(
    `INSERT INTO intent_versions (project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id) VALUES
     ('prj_prop',1,'Worker proposed purpose','Prop end',$1::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'wrk_prop')`,
    [
      JSON.stringify([
        {
          id: 'OUT-P',
          status: 'active',
          observable: 'Proposal outcome',
          watch_paths: [{ prefix: 'src/p/', github_repo_id: 333 }],
        },
      ]),
    ],
  );
  await q(
    `INSERT INTO decisions (project_id, id, outcome_id, surface, constraint_ids, status, question, contenders, provisional_contender_id) VALUES
     ('prj_test','D-1','OUT-1','surf-1',$1::jsonb,'awaiting_real_surface','Which means for OUT-1?',$2::jsonb,'D-1:opt-1')`,
    [
      JSON.stringify(['CON-1']),
      JSON.stringify([
        {
          id: 'D-1:opt-1',
          label: 'Option A',
          github_repo_id: 111,
          ref: 'main',
          ref_verified: true,
        },
        {
          id: 'D-1:opt-2',
          label: 'Option B',
          github_repo_id: 222,
          ref: 'main',
          ref_verified: true,
        },
      ]),
    ],
  );
  await q(
    `INSERT INTO evidence (project_id, id, github_repo_id, target_type, target_id, uri, result, actor_id) VALUES
     ('prj_test','ev-1',111,'outcome','OUT-1','https://example.test/ev1','pass','wrk_test'),
     ('prj_test','ev-2',111,'contender','D-1:opt-1','https://example.test/ev2','partial','wrk_test')`,
  );
  await q(
    `INSERT INTO bounded_contexts (project_id, context_key, name, purpose, watch_paths) VALUES ('prj_test','ctx-a','Context A','Purpose A',$1::jsonb)`,
    [JSON.stringify(['src/a/**'])],
  );
  await q(`INSERT INTO events (project_id, kind, payload) VALUES ('prj_test','note',$1::jsonb)`, [
    JSON.stringify({
      kind: 'means',
      means_key: 'ship-it',
      message: 'old method',
      source_ref: 'a',
      status: 'active',
    }),
  ]);
  await q(`INSERT INTO events (project_id, kind, payload) VALUES ('prj_test','note',$1::jsonb)`, [
    JSON.stringify({ kind: 'adaptation', message: 'not means' }),
  ]);
  await q(`INSERT INTO events (project_id, kind, payload) VALUES ('prj_test','note',$1::jsonb)`, [
    JSON.stringify({
      kind: 'means',
      means_key: 'ship-it',
      message: 'new method',
      source_ref: 'b',
      status: 'active',
      activities: ['edit'],
    }),
  ]);
  await q(`INSERT INTO events (project_id, kind, payload) VALUES ('prj_test','note',$1::jsonb)`, [
    JSON.stringify({
      kind: 'means',
      means_key: 'dead-key',
      message: 'gone',
      source_ref: 'c',
      status: 'retired',
    }),
  ]);
  await q(
    `INSERT INTO pr_evaluations (github_repo_id, pr_number, project_id, outcome_id, head_branch, base_branch) VALUES (111,7,'prj_test','OUT-1','feat/x','main')`,
  );
  await db.close();
  return dir;
}

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

async function api(
  url: string,
  pathname: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<ApiResult> {
  const headers = new Headers();
  if (init.token !== undefined) headers.set('authorization', `Bearer ${init.token}`);
  let body: string | undefined;
  if (init.body !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.body);
  }
  const response = await fetch(`${url}${pathname}`, {
    method: init.method ?? 'GET',
    headers,
    body,
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

async function startWithModel(modelDb: string) {
  const dataDir = makeTmpDir('lan-model-data-');
  writeFileSync(
    path.join(dataDir, 'model-map.json'),
    JSON.stringify({
      version: 1,
      projects: {
        testproj: { modelProjectId: 'prj_test', repoFullName: null },
        cloudproj: { modelProjectId: 'prj_test', repoFullName: 'owner/CloudRepo' },
        propproj: { modelProjectId: 'prj_prop', repoFullName: null },
      },
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  const server = await startLanTeamServer({
    dataDir,
    port: 0,
    modelDb,
    seedProjects: ['testproj', 'cloudproj', 'propproj'],
  });
  servers.push(server);
  const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
  return { server, dataDir, url: server.url, ownerToken };
}

async function joinWorker(url: string, ownerToken: string) {
  const pairing = await api(url, '/api/lan/pair', { method: 'POST', token: ownerToken, body: {} });
  expect(pairing.status).toBe(201);
  const exchange = await api(url, '/api/lan/pair/exchange', {
    method: 'POST',
    body: {
      code: pairing.body.code,
      nodeName: 'worker-mac',
      hostname: 'worker-host',
      platform: 'darwin',
      arch: 'arm64',
      agents: [],
    },
  });
  expect(exchange.status).toBe(201);
  return { nodeId: exchange.body.nodeId as string, token: exchange.body.token as string };
}

async function createTaskWithPr(url: string, token: string) {
  const created = await api(url, '/api/lan/projects/testproj/tasks', {
    method: 'POST',
    token,
    body: {
      title: 'Do outcome work',
      intentId: 'INT-TEST-1',
      description: 'See https://github.com/owner/TestRepo/pull/42 for context',
      resultSummary: 'done, PR https://github.com/owner/TestRepo/pull/43',
      filesHint: ['src/a/file.ts'],
    },
  });
  expect(created.status).toBe(201);
  return created.body.task as { id: string };
}

describe('LAN full-model routes', { timeout: 30_000 }, () => {
  it('requires auth, returns owner-approved intent, and never leaks model secrets', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);

    const unauthenticated = await api(url, '/api/lan/projects/testproj/model');
    expect(unauthenticated.status).toBe(401);

    const worker = await joinWorker(url, ownerToken);
    const summary = await api(url, '/api/lan/projects/testproj/model', { token: worker.token });
    expect(summary.status).toBe(200);
    expect(summary.body.approved).toBe(true);
    expect(summary.body.approvalStatus).toBe('approved');
    const intent = summary.body.intent as Record<string, unknown>;
    expect(intent.purpose).toBe('Test purpose');
    expect(intent.endState).toBe('Test end state');
    expect(intent.forbidden).toEqual(['never do x']);
    const outcomes = intent.outcomes as Array<Record<string, unknown>>;
    expect(outcomes.map((o) => o.id)).toEqual(['OUT-1', 'OUT-2']);
    expect(outcomes[0]?.codePaths).toEqual(['src/a/', 'cloud/']);

    const serialized = JSON.stringify(summary.body);
    expect(serialized).not.toContain('SECRET_TOKEN_HASH_SHOULD_NOT_LEAK');
    expect(serialized).not.toContain('9001');
    expect(serialized).not.toContain('token_hash');

    const proposal = await api(url, '/api/lan/projects/propproj/model', { token: worker.token });
    expect(proposal.status).toBe(200);
    expect(proposal.body.approved).toBe(false);
    expect(proposal.body.approvalStatus).toBe('proposal');

    const cloud = await api(url, '/api/lan/projects/cloudproj/model', { token: worker.token });
    const cloudOutcomes = (cloud.body.intent as Record<string, unknown>).outcomes as Array<
      Record<string, unknown>
    >;
    expect(cloudOutcomes.map((o) => o.id)).toEqual(['OUT-1']);
    expect(cloudOutcomes[0]?.codePaths).toEqual(['cloud/']);
  });

  it('serves outcome detail, means (decisions + normalized operating means), and evidence', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);

    const outcome = await api(url, '/api/lan/projects/testproj/model/outcomes/OUT-1', {
      token: worker.token,
    });
    expect(outcome.status).toBe(200);
    expect((outcome.body.outcome as Record<string, unknown>).id).toBe('OUT-1');
    expect((outcome.body.decisions as unknown[]).length).toBe(1);
    expect((outcome.body.evidence as Array<Record<string, unknown>>).map((e) => e.id)).toEqual([
      'ev-1',
      'ev-2',
    ]);
    expect((outcome.body.constraints as Array<Record<string, unknown>>)[0]?.id).toBe('CON-1');
    expect(outcome.body.codePaths).toEqual(['src/a/', 'cloud/']);

    const missing = await api(url, '/api/lan/projects/testproj/model/outcomes/OUT-NOPE', {
      token: worker.token,
    });
    expect(missing.status).toBe(404);

    const means = await api(url, '/api/lan/projects/testproj/model/means', { token: worker.token });
    expect(means.status).toBe(200);
    const operating = means.body.operatingMeans as Array<Record<string, unknown>>;
    expect(operating).toHaveLength(1);
    expect(operating[0]?.means_key).toBe('ship-it');
    expect(operating[0]?.message).toBe('new method');
    expect(operating[0]?.standing).toBe('provisional');

    const evidence = await api(url, '/api/lan/projects/testproj/model/evidence', {
      token: worker.token,
    });
    expect(evidence.status).toBe(200);
    expect((evidence.body.evidence as unknown[]).length).toBe(2);
  });

  it('lets workers link tasks, navigates task context, and never changes approval', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);
    const task = await createTaskWithPr(url, worker.token);

    // Worker intent writes stay owner-only (existing LAN intent route).
    const intentWrite = await api(url, '/api/lan/projects/testproj/intent', {
      method: 'POST',
      token: worker.token,
      body: { content: 'hijack', status: 'approved' },
    });
    expect(intentWrite.status).toBe(403);

    // Approval smuggling through links is rejected for every role.
    const smuggle = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PUT',
      token: worker.token,
      body: { approvalStatus: 'approved', outcomeIds: ['OUT-1'] },
    });
    expect(smuggle.status).toBe(400);

    const invalidRef = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PUT',
      token: worker.token,
      body: { outcomeIds: ['OUT-DOES-NOT-EXIST'] },
    });
    expect(invalidRef.status).toBe(400);

    const linked = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PUT',
      token: worker.token,
      body: {
        outcomeIds: ['OUT-1'],
        decisionIds: ['D-1'],
        meansKeys: ['ship-it'],
        evidenceIds: ['ev-1'],
        pullRequests: ['https://github.com/owner/TestRepo/pull/99'],
        codePaths: ['src/a/'],
        intentLabel: 'INT-TEST-1',
      },
    });
    expect(linked.status).toBe(200);

    const context = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/context`, {
      token: worker.token,
    });
    expect(context.status).toBe(200);
    expect(context.body.intentLabel).toBe('INT-TEST-1');
    const parentIntent = context.body.parentIntent as Record<string, unknown>;
    expect(parentIntent.purpose).toBe('Test purpose');
    expect(context.body.approvalStatus).toBe('approved');
    expect(context.body.approved).toBe(true);
    expect((context.body.outcomes as Array<Record<string, unknown>>).map((o) => o.id)).toContain(
      'OUT-1',
    );
    expect((context.body.decisions as Array<Record<string, unknown>>).map((d) => d.id)).toContain(
      'D-1',
    );
    expect(
      (context.body.operatingMeans as Array<Record<string, unknown>>).map((m) => m.means_key),
    ).toEqual(['ship-it']);
    expect((context.body.evidence as Array<Record<string, unknown>>).map((e) => e.id)).toContain(
      'ev-1',
    );
    expect(context.body.pullRequests).toEqual([
      'https://github.com/owner/TestRepo/pull/99',
      'https://github.com/owner/TestRepo/pull/42',
      'https://github.com/owner/TestRepo/pull/43',
    ]);
    expect(context.body.codePaths).toContain('src/a/');
  });

  it('persists task links across a server restart on the same data dir', async () => {
    const modelDb = await createModelDb();
    const first = await startWithModel(modelDb);
    const task = await createTaskWithPr(first.url, first.ownerToken);
    const linked = await api(first.url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PUT',
      token: first.ownerToken,
      body: { outcomeIds: ['OUT-2'], pullRequests: ['https://github.com/owner/TestRepo/pull/7'] },
    });
    expect(linked.status).toBe(200);

    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);

    const restarted = await startLanTeamServer({
      dataDir: first.dataDir,
      port: 0,
      modelDb,
      seedProjects: ['testproj', 'cloudproj', 'propproj'],
    });
    servers.push(restarted);
    const context = await api(
      restarted.url,
      `/api/lan/projects/testproj/tasks/${task.id}/context`,
      { token: first.ownerToken },
    );
    expect(context.status).toBe(200);
    const links = context.body.links as Record<string, unknown>;
    expect(links.outcomeIds).toEqual(['OUT-2']);
    expect(links.pullRequests).toEqual(['https://github.com/owner/TestRepo/pull/7']);
  });

  it('behaves exactly as before without a model db (model routes 404, task context still works)', async () => {
    const dataDir = makeTmpDir('lan-model-absent-');
    const server = await startLanTeamServer({
      dataDir,
      port: 0,
      seedProjects: ['openclinxr'],
    });
    servers.push(server);
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();

    const projects = await api(server.url, '/api/lan/projects', { token: ownerToken });
    expect(projects.status).toBe(200);

    const unauthenticated = await api(server.url, '/api/lan/projects/openclinxr/model');
    expect(unauthenticated.status).toBe(401);

    const model = await api(server.url, '/api/lan/projects/openclinxr/model', {
      token: ownerToken,
    });
    expect(model.status).toBe(404);
    expect(model.body.error).toBe('MODEL_NOT_CONFIGURED');

    const created = await api(server.url, '/api/lan/projects/openclinxr/tasks', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Plain task', intentId: 'INT-PLAIN' },
    });
    expect(created.status).toBe(201);
    const taskId = (created.body.task as { id: string }).id;
    const context = await api(server.url, `/api/lan/projects/openclinxr/tasks/${taskId}/context`, {
      token: ownerToken,
    });
    expect(context.status).toBe(200);
    expect(context.body.parentIntent).toBeNull();
    expect(context.body.approved).toBe(false);
  });
});

describe('LAN writable model store (decisions + evidence)', { timeout: 30_000 }, () => {
  const contenders = [
    { id: 'D-NEW:opt-1', label: 'Option A', github_repo_id: 111, ref: 'main', ref_verified: true },
    { id: 'D-NEW:opt-2', label: 'Option B', github_repo_id: 222, ref: 'main', ref_verified: true },
  ];

  it('lets a worker create a provisional decision, reads it back everywhere, and links the task', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);
    const task = await createTaskWithPr(url, worker.token);

    const created = await api(url, '/api/lan/projects/testproj/decisions', {
      method: 'POST',
      token: worker.token,
      body: {
        outcomeId: 'OUT-1',
        question: 'Which means for the new cage match?',
        constraintIds: ['CON-1'],
        contenders,
        provisionalContenderId: 'D-NEW:opt-1',
        triggers: ['on_ttl'],
        externalRef: 'cage-1',
        taskId: task.id,
      },
    });
    expect(created.status).toBe(201);
    const decision = created.body.decision as Record<string, unknown>;
    expect(decision.id).toMatch(/^D-OUT-1-/);
    expect(decision.status).toBe('open');
    expect(decision.surface).toBe('surf-1');
    expect(decision.version).toBe(1);
    expect(decision.provisionalContenderId).toBe('D-NEW:opt-1');
    expect(decision.constraintIds).toEqual(['CON-1']);

    const means = await api(url, '/api/lan/projects/testproj/model/means', { token: worker.token });
    expect((means.body.decisions as Array<Record<string, unknown>>).map((d) => d.id)).toContain(
      decision.id,
    );

    const outcome = await api(url, '/api/lan/projects/testproj/model/outcomes/OUT-1', {
      token: worker.token,
    });
    expect((outcome.body.decisions as Array<Record<string, unknown>>).map((d) => d.id)).toContain(
      decision.id,
    );

    const summary = await api(url, '/api/lan/projects/testproj/model', { token: worker.token });
    expect((summary.body.counts as Record<string, unknown>).decisions).toBe(2);

    const links = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      token: worker.token,
    });
    const stored = links.body.links as Record<string, unknown>;
    expect(stored.decisionIds).toContain(decision.id);
    expect(stored.outcomeIds).toContain('OUT-1');

    const context = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/context`, {
      token: worker.token,
    });
    expect((context.body.decisions as Array<Record<string, unknown>>).map((d) => d.id)).toContain(
      decision.id,
    );
  });

  it('validates outcome, constraints, surface, and provisional contender on create/update', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);

    const unknownOutcome = await api(url, '/api/lan/projects/testproj/decisions', {
      method: 'POST',
      token: worker.token,
      body: { outcomeId: 'OUT-NOPE', question: 'Q?', contenders },
    });
    expect(unknownOutcome.status).toBe(400);

    const unknownConstraint = await api(url, '/api/lan/projects/testproj/decisions', {
      method: 'POST',
      token: worker.token,
      body: { outcomeId: 'OUT-1', question: 'Q?', constraintIds: ['CON-NOPE'], contenders },
    });
    expect(unknownConstraint.status).toBe(400);

    const badSurface = await api(url, '/api/lan/projects/testproj/decisions', {
      method: 'POST',
      token: worker.token,
      body: { outcomeId: 'OUT-1', question: 'Q?', surface: 'no-such-surface', contenders },
    });
    expect(badSurface.status).toBe(400);
    expect(String(badSurface.body.message)).toContain('surface');

    const badProvisional = await api(url, '/api/lan/projects/testproj/decisions', {
      method: 'POST',
      token: worker.token,
      body: {
        outcomeId: 'OUT-1',
        question: 'Q?',
        contenders,
        provisionalContenderId: 'D-NEW:opt-9',
      },
    });
    expect(badProvisional.status).toBe(400);

    const alias = await api(url, '/api/lan/projects/testproj/means', {
      method: 'POST',
      token: worker.token,
      body: {
        id: 'D-ALIAS',
        outcomeId: 'OUT-2',
        surface: 'surf-2',
        question: 'Alias route works?',
        contenders: [{ id: 'D-ALIAS:opt-1', label: 'Only' }],
      },
    });
    expect(alias.status).toBe(201);
    expect((alias.body.decision as Record<string, unknown>).surface).toBe('surf-2');
  });

  it('blocks worker certification, verdicts, and certified-decision edits with a proposal hint; owner may certify', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);

    const certifyAttempt = await api(url, '/api/lan/projects/testproj/decisions', {
      method: 'POST',
      token: worker.token,
      body: { outcomeId: 'OUT-1', question: 'Q?', status: 'certified', contenders },
    });
    expect(certifyAttempt.status).toBe(403);
    expect(String(certifyAttempt.body.message)).toContain('intent-proposals');
    expect(String(certifyAttempt.body.message)).toContain('high_risk_means');

    const verdictAttempt = await api(url, '/api/lan/projects/testproj/decisions', {
      method: 'POST',
      token: worker.token,
      body: {
        outcomeId: 'OUT-1',
        question: 'Q?',
        verdict: { winner_id: 'D-NEW:opt-1' },
        contenders,
      },
    });
    expect(verdictAttempt.status).toBe(403);

    const retireAttempt = await api(url, '/api/lan/projects/testproj/decisions/D-1', {
      method: 'PATCH',
      token: worker.token,
      body: { expectedVersion: 1, status: 'retired' },
    });
    expect(retireAttempt.status).toBe(403);

    const verdictPatch = await api(url, '/api/lan/projects/testproj/decisions/D-1', {
      method: 'PATCH',
      token: worker.token,
      body: { expectedVersion: 1, verdict: { winner_id: 'D-1:opt-1' } },
    });
    expect(verdictPatch.status).toBe(403);

    // Owner certifies D-1; workers may then no longer touch it at all.
    const certified = await api(url, '/api/lan/projects/testproj/decisions/D-1', {
      method: 'PATCH',
      token: ownerToken,
      body: {
        expectedVersion: 1,
        status: 'certified',
        verdict: {
          winner_id: 'D-1:opt-1',
          result: 'pass',
          rationale: 'evidence',
          tier: 'agent_harness',
          actor_id: 'own_test',
          at: '2026-12-27T00:00:00.000Z',
        },
      },
    });
    expect(certified.status).toBe(200);
    expect((certified.body.decision as Record<string, unknown>).status).toBe('certified');
    expect((certified.body.decision as Record<string, unknown>).version).toBe(2);

    const workerEditCertified = await api(url, '/api/lan/projects/testproj/decisions/D-1', {
      method: 'PATCH',
      token: worker.token,
      body: { expectedVersion: 2, question: 'worker rewrite' },
    });
    expect(workerEditCertified.status).toBe(403);
    expect(String(workerEditCertified.body.message)).toContain('intent-proposals');

    // The formal path works: a high-risk-means proposal naming D-1.
    const proposal = await api(url, '/api/lan/projects/testproj/intent-proposals', {
      method: 'POST',
      token: worker.token,
      body: {
        title: 'Please certify D-1',
        rationale: 'benchmarks attached',
        proposalKind: 'high_risk_means',
        targetDecisionId: 'D-1',
      },
    });
    expect(proposal.status).toBe(201);
    const storedProposal = proposal.body.proposal as Record<string, unknown>;
    expect(storedProposal.proposalKind).toBe('high_risk_means');
    expect(storedProposal.targetDecisionId).toBe('D-1');
    expect(storedProposal.status).toBe('pending_human_approval');
  });

  it('enforces optimistic concurrency on decision updates (409 on stale versions)', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);

    const missingVersion = await api(url, '/api/lan/projects/testproj/decisions/D-1', {
      method: 'PATCH',
      token: worker.token,
      body: { question: 'no version' },
    });
    expect(missingVersion.status).toBe(400);

    const stale = await api(url, '/api/lan/projects/testproj/decisions/D-1', {
      method: 'PATCH',
      token: worker.token,
      body: { expectedVersion: 99, question: 'stale write' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.currentVersion).toBe(1);

    const updated = await api(url, '/api/lan/projects/testproj/means/D-1', {
      method: 'PATCH',
      token: worker.token,
      body: { expectedVersion: 1, question: 'Updated question?', status: 'revisit_flagged' },
    });
    expect(updated.status).toBe(200);
    expect((updated.body.decision as Record<string, unknown>).version).toBe(2);
    expect((updated.body.decision as Record<string, unknown>).question).toBe('Updated question?');
    expect((updated.body.decision as Record<string, unknown>).status).toBe('revisit_flagged');

    const replayed = await api(url, '/api/lan/projects/testproj/decisions/D-1', {
      method: 'PATCH',
      token: worker.token,
      body: { expectedVersion: 1, question: 'replay' },
    });
    expect(replayed.status).toBe(409);
    expect(replayed.body.currentVersion).toBe(2);
  });

  it('records structured evidence with definition stamping and worker governance', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);
    const task = await createTaskWithPr(url, worker.token);

    const recorded = await api(url, '/api/lan/projects/testproj/evidence', {
      method: 'POST',
      token: worker.token,
      body: {
        targetType: 'outcome',
        targetId: 'OUT-1',
        kind: 'benchmark',
        result: 'pass',
        uri: 'https://example.test/bench-1',
        repoFullName: 'owner/TestRepo',
        headSha: 'abc123',
        reviewSurface: 'automated',
        environmentTier: 'offline_ci',
        metrics: {
          summary: 'fast',
          taskId: task.id,
          prUrls: ['https://github.com/owner/TestRepo/pull/55'],
        },
        taskId: task.id,
      },
    });
    expect(recorded.status).toBe(201);
    const evidence = recorded.body.evidence as Record<string, unknown>;
    expect(evidence.id).toMatch(/^ev_[0-9a-f]+$/);
    expect(evidence.definitionSha256).toBe('def-out-1');
    expect(evidence.actorId).toBe(`lan_node_${worker.nodeId}`);
    expect(evidence.tier).toBe('agent_harness');
    expect(evidence.reviewSurface).toBe('automated');
    expect(evidence.environmentTier).toBe('offline_ci');
    expect(evidence.githubRepoId).toBe(111);

    const filtered = await api(
      url,
      '/api/lan/projects/testproj/model/evidence?targetType=outcome&targetId=OUT-1',
      { token: worker.token },
    );
    expect((filtered.body.evidence as Array<Record<string, unknown>>).map((e) => e.id)).toContain(
      evidence.id,
    );

    const outcomeDetail = await api(url, '/api/lan/projects/testproj/model/outcomes/OUT-1', {
      token: worker.token,
    });
    expect(
      (outcomeDetail.body.evidence as Array<Record<string, unknown>>).map((e) => e.id),
    ).toContain(evidence.id);

    const links = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      token: worker.token,
    });
    const storedLinks = links.body.links as Record<string, unknown>;
    expect(storedLinks.evidenceIds).toContain(evidence.id);
    expect(storedLinks.pullRequests).toContain('https://github.com/owner/TestRepo/pull/55');

    const contenderEvidence = await api(url, '/api/lan/projects/testproj/evidence', {
      method: 'POST',
      token: worker.token,
      body: {
        targetType: 'contender',
        targetId: 'D-1:opt-1',
        kind: 'test',
        result: 'partial',
        uri: 'https://example.test/contender-1',
      },
    });
    expect(contenderEvidence.status).toBe(201);

    const unknownTarget = await api(url, '/api/lan/projects/testproj/evidence', {
      method: 'POST',
      token: worker.token,
      body: {
        targetType: 'outcome',
        targetId: 'OUT-NOPE',
        kind: 'test',
        result: 'pass',
        uri: 'https://example.test/x',
      },
    });
    expect(unknownTarget.status).toBe(400);

    const realSurface = await api(url, '/api/lan/projects/testproj/evidence', {
      method: 'POST',
      token: worker.token,
      body: {
        targetType: 'outcome',
        targetId: 'OUT-1',
        tier: 'real_surface_verdict',
        kind: 'test',
        result: 'pass',
        uri: 'https://example.test/x',
      },
    });
    expect(realSurface.status).toBe(403);
    expect(String(realSurface.body.message)).toContain('intent-proposals');

    for (const reviewSurface of ['web_reviewed', 'headset_worn']) {
      const blocked = await api(url, '/api/lan/projects/testproj/evidence', {
        method: 'POST',
        token: worker.token,
        body: {
          targetType: 'outcome',
          targetId: 'OUT-1',
          kind: 'test',
          result: 'pass',
          uri: 'https://example.test/x',
          reviewSurface,
        },
      });
      expect(blocked.status).toBe(403);
    }

    // Owner authority: human verdict tiers/surfaces are allowed, stamped
    // with the existing owner principal (never a worker principal).
    const ownerEvidence = await api(url, '/api/lan/projects/testproj/evidence', {
      method: 'POST',
      token: ownerToken,
      body: {
        targetType: 'constraint',
        targetId: 'CON-1',
        tier: 'real_surface_verdict',
        kind: 'test',
        result: 'pass',
        uri: 'https://example.test/owner-verdict',
        reviewSurface: 'web_reviewed',
      },
    });
    expect(ownerEvidence.status).toBe(201);
    const ownerRow = ownerEvidence.body.evidence as Record<string, unknown>;
    expect(ownerRow.actorId).toBe('own_test');
    expect(ownerRow.definitionSha256).toBe('def-con-1');
    expect(ownerRow.reviewSurface).toBe('web_reviewed');
  });

  it('merges task links additively (PATCH / mode merge) without wiping existing links', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);
    const task = await createTaskWithPr(url, worker.token);

    const seeded = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PUT',
      token: worker.token,
      body: {
        outcomeIds: ['OUT-1'],
        decisionIds: ['D-1'],
        pullRequests: ['https://github.com/owner/TestRepo/pull/1'],
      },
    });
    expect(seeded.status).toBe(200);

    const merged = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PATCH',
      token: worker.token,
      body: { pullRequests: ['https://github.com/owner/TestRepo/pull/2'] },
    });
    expect(merged.status).toBe(200);
    let stored = merged.body.links as Record<string, unknown>;
    expect(stored.outcomeIds).toEqual(['OUT-1']);
    expect(stored.decisionIds).toEqual(['D-1']);
    expect(stored.pullRequests).toEqual([
      'https://github.com/owner/TestRepo/pull/1',
      'https://github.com/owner/TestRepo/pull/2',
    ]);

    const modeMerged = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PUT',
      token: worker.token,
      body: {
        mode: 'merge',
        evidenceIds: ['ev-1'],
        pullRequests: ['https://github.com/owner/TestRepo/pull/3'],
      },
    });
    expect(modeMerged.status).toBe(200);
    stored = modeMerged.body.links as Record<string, unknown>;
    expect(stored.evidenceIds).toEqual(['ev-1']);
    expect(stored.pullRequests).toContain('https://github.com/owner/TestRepo/pull/1');
    expect(stored.outcomeIds).toEqual(['OUT-1']);

    const replaced = await api(url, `/api/lan/projects/testproj/tasks/${task.id}/links`, {
      method: 'PUT',
      token: worker.token,
      body: { mode: 'replace', pullRequests: ['https://github.com/owner/TestRepo/pull/9'] },
    });
    expect(replaced.status).toBe(200);
    stored = replaced.body.links as Record<string, unknown>;
    expect(stored.pullRequests).toEqual(['https://github.com/owner/TestRepo/pull/9']);
    expect(stored.outcomeIds).toEqual(['OUT-1']);
  });

  it('serializes parallel concurrent decision + evidence writes safely', async () => {
    const modelDb = await createModelDb();
    const { url, ownerToken } = await startWithModel(modelDb);
    const worker = await joinWorker(url, ownerToken);

    const writes = Array.from({ length: 12 }, (_, index) =>
      api(url, '/api/lan/projects/testproj/decisions', {
        method: 'POST',
        token: worker.token,
        body: {
          outcomeId: index % 2 === 0 ? 'OUT-1' : 'OUT-2',
          question: `Parallel decision ${index}?`,
          contenders: [{ id: `D-PAR:opt-${index}`, label: `P${index}` }],
        },
      }),
    );
    const evidenceWrites = Array.from({ length: 6 }, (_, index) =>
      api(url, '/api/lan/projects/testproj/evidence', {
        method: 'POST',
        token: worker.token,
        body: {
          targetType: 'outcome',
          targetId: 'OUT-1',
          kind: 'test',
          result: 'pass',
          uri: `https://example.test/parallel-${index}`,
          metrics: { index },
        },
      }),
    );
    const results = await Promise.all([...writes, ...evidenceWrites]);
    for (const result of results) {
      expect(result.status).toBe(201);
    }
    const ids = new Set(
      results.slice(0, 12).map((r) => (r.body.decision as Record<string, unknown>).id),
    );
    expect(ids.size).toBe(12);

    const summary = await api(url, '/api/lan/projects/testproj/model', { token: worker.token });
    const counts = summary.body.counts as Record<string, unknown>;
    expect(counts.decisions).toBe(13);
    expect(counts.evidence).toBe(8);
  });

  it('store-level: concurrent creates through PgliteLanModelStore stay consistent', async () => {
    const modelDb = await createModelDb();
    const store = createPgliteLanModelStore(
      modelDb,
      parseLanModelMap({
        version: 1,
        projects: { testproj: { modelProjectId: 'prj_test', repoFullName: null } },
      }),
    );
    try {
      const created = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          store.createDecision(
            'testproj',
            {
              outcomeId: 'OUT-1',
              question: `Direct parallel ${index}?`,
              contenders: [{ id: `D-DIRECT:opt-${index}`, label: `D${index}` }],
            },
            { role: 'agent-worker', nodeId: `direct-node-${index}` },
          ),
        ),
      );
      expect(new Set(created.map((d) => d.id)).size).toBe(10);
      const means = await store.getMeans('testproj');
      expect(means?.decisions.length).toBe(11);
      await expect(
        store.createDecision(
          'testproj',
          { outcomeId: 'OUT-1', question: 'Q?', status: 'certified', contenders: [] },
          { role: 'agent-worker', nodeId: 'direct-node-x' },
        ),
      ).rejects.toThrowError(/intent-proposals/);
    } finally {
      await store.close();
    }
  });
});
