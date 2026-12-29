import { FakeGithubClient } from '@intentmeans/github';
import { hashToken, randomId, randomToken } from '@intentmeans/kernel';
import {
  OPENCLINXR_HEAD_SHA,
  OPENCLINXR_PROJECT_ID,
  OPENCLINXR_REPO_ID,
  OPENCLOUDXR_HEAD_SHA,
  OPENCLOUDXR_REPO_ID,
  seedOpenClinxrModelV4,
} from './openclinxr-model.js';
import openclinxrModelV4Json from './openclinxr-model-v4.json' with { type: 'json' };
import type { Runtime } from './runtime.js';
import { type SelfModelTokens, seedIntentMeansSelfModel } from './self-model.js';

const DEMO_PROJECT_ID = OPENCLINXR_PROJECT_ID;
const DEMO_OWNER_ID = 'own_patrick';
const DEMO_CLOSER_ID = 'cls_maya';
const DEMO_ENGINEER_ID = 'wrk_engineer';
const DEMO_SHA_PINNED = '2a5c992aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEMO_SHA_CLEARED = '6ffe6eeaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const DEMO_SHA_NEW = '8b4d110aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const DEMO_REPO_ID = OPENCLINXR_REPO_ID;
const DEMO_INSTALLATION_ID = 9001;

const DEMO_PR_FILES = [
  { filename: 'apps/ui-xr/src/main.ts', status: 'modified' as const },
  {
    filename: 'packages/openclinxr/xr-scene/src/built-bundle-play.ts',
    status: 'modified' as const,
  },
  {
    filename: 'docs/openclinxr/claims-consent-privacy-governance.md',
    status: 'modified' as const,
  },
  {
    filename: 'packages/openclinxr/rest/src/built-bundle-resolution.ts',
    status: 'modified' as const,
  },
];

function demoPathMatchesPrefix(path: string, prefix: string): boolean {
  const normalizedPath = path.replace(/\/+$/, '');
  if (prefix === '') return true;
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return normalizedPath === base || normalizedPath.startsWith(`${base}/`);
}

function touchedConstraintsForDemoPr(): string[] {
  const model = openclinxrModelV4Json as {
    intent: {
      constraints: Array<{
        id: string;
        status?: string;
        surface?: string | null;
        watch_paths?: Array<{ github_repo_id?: number; prefix: string }>;
      }>;
    };
  };
  const changed = DEMO_PR_FILES.map((file) => file.filename);
  return model.intent.constraints
    .filter((constraint) => {
      if (constraint.status !== 'active' || constraint.surface == null) {
        return false;
      }
      const prefixes = (constraint.watch_paths ?? [])
        .filter((entry) => entry.github_repo_id === DEMO_REPO_ID)
        .map((entry) => entry.prefix);
      return changed.some((path) => prefixes.some((prefix) => demoPathMatchesPrefix(path, prefix)));
    })
    .map((constraint) => constraint.id);
}

type DemoTokens = {
  owner: string;
  closer: string;
  engineer: string;
  agents: Record<string, string>;
  self_model: SelfModelTokens;
};

async function insertToken(runtime: Runtime, principalId: string, token: string): Promise<void> {
  await runtime.db.query(
    `INSERT INTO tokens (id, project_id, principal_id, token_hash, expires_at, issued_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      randomId('tok'),
      DEMO_PROJECT_ID,
      principalId,
      hashToken(token),
      new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      null,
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
  await runtime.db.query(`DELETE FROM project_invites WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM principals WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM self_model_seeds WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM project_repos WHERE project_id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
  await runtime.db.query(`DELETE FROM commit_checks WHERE github_repo_id = $1`, [DEMO_REPO_ID]);
  await runtime.db.query(`DELETE FROM commit_checks WHERE github_repo_id = $1`, [
    OPENCLOUDXR_REPO_ID,
  ]);
  await runtime.db.query(`DELETE FROM pr_evaluations WHERE github_repo_id = $1`, [4242]);
}

function seedRepoRefs(
  github: FakeGithubClient,
  repoId: number,
  fullName: string,
  shas: string[],
): void {
  for (const sha of shas) {
    const resolved = sha === 'main' ? shas[0]! : sha;
    github.refs.set(`${fullName}:${sha}`, resolved);
    github.trees.set(`${repoId}:${resolved}`, `tree${resolved.slice(0, 36)}`);
    github.objects.set(`${repoId}:${resolved}:apps/ui-xr`, {
      oid: `uixr${resolved.slice(0, 36)}`,
      typename: 'tree',
    });
    github.objects.set(`${repoId}:${resolved}:packages/openclinxr`, {
      oid: `ocxr${resolved.slice(0, 36)}`,
      typename: 'tree',
    });
    github.objects.set(`${repoId}:${resolved}:docs`, {
      oid: `docs${resolved.slice(0, 36)}`,
      typename: 'tree',
    });
  }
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
  github.seedRepo({
    id: OPENCLOUDXR_REPO_ID,
    full_name: 'simnova/open-cloudxr',
    default_branch: 'main',
    archived: false,
    adminUsers: [1],
    installationId: DEMO_INSTALLATION_ID,
  });
  seedRepoRefs(github, DEMO_REPO_ID, 'simnova/OpenClinXR', [
    OPENCLINXR_HEAD_SHA,
    DEMO_SHA_PINNED,
    DEMO_SHA_CLEARED,
    DEMO_SHA_NEW,
    'main',
  ]);
  seedRepoRefs(github, OPENCLOUDXR_REPO_ID, 'simnova/open-cloudxr', [OPENCLOUDXR_HEAD_SHA, 'main']);
  github.refs.set('simnova/OpenClinXR:feat/api-friction-fixes-v2', DEMO_SHA_PINNED);
  github.files.set('simnova/OpenClinXR#13', DEMO_PR_FILES);
  github.seedPr('simnova/OpenClinXR', 13, {
    head_sha: DEMO_SHA_PINNED,
    head_branch: 'feat/api-friction-fixes-v2',
  });
}

async function ensureDogfoodPullRequest(runtime: Runtime): Promise<void> {
  await runtime.db.query(
    `DELETE FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = 13`,
    [4242],
  );
  const existing = await runtime.db.query(
    `SELECT pr_number FROM pr_evaluations WHERE github_repo_id = $1 AND pr_number = 13`,
    [DEMO_REPO_ID],
  );
  if (existing[0]) {
    return;
  }
  const touchedConstraints = touchedConstraintsForDemoPr();
  await runtime.db.query(
    `INSERT INTO pr_evaluations (
       github_repo_id, pr_number, project_id, head_repo_id, head_sha, head_branch, base_branch,
       pr_author_gh_id, last_sender_gh_id, pr_state, scope_status, proof_status, touched_constraints, details, needs_eval
     ) VALUES ($1, 13, $2, $1, $3, 'feat/api-friction-fixes-v2', 'main', 3, 3, 'open', 'spill', 'pending', $4::jsonb, $5::jsonb, false)`,
    [
      DEMO_REPO_ID,
      DEMO_PROJECT_ID,
      DEMO_SHA_PINNED,
      JSON.stringify(touchedConstraints),
      JSON.stringify({
        diagnosis: ['SPILL amber_max_path_groups (3)'],
        summary: '3 path groups touched; limit 2',
        changed_files: DEMO_PR_FILES.map((file) => ({ path: file.filename })),
      }),
    ],
  );
}

export async function seedDevConsole(runtime: Runtime): Promise<DemoTokens> {
  if (runtime.github instanceof FakeGithubClient) {
    seedDemoGithub(runtime.github);
  }
  const tokens = mintDemoTokens();
  await seedOpenClinxrModelV4(runtime);
  await ensureDogfoodPullRequest(runtime);
  await runtime.db.query(`DELETE FROM tokens WHERE project_id = $1`, [DEMO_PROJECT_ID]);
  await insertDemoTokens(runtime, tokens);
  tokens.self_model = await seedIntentMeansSelfModel(runtime);
  return tokens;
}

export async function resetDevConsole(runtime: Runtime): Promise<DemoTokens> {
  await deleteDemoProject(runtime);
  return seedDevConsole(runtime);
}
