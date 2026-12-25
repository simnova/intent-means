import { FakeGithubClient } from '@intentmeans/github';
import { hashToken, randomId, randomToken } from '@intentmeans/kernel';
import type { Runtime } from './runtime.js';
import {
  type SelfModelTokens,
  seedIntentMeansSelfModel,
  seedOpenClinxrDomainModel,
} from './self-model.js';

const DEMO_PROJECT_ID = 'prj_openclinxr';
const DEMO_OWNER_ID = 'own_patrick';
const DEMO_CLOSER_ID = 'cls_maya';
const DEMO_ENGINEER_ID = 'wrk_engineer';
const DEMO_SHA_PINNED = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEMO_SHA_CLEARED = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const DEMO_SHA_NEW = '8b4d110aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const DEMO_REPO_ID = 4242;
const DEMO_INSTALLATION_ID = 9001;

const PROFILE = {
  surfaces: [
    {
      id: 'quest3_worn',
      accepted_kinds: ['quest3_worn_run'],
      metrics_schema: ['fps_p99', 'hair_score', 'latency_ms'],
    },
    {
      id: 'clinical_review',
      accepted_kinds: ['clinical_signoff'],
      metrics_schema: ['rubric_score'],
    },
    { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
  ],
  scope_gate: {
    path_groups: ['packages/server/**', 'packages/db/**', 'packages/kernel/**'],
    amber_max_files: 20,
    amber_max_path_groups: 2,
    red_max_files: 50,
    protected_deletions: [],
    max_exception_ttl_hours: 168,
    max_open_scopes_per_principal: 5,
  },
  provenance_policy: { allowlisted_bots: [] },
  attention_budget: { max_open_real_surface: 5, max_pending_prs_per_surface: 10 },
};

const CONSTRAINT = {
  id: 'CON-CLIN-03',
  definition_sha256: 'clin03definitionsha256clin03definitionsha256clin03definit',
  invariant:
    'Clinical safety and optical comfort on worn Quest 3 (<18ms motion-to-photon, zero judder).',
  watch_paths: [{ github_repo_id: DEMO_REPO_ID, prefix: 'packages/kernel/' }],
  surface: 'clinical_review',
  blocks_merge: true,
  status: 'active',
};

const CONSTRAINT_POLICY = {
  id: 'CON-POLICY-01',
  definition_sha256: 'policy01definitionsha256policy01definitionsha256policy01',
  invariant: 'Keep a single pull request within 2 watched path groups.',
  watch_paths: [{ github_repo_id: DEMO_REPO_ID, prefix: 'packages/' }],
  surface: null,
  blocks_merge: false,
  status: 'active',
};

const CONSTRAINT_DB = {
  id: 'CON-DB-01',
  definition_sha256: 'db01definitionsha256db01definitionsha256db01definitionsh',
  invariant: 'Migrations stay strictly additive.',
  watch_paths: [{ github_repo_id: DEMO_REPO_ID, prefix: 'packages/db/' }],
  surface: null,
  blocks_merge: false,
  status: 'active',
};

const OUTCOME = {
  id: 'O-2',
  definition_sha256: 'o2definitionsha256o2definitionsha256o2definitionsha256o2',
  observable: 'Clinical XR compositor stays readable on worn Quest 3.',
  proof: 'Worn Quest 3 clinical check with zero judder.',
  watch_paths: [{ github_repo_id: DEMO_REPO_ID, prefix: 'packages/' }],
  surface: 'quest3_worn',
  status: 'active',
};

type DemoTokens = {
  owner: string;
  closer: string;
  engineer: string;
  agents: Record<string, string>;
  self_model: SelfModelTokens;
};

async function insertToken(runtime: Runtime, principalId: string, token: string): Promise<void> {
  await runtime.db.query(
    `INSERT INTO tokens (id, project_id, principal_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      randomId('tok'),
      DEMO_PROJECT_ID,
      principalId,
      hashToken(token),
      new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    ],
  );
}

function mintDemoTokens(): DemoTokens {
  return {
    owner: randomToken(),
    closer: randomToken(),
    engineer: randomToken(),
    agents: {
      claude: randomToken(),
      codex: randomToken(),
      grok: randomToken(),
      opencode: randomToken(),
      antigravity: randomToken(),
    },
    self_model: {
      owner: randomToken(),
      engineer: randomToken(),
    },
  };
}

async function insertDemoTokens(runtime: Runtime, tokens: DemoTokens): Promise<void> {
  await insertToken(runtime, DEMO_OWNER_ID, tokens.owner);
  await insertToken(runtime, DEMO_CLOSER_ID, tokens.closer);
  await insertToken(runtime, DEMO_ENGINEER_ID, tokens.engineer);
  await insertToken(runtime, 'wrk_claude', tokens.agents.claude!);
  await insertToken(runtime, 'wrk_codex', tokens.agents.codex!);
  await insertToken(runtime, 'wrk_grok', tokens.agents.grok!);
  await insertToken(runtime, 'wrk_opencode', tokens.agents.opencode!);
  await insertToken(runtime, 'wrk_antigravity', tokens.agents.antigravity!);
}

async function deleteDemoProject(runtime: Runtime): Promise<void> {
  const projectId = DEMO_PROJECT_ID;
  await runtime.db.query(`DELETE FROM events WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM evidence WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM pr_evaluations WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM merge_group_evaluations WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM branch_scopes WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM exceptions WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM decisions WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM intent_versions WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM glossary_terms WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM bounded_contexts WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM tokens WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM principals WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM project_repos WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM commit_checks WHERE github_repo_id = $1`, [DEMO_REPO_ID]);
}

export function seedDemoGithub(github: FakeGithubClient): void {
  github.seedUser('local-oauth', { id: 1, login: 'patrick' });
  github.seedUser('oauth-owner', { id: 1, login: 'patrick' });
  github.seedUser('oauth-closer', { id: 2, login: 'maya-chen' });
  github.seedUser('oauth-engineer', { id: 3, login: 'org-engineer' });
  github.seedRepo({
    id: DEMO_REPO_ID,
    full_name: 'simnova/OpenClinXR',
    default_branch: 'main',
    archived: false,
    adminUsers: [1],
    installationId: DEMO_INSTALLATION_ID,
  });
  for (const sha of [DEMO_SHA_PINNED, DEMO_SHA_CLEARED, DEMO_SHA_NEW, 'main']) {
    const resolved = sha === 'main' ? DEMO_SHA_PINNED : sha;
    github.refs.set(`simnova/OpenClinXR:${sha}`, resolved);
    github.trees.set(`${DEMO_REPO_ID}:${resolved}`, `tree${resolved.slice(0, 36)}`);
    github.objects.set(`${DEMO_REPO_ID}:${resolved}:packages/kernel`, {
      oid: `kern${resolved.slice(0, 36)}`,
      typename: 'tree',
    });
    github.objects.set(`${DEMO_REPO_ID}:${resolved}:packages`, {
      oid: `pack${resolved.slice(0, 36)}`,
      typename: 'tree',
    });
    github.objects.set(`${DEMO_REPO_ID}:${resolved}:packages/db`, {
      oid: `dbtr${resolved.slice(0, 36)}`,
      typename: 'tree',
    });
  }
  github.refs.set('simnova/OpenClinXR:feat/api-friction-fixes-v2', DEMO_SHA_PINNED);
  github.refs.set('simnova/OpenClinXR:arena/foveated', DEMO_SHA_PINNED);
  github.refs.set('simnova/OpenClinXR:arena/vulkan', DEMO_SHA_CLEARED);
  github.files.set('simnova/OpenClinXR#13', [
    { filename: 'packages/server/src/routes/gates.ts', status: 'modified' },
    { filename: 'packages/server/src/routes/handoff.ts', status: 'modified' },
    { filename: 'packages/db/migrations/006_add_receipts.sql', status: 'added' },
    { filename: 'packages/kernel/src/context.ts', status: 'modified' },
  ]);
  github.seedPr('simnova/OpenClinXR', 13, {
    head_sha: DEMO_SHA_PINNED,
    head_branch: 'feat/api-friction-fixes-v2',
  });
}

export async function seedDevConsole(runtime: Runtime): Promise<DemoTokens> {
  if (runtime.github instanceof FakeGithubClient) {
    seedDemoGithub(runtime.github);
  }
  const existing = await runtime.db.query(`SELECT id FROM projects WHERE id = $1`, [
    DEMO_PROJECT_ID,
  ]);
  const tokens = mintDemoTokens();
  if (existing[0]) {
    await runtime.db.query(`DELETE FROM tokens WHERE project_id = $1`, [DEMO_PROJECT_ID]);
    await insertDemoTokens(runtime, tokens);
    await seedOpenClinxrDomainModel(runtime, DEMO_PROJECT_ID);
    tokens.self_model = await seedIntentMeansSelfModel(runtime);
    return tokens;
  }

  await runtime.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO projects (id, name, intent_version, profile) VALUES ($1, $2, 1, $3::jsonb)`,
      [DEMO_PROJECT_ID, 'OpenClinXR', JSON.stringify(PROFILE)],
    );
    await tx.query(
      `INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
       VALUES ('repo_openclinxr', $1, $2, $3, 'simnova/OpenClinXR', 'main')`,
      [DEMO_PROJECT_ID, DEMO_REPO_ID, DEMO_INSTALLATION_ID],
    );
    await tx.query(
      `INSERT INTO principals (project_id, id, role, github_user_id, display_name, harness, personality)
       VALUES
         ($1, $2, 'owner', 1, 'Patrick Gidich', 'human', 'Project Owner'),
         ($1, $3, 'delegated_closer', 2, 'Dr. Maya Chen', 'human', 'Delegated Clinical Closer'),
         ($1, $4, 'worker', 3, 'Org Engineer', 'human', 'Read-only scope gate engineer')`,
      [DEMO_PROJECT_ID, DEMO_OWNER_ID, DEMO_CLOSER_ID, DEMO_ENGINEER_ID],
    );
    await tx.query(
      `UPDATE principals SET closer_scope = $3::jsonb WHERE project_id = $1 AND id = $2`,
      [
        DEMO_PROJECT_ID,
        DEMO_CLOSER_ID,
        JSON.stringify({ constraint_ids: ['CON-CLIN-03'], surfaces: ['clinical_review'] }),
      ],
    );
    const agents: Array<[string, string, string, string, string[]]> = [
      ['wrk_claude', 'claude', 'Claude', 'Careful patch author', ['code', 'review']],
      ['wrk_codex', 'codex', 'Codex', 'Fast iterative coder', ['code']],
      ['wrk_grok', 'grok', 'Grok', 'Direct implementer', ['code', 'mcp']],
      ['wrk_opencode', 'opencode', 'OpenCode', 'Terminal-native agent', ['code']],
      ['wrk_antigravity', 'antigravity', 'Antigravity', 'Exploratory agent', ['research']],
    ];
    for (const [id, agentId, name, personality, capabilities] of agents) {
      await tx.query(
        `INSERT INTO principals (
           project_id, id, role, github_user_id, agent_id, display_name, harness, model, personality, capabilities
         ) VALUES ($1, $2, 'worker', 3, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          DEMO_PROJECT_ID,
          id,
          agentId,
          name,
          agentId,
          `${agentId}-latest`,
          personality,
          JSON.stringify(capabilities),
        ],
      );
    }
    await tx.query(
      `INSERT INTO intent_versions (
         project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id
       ) VALUES ($1, 1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8)`,
      [
        DEMO_PROJECT_ID,
        'Hard Constraints stay immutable without formal amendment.',
        'Certified Means recorded in the Living Charter.',
        JSON.stringify([OUTCOME]),
        JSON.stringify([CONSTRAINT, CONSTRAINT_POLICY, CONSTRAINT_DB]),
        JSON.stringify(['silent charter mutation']),
        JSON.stringify(['advisory harness runs']),
        DEMO_OWNER_ID,
      ],
    );
    await tx.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders, version
       ) VALUES ($1, 'D-2', 'O-2', 'clinical_review', $2::jsonb, 'awaiting_real_surface', $3, $4::jsonb, $5::jsonb, 3)`,
      [
        DEMO_PROJECT_ID,
        JSON.stringify(['CON-CLIN-03']),
        'Which compositor stays readable on worn Quest 3?',
        JSON.stringify({ max_rounds: 6 }),
        JSON.stringify([
          {
            id: 'D-2:opt-1',
            label: 'Foveated OpenXR Compositor (v2.4)',
            github_repo_id: DEMO_REPO_ID,
            ref: 'arena/foveated',
            ref_verified: true,
            launch_handle: 'quest3://foveated-openxr-v2.4',
          },
          {
            id: 'D-2:opt-2',
            label: 'Native Vulkan Single-Pass Stereo',
            github_repo_id: DEMO_REPO_ID,
            ref: 'arena/vulkan',
            ref_verified: true,
            launch_handle: 'quest3://vulkan-single-pass',
          },
        ]),
      ],
    );
    await tx.query(
      `INSERT INTO pr_evaluations (
         github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
         pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status, touched_constraints, details, needs_eval
       ) VALUES ($1, 13, $2, $1, $3, 'feat/api-friction-fixes-v2', 'main', 3, 3, 'open', 'spill', 'pending', $4::jsonb, $5::jsonb, false)`,
      [
        DEMO_REPO_ID,
        DEMO_PROJECT_ID,
        DEMO_SHA_PINNED,
        JSON.stringify(['CON-POLICY-01']),
        JSON.stringify({
          diagnosis: ['SPILL amber_max_path_groups (3)'],
          summary: '3 path groups touched; limit 2',
          changed_files: [
            { path: 'packages/server/src/routes/gates.ts' },
            { path: 'packages/server/src/routes/handoff.ts' },
            { path: 'packages/db/migrations/006_add_receipts.sql' },
            { path: 'packages/kernel/src/context.ts' },
          ],
        }),
      ],
    );
    await tx.query(
      `INSERT INTO evidence (
         project_id, id, target_type, target_id, tier, kind, uri, result, actor_id, summary, github_repo_id, head_sha
       ) VALUES
         ($1, 'ev_claude_d2', 'contender', 'D-2:opt-1', 'agent_harness', 'bench', 'harness://claude/d2', 'pass', 'wrk_claude', 'Automated bench harness only', $2, $3),
         ($1, 'ev_grok_d2', 'contender', 'D-2:opt-2', 'agent_harness', 'bench', 'harness://grok/d2', 'info', 'wrk_grok', 'Automated harness only — no worn Quest 3 review', $2, $4)`,
      [DEMO_PROJECT_ID, DEMO_REPO_ID, DEMO_SHA_PINNED, DEMO_SHA_CLEARED],
    );
  });

  await insertDemoTokens(runtime, tokens);
  await seedOpenClinxrDomainModel(runtime, DEMO_PROJECT_ID);
  tokens.self_model = await seedIntentMeansSelfModel(runtime);
  return tokens;
}

export async function resetDevConsole(runtime: Runtime): Promise<DemoTokens> {
  await deleteDemoProject(runtime);
  return seedDevConsole(runtime);
}
