import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { countLanModelTables } from '../packages/kernel/dist/index.js';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(scriptsDir);
const serverScript = path.join(scriptsDir, 'lan-server.mjs');
const clientScript = path.join(scriptsDir, 'lan-client.mjs');
const modelScript = path.join(scriptsDir, 'lan-model.mjs');
const tempRoots = [];
const children = [];

function makeTempRoot(prefix) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

after(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Already exited.
    }
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function runScript(script, args, options = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
    timeout: options.timeout ?? 60000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

function runOk(script, args, options = {}) {
  const result = runScript(script, args, options);
  assert.equal(
    result.code,
    0,
    `expected success for ${path.basename(script)} ${args.join(' ')}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

async function getFreePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  assert.ok(port > 0, 'expected a free port');
  return port;
}

function startServer(args) {
  const child = spawn(process.execPath, [serverScript, ...args], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 20000);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}):\n${output}`));
    });
  });
  return { child, ready, output: () => output };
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

async function createSourceModelDb() {
  const dir = makeTempRoot('lan-model-source-');
  const db = new PGlite(dir);
  await db.waitReady;
  await db.exec(FIXTURE_SCHEMA);
  const q = (sql, params = []) => db.query(sql, params);
  await q(`INSERT INTO projects (id, name, intent_version) VALUES ('prj_test','Test Project',1)`);
  await q(
    `INSERT INTO project_repos (id, project_id, github_repo_id, repo_full_name) VALUES ('repo_test','prj_test',111,'owner/TestRepo')`,
  );
  await q(
    `INSERT INTO principals (project_id, id, role, github_user_id) VALUES ('prj_test','own_test','owner',9001),('prj_test','wrk_test','worker',9002)`,
  );
  await q(
    `INSERT INTO tokens (id, project_id, principal_id, token_hash) VALUES ('tok1','prj_test','own_test','SECRET_TOKEN_HASH_SHOULD_NOT_LEAK')`,
  );
  await q(
    `INSERT INTO intent_versions (project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id) VALUES ($1,1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,'own_test')`,
    [
      'prj_test',
      'Imported purpose',
      'Imported end state',
      JSON.stringify([
        {
          id: 'OUT-1',
          status: 'active',
          domain: 'runtime',
          surface: 'surf-1',
          observable: 'Imported outcome observable',
          watch_paths: [{ prefix: 'src/a/', github_repo_id: 111 }],
        },
      ]),
      JSON.stringify([
        {
          id: 'CON-1',
          status: 'active',
          surface: 'surf-1',
          invariant: 'Hold the line',
          watch_paths: [{ prefix: 'src/a/', github_repo_id: 111 }],
        },
      ]),
      JSON.stringify(['never do x']),
      JSON.stringify(['may do y']),
    ],
  );
  await q(
    `INSERT INTO decisions (project_id, id, outcome_id, surface, constraint_ids, status, question, contenders) VALUES ('prj_test','D-1','OUT-1','surf-1',$1::jsonb,'open','Which means?',$2::jsonb)`,
    [
      JSON.stringify(['CON-1']),
      JSON.stringify([
        { id: 'D-1:opt-1', label: 'A', github_repo_id: 111, ref: 'main', ref_verified: true },
      ]),
    ],
  );
  await q(
    `INSERT INTO evidence (project_id, id, github_repo_id, target_type, target_id, uri, result, actor_id) VALUES ('prj_test','ev-1',111,'outcome','OUT-1','https://example.test/ev1','pass','wrk_test')`,
  );
  await q(
    `INSERT INTO bounded_contexts (project_id, context_key, name, purpose, watch_paths) VALUES ('prj_test','ctx-a','Context A','Purpose A',$1::jsonb)`,
    [JSON.stringify(['src/a/**'])],
  );
  await q(`INSERT INTO events (project_id, kind, payload) VALUES ('prj_test','note',$1::jsonb)`, [
    JSON.stringify({
      kind: 'means',
      means_key: 'ship-it',
      message: 'ship by test',
      source_ref: 'fixture',
      status: 'active',
    }),
  ]);
  await db.close();
  return dir;
}

describe('lan-model CLI and server integration', () => {
  test('import copies (never opens source), preserves counts, refuses overwrite, then serves model + CLI links', async () => {
    const source = await createSourceModelDb();
    const sourceCounts = await countLanModelTables(source);
    assert.equal(sourceCounts.projects, 1);
    assert.equal(sourceCounts.decisions, 1);
    assert.equal(sourceCounts.evidence, 1);

    const dataDir = makeTempRoot('lan-model-data-');

    // Import with an explicit map; the source is copied, never opened.
    const imported = runOk(modelScript, [
      'import',
      '--source',
      source,
      '--data-dir',
      dataDir,
      '--map',
      'testproj=prj_test',
      '--json',
    ]);
    const importResult = JSON.parse(imported.stdout);
    assert.deepEqual(importResult.counts, sourceCounts);
    assert.equal(importResult.mapping.testproj.provenance.approvalStatus, 'approved');
    assert.equal(importResult.mapping.testproj.provenance.actorId, 'own_test');
    assert.ok(existsSync(path.join(dataDir, 'model-db', 'PG_VERSION')));
    assert.ok(existsSync(path.join(dataDir, 'model-map.json')));

    // The imported copy preserves every table count.
    const importedCounts = await countLanModelTables(path.join(dataDir, 'model-db'));
    assert.deepEqual(importedCounts, sourceCounts);

    // Refuses to overwrite without --replace; --replace keeps a backup.
    const refused = runScript(modelScript, [
      'import',
      '--source',
      source,
      '--data-dir',
      dataDir,
      '--map',
      'testproj=prj_test',
    ]);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /Refusing to overwrite/);

    const replaced = runOk(modelScript, [
      'import',
      '--source',
      source,
      '--data-dir',
      dataDir,
      '--map',
      'testproj=prj_test',
      '--replace',
      '--json',
    ]);
    const replaceResult = JSON.parse(replaced.stdout);
    assert.equal(replaceResult.replaced, true);
    assert.ok(replaceResult.backup && existsSync(replaceResult.backup));

    // Serve on loopback only and drive the node CLI as the owner.
    const port = await getFreePort();
    const server = startServer([
      'serve',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--data-dir',
      dataDir,
      '--projects',
      'testproj',
      '--no-tls',
    ]);
    await server.ready;
    const url = `http://127.0.0.1:${port}`;
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();
    const configPath = path.join(makeTempRoot('lan-node-config-'), 'lan-node.json');
    writeFileSync(
      configPath,
      JSON.stringify({ serverUrl: url, token: ownerToken, nodeId: 'owner', role: 'owner' }),
      { encoding: 'utf8', mode: 0o600 },
    );

    const model = JSON.parse(
      runOk(clientScript, ['--config', configPath, 'model', '--project', 'testproj', '--json'])
        .stdout,
    );
    assert.equal(model.approvalStatus, 'approved');
    assert.equal(model.intent.purpose, 'Imported purpose');
    assert.equal(model.outcomes[0].id, 'OUT-1');
    assert.ok(!JSON.stringify(model).includes('SECRET_TOKEN_HASH_SHOULD_NOT_LEAK'));

    const outcome = JSON.parse(
      runOk(clientScript, [
        '--config',
        configPath,
        'outcome',
        '--project',
        'testproj',
        '--outcome',
        'OUT-1',
        '--json',
      ]).stdout,
    );
    assert.equal(outcome.decisions[0].id, 'D-1');
    assert.equal(outcome.evidence[0].id, 'ev-1');

    const means = JSON.parse(
      runOk(clientScript, ['--config', configPath, 'means', '--project', 'testproj', '--json'])
        .stdout,
    );
    assert.equal(means.operatingMeans[0].means_key, 'ship-it');
    assert.equal(means.operatingMeans[0].standing, 'provisional');

    // Create a task through the API, then link + read its context via CLI.
    const created = await fetch(`${url}/api/lan/projects/testproj/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Imported-model task',
        intentId: 'INT-IMPORTED',
        resultSummary: 'PR https://github.com/owner/TestRepo/pull/5',
        filesHint: ['src/a/file.ts'],
      }),
    });
    assert.equal(created.status, 201);
    const task = await created.json();
    const taskId = task.task.id;

    const linked = JSON.parse(
      runOk(clientScript, [
        '--config',
        configPath,
        'task-link',
        '--project',
        'testproj',
        '--task',
        taskId,
        '--outcomes',
        'OUT-1',
        '--decisions',
        'D-1',
        '--prs',
        'https://github.com/owner/TestRepo/pull/6',
        '--json',
      ]).stdout,
    );
    assert.deepEqual(linked.links.outcomeIds, ['OUT-1']);
    assert.ok(existsSync(path.join(dataDir, 'model-links.json')));

    const context = JSON.parse(
      runOk(clientScript, [
        '--config',
        configPath,
        'task-context',
        '--project',
        'testproj',
        '--task',
        taskId,
        '--json',
      ]).stdout,
    );
    assert.equal(context.parentIntent.purpose, 'Imported purpose');
    assert.equal(context.approvalStatus, 'approved');
    assert.ok(context.outcomes.some((o) => o.id === 'OUT-1'));
    assert.ok(context.pullRequests.includes('https://github.com/owner/TestRepo/pull/5'));
    assert.ok(context.pullRequests.includes('https://github.com/owner/TestRepo/pull/6'));
    assert.ok(context.evidence.some((e) => e.id === 'ev-1'));

    // Unauthenticated model access is rejected.
    const unauthenticated = await fetch(`${url}/api/lan/projects/testproj/model`);
    assert.equal(unauthenticated.status, 401);
  });

  test('server without a model-db keeps existing behaviour (model route 404)', async () => {
    const dataDir = makeTempRoot('lan-model-absent-data-');
    const port = await getFreePort();
    const server = startServer([
      'serve',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--data-dir',
      dataDir,
      '--projects',
      'openclinxr',
      '--no-tls',
    ]);
    await server.ready;
    const url = `http://127.0.0.1:${port}`;
    const ownerToken = readFileSync(path.join(dataDir, 'owner-token.txt'), 'utf8').trim();

    const projects = await fetch(`${url}/api/lan/projects`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(projects.status, 200);

    const model = await fetch(`${url}/api/lan/projects/openclinxr/model`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(model.status, 404);
    const modelBody = await model.json();
    assert.equal(modelBody.error, 'MODEL_NOT_CONFIGURED');
  });
});
