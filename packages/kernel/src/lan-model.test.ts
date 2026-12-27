import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { type LanTeamServer, startLanTeamServer } from './lan-team.js';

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
    `INSERT INTO projects (id, name, intent_version) VALUES ('prj_test','Test Project',1),('prj_prop','Proposal Project',1)`,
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
