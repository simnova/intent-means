import { FakeGithubClient } from '@intentmeans/github';
import { hashToken, randomId } from '@intentmeans/kernel';
import type { Runtime } from './runtime.js';

export const SELF_MODEL_SEED_KEY = 'intentmeans-self-model';
export const SELF_MODEL_SEED_VERSION = 1;
export const SELF_MODEL_PROJECT_ID = 'prj_intentmeans';
export const SELF_MODEL_REPO_ID = 5252;
const SELF_MODEL_OWNER_ID = 'own_intentmeans';
const SELF_MODEL_ENGINEER_ID = 'wrk_intentmeans_engineer';
const SELF_MODEL_INSTALLATION_ID = 9002;
const SELF_MODEL_SHA = '5cf6e8b4c6eace618f74e22e8eeadef472bf3700';

export type SelfModelTokens = {
  owner: string;
  engineer: string;
};

const PROFILE = {
  surfaces: [{ id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] }],
  scope_gate: {
    path_groups: [
      'packages/kernel/**',
      'packages/engine/**',
      'packages/db/**',
      'packages/github/**',
      'apps/admin/**',
      'apps/api/**',
    ],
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

const CONSTRAINTS = [
  {
    id: 'C-UX-ANTI-SLOP',
    definition_sha256: 'cuxantislopdefinitionsha256cuxantislopdefinitionsha256cux',
    invariant:
      'Admin surfaces keep maker-tool discipline: no vanity KPIs, no gradients, glow, or glassmorphism, and no meaningless labels.',
    watch_paths: [{ github_repo_id: SELF_MODEL_REPO_ID, prefix: 'apps/admin/' }],
    surface: 'owner_review',
    blocks_merge: true,
    status: 'active',
  },
  {
    id: 'C-UX-EVIDENCE-SCARCITY',
    definition_sha256: 'cuxevidencescarcitysha256cuxevidencescarcitysha256cuxev',
    invariant:
      'Signal Green (--fi-green) is reserved for SHA-pinned human verdicts. Automated agent and CI runs stay hollow dashed AUTOMATED · UNSEALED sockets.',
    watch_paths: [{ github_repo_id: SELF_MODEL_REPO_ID, prefix: 'apps/admin/' }],
    surface: 'owner_review',
    blocks_merge: true,
    status: 'active',
  },
  {
    id: 'C-UX-NO-BORROWED-LEGITIMACY',
    definition_sha256: 'cuxnoborrowedlegitimacysha256cuxnoborrowedlegitimacysha',
    invariant:
      'Stale-Head Guard blocks applying a human verdict to an untested commit. A newer head cannot inherit an earlier seal.',
    watch_paths: [
      { github_repo_id: SELF_MODEL_REPO_ID, prefix: 'apps/admin/' },
      { github_repo_id: SELF_MODEL_REPO_ID, prefix: 'packages/engine/' },
    ],
    surface: 'owner_review',
    blocks_merge: true,
    status: 'active',
  },
  {
    id: 'C-UX-ENFORCEMENT-FLOOR',
    definition_sha256: 'cuxenforcementfloorsha256cuxenforcementfloorsha256cuxen',
    invariant:
      'Adopting IntentMeans never dilutes existing repo hooks, CI gates, ArchUnit, Biome, Knip, or AGENTS.md / CLAUDE.md rules.',
    watch_paths: [{ github_repo_id: SELF_MODEL_REPO_ID, prefix: '' }],
    surface: null,
    blocks_merge: false,
    status: 'active',
  },
];

const OUTCOMES = [
  {
    id: 'O-UX-EVOLUTIONARY',
    definition_sha256: 'ouxevolutionarysha256ouxevolutionarysha256ouxevolutionary',
    observable:
      'System, UX, and workflows evolve with real teams through design-before-code exploration and human-role browser dogfooding.',
    proof:
      'OpenPencil plus multi-model design passes, then Org Engineer, Delegated Closer, and Project Owner browser flows on the real Admin UI before merge.',
    watch_paths: [{ github_repo_id: SELF_MODEL_REPO_ID, prefix: 'apps/admin/' }],
    surface: 'owner_review',
    status: 'active',
  },
];

const SELF_MODEL_CONTEXTS = [
  {
    context_key: 'charter-intent',
    name: 'Charter & Intent',
    purpose:
      'Human-owned Durable Intent, Hard Constraints, Bounded Contexts, and Ubiquitous Language.',
    watch_paths: [
      'DESIGN.md',
      'packages/kernel/src/intent.ts',
      'packages/kernel/src/capsule.ts',
      'packages/kernel/src/domain-model.ts',
      'packages/kernel/src/types.ts',
      'packages/engine/src/domain-model.ts',
      'packages/db/**',
    ],
    owned_concepts: ['Intent', 'Bounded Context', 'Ubiquitous Language', 'Hard Constraint'],
    upstream_contexts: [],
    downstream_contexts: [
      'means-cage-match',
      'evidence-attestation',
      'scope-gate-github',
      'agent-personas-mcp',
      'admin-surface',
    ],
  },
  {
    context_key: 'means-cage-match',
    name: 'Means & Cage Match',
    purpose: 'Provisional Means, Decisions, Contenders, and Cage Match comparisons.',
    watch_paths: [
      'packages/kernel/src/decision.ts',
      'packages/engine/src/decisions.ts',
      'packages/engine/src/tasting.ts',
    ],
    owned_concepts: ['Means', 'Contender', 'Cage Match', 'Decision'],
    upstream_contexts: ['charter-intent'],
    downstream_contexts: ['evidence-attestation', 'admin-surface'],
  },
  {
    context_key: 'evidence-attestation',
    name: 'Evidence & Attestation',
    purpose:
      'Evidence tiers, automated harness runs, SHA-pinned Sealed Human Verdicts, Delegated Closer, and Stale-Head Guard.',
    watch_paths: [
      'packages/kernel/src/path-tree-sha.ts',
      'packages/engine/src/console.ts',
      'apps/api/src/app/api/dev/stale-head/**',
    ],
    owned_concepts: [
      'Unsealed Automated Evidence',
      'Sealed Human Verdict',
      'Delegated Closer',
      'Stale-Head Guard',
    ],
    upstream_contexts: ['charter-intent', 'means-cage-match'],
    downstream_contexts: ['scope-gate-github', 'admin-surface'],
  },
  {
    context_key: 'scope-gate-github',
    name: 'Scope Gate & GitHub',
    purpose: 'PR Scope Gate, watch paths, GitHub App webhooks, and Check Runs.',
    watch_paths: [
      'packages/kernel/src/scope-gate.ts',
      'packages/kernel/src/paths.ts',
      'packages/engine/src/reconcile.ts',
      'packages/engine/src/webhook.ts',
      'packages/github/**',
    ],
    owned_concepts: ['Scope Gate', 'Watch Path', 'Check Run'],
    upstream_contexts: ['charter-intent', 'evidence-attestation'],
    downstream_contexts: ['admin-surface'],
  },
  {
    context_key: 'agent-personas-mcp',
    name: 'Agent Personas & MCP',
    purpose: 'Direct MCP server, stdio bridge, and agent personalities / capability profiles.',
    watch_paths: [
      'packages/engine/src/mcp.ts',
      'packages/engine/src/personas.ts',
      'packages/engine/src/http.ts',
      'packages/engine/src/tools.ts',
      'scripts/mcp-stdio.mjs',
      'apps/api/src/app/api/mcp/**',
      'apps/api/src/app/mcp/**',
    ],
    owned_concepts: ['Agent Persona', 'MCP', 'Capability Profile'],
    upstream_contexts: ['charter-intent'],
    downstream_contexts: ['admin-surface'],
  },
  {
    context_key: 'admin-surface',
    name: 'Admin Surface',
    purpose: 'Pure client-side Vite SPA (apps/admin) and the Field Instrument design system.',
    watch_paths: ['apps/admin/**'],
    owned_concepts: ['Field Instrument', 'Workshop Press Stamp', 'Charter', 'State Map'],
    upstream_contexts: [
      'charter-intent',
      'means-cage-match',
      'evidence-attestation',
      'scope-gate-github',
      'agent-personas-mcp',
    ],
    downstream_contexts: [],
  },
] as const;

const SELF_MODEL_GLOSSARY = [
  {
    term_key: 'intent',
    canonical_term: 'Intent',
    definition:
      'Human-owned, atomically versioned project intent: Purpose, End State, Outcomes, and Hard Constraints.',
    bounded_context_key: 'charter-intent',
    forbidden_aliases: ['prompt', 'ticket', 'backlog item', 'system prompt'],
    examples: ['Hard Constraints stay immutable without formal amendment.'],
  },
  {
    term_key: 'means',
    canonical_term: 'Means',
    definition:
      'A provisional implementation choice serving Intent. Means stay uncertified until a Sealed Human Verdict.',
    bounded_context_key: 'means-cage-match',
    forbidden_aliases: ['solution', 'the answer', 'final architecture'],
    examples: ['Foveated OpenXR Compositor remains a Means until certified.'],
  },
  {
    term_key: 'contender',
    canonical_term: 'Contender',
    definition: 'One candidate Means inside a Decision, identified as <decision_id>:opt-N.',
    bounded_context_key: 'means-cage-match',
    forbidden_aliases: ['winner', 'champion', 'selected approach'],
    examples: ['D-2:opt-1 is a Contender, not a certified Means.'],
  },
  {
    term_key: 'cage-match',
    canonical_term: 'Cage Match',
    definition:
      'A Decision with two or more Contenders and a hard round budget, awaiting real-surface comparison.',
    bounded_context_key: 'means-cage-match',
    forbidden_aliases: ['A/B test', 'bake-off without proof', 'agent vote'],
    examples: ['D-2 compares two compositor Contenders on worn Quest 3.'],
  },
  {
    term_key: 'unsealed-automated-evidence',
    canonical_term: 'Unsealed Automated Evidence',
    definition:
      'Agent harness or CI output. Advisory only. Never satisfies a merge-gating Hard Constraint or certifies a Decision.',
    bounded_context_key: 'evidence-attestation',
    forbidden_aliases: ['sealed verdict', 'human verdict', 'real-surface proof', 'green stamp'],
    examples: ['AUTOMATED · UNSEALED bench harness 160/160 has zero settlement authority.'],
  },
  {
    term_key: 'sealed-human-verdict',
    canonical_term: 'Sealed Human Verdict',
    definition:
      'A SHA-pinned real_surface_verdict recorded by a Project Owner or Delegated Closer. The only evidence that may use Signal Green.',
    bounded_context_key: 'evidence-attestation',
    forbidden_aliases: ['CI pass', 'automated evidence', 'agent harness', 'unsealed run'],
    examples: ['Dr. Maya Chen sealed CON-CLIN-03 at SHA 2a5c992.'],
  },
  {
    term_key: 'delegated-closer',
    canonical_term: 'Delegated Closer',
    definition:
      'A non-owner verifier who records Sealed Human Verdicts strictly inside owner-assigned closer_scope.',
    bounded_context_key: 'evidence-attestation',
    forbidden_aliases: ['admin', 'bot reviewer', 'agent closer'],
    examples: ['A clinical reviewer seals quest3_worn constraints without mutating Intent.'],
  },
  {
    term_key: 'project-owner',
    canonical_term: 'Project Owner',
    definition:
      'The human owner of Durable Intent, Bounded Contexts, Ubiquitous Language, exceptions, and winner selection.',
    bounded_context_key: null,
    forbidden_aliases: ['admin user', 'repo bot', 'agent owner'],
    examples: ['Only the Project Owner upserts glossary terms and Bounded Contexts.'],
  },
  {
    term_key: 'stale-head-guard',
    canonical_term: 'Stale-Head Guard',
    definition:
      'Interlock that blocks applying a human verdict to a commit other than the SHA the human reviewed.',
    bounded_context_key: 'evidence-attestation',
    forbidden_aliases: ['rebase warning', 'optional SHA check'],
    examples: ['A newer head mid-review returns STALE_HEAD and refuses the seal.'],
  },
  {
    term_key: 'scope-gate',
    canonical_term: 'Scope Gate',
    definition:
      'Two-axis PR evaluation of scope_status and proof_status, posted as IntentMeans / Scope Gate.',
    bounded_context_key: 'scope-gate-github',
    forbidden_aliases: ['linter', 'CI badge', 'code coverage gate'],
    examples: ['Amber spill means the pull request crossed the path-group budget.'],
  },
  {
    term_key: 'bounded-context',
    canonical_term: 'Bounded Context',
    definition:
      'A durable, human-owned Intent-layer boundary mapping owned concepts to watch_paths and context-map relationships.',
    bounded_context_key: 'charter-intent',
    forbidden_aliases: ['folder', 'package', 'microservice', 'team channel'],
    examples: ['admin-surface owns apps/admin/** and the Field Instrument design system.'],
  },
  {
    term_key: 'agent-persona',
    canonical_term: 'Agent Persona',
    definition:
      'An announced coding-agent identity with harness, personality, and capability profile. Always rendered as automated and unsealed.',
    bounded_context_key: 'agent-personas-mcp',
    forbidden_aliases: ['human reviewer', 'Delegated Closer', 'Project Owner'],
    examples: ['Claude, Codex, Grok, OpenCode, and Antigravity announce personas over MCP.'],
  },
] as const;

const OPENCLINXR_CONTEXTS = [
  {
    context_key: 'clinical-xr',
    name: 'Clinical XR',
    purpose: 'Worn Quest 3 clinical compositor and optical comfort.',
    watch_paths: ['packages/kernel/**'],
    owned_concepts: ['compositor', 'judder', 'chart legibility'],
    upstream_contexts: [],
    downstream_contexts: ['scope-policy'],
  },
  {
    context_key: 'scope-policy',
    name: 'Scope Policy',
    purpose: 'Path-group budgets and watched package boundaries.',
    watch_paths: ['packages/server/**', 'packages/db/**'],
    owned_concepts: ['path group', 'amber spill'],
    upstream_contexts: ['clinical-xr'],
    downstream_contexts: [],
  },
];

const OPENCLINXR_GLOSSARY = [
  {
    term_key: 'sealed-human-verdict',
    canonical_term: 'Sealed Human Verdict',
    definition: 'SHA-pinned real-surface verdict. Automated runs stay unsealed.',
    bounded_context_key: 'clinical-xr',
    forbidden_aliases: ['sealed verdict for CI', 'agent pass'],
    examples: ['Worn Quest 3 clinical check sealed at the reviewed SHA.'],
  },
];

async function insertToken(
  runtime: Runtime,
  projectId: string,
  principalId: string,
  token: string,
): Promise<void> {
  const existing = await runtime.db.query(
    `SELECT id FROM tokens WHERE project_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
    [projectId, principalId],
  );
  if (existing[0]) {
    return;
  }
  await runtime.db.query(
    `INSERT INTO tokens (id, project_id, principal_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      randomId('tok'),
      projectId,
      principalId,
      hashToken(token),
      new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
    ],
  );
}

async function upsertContext(
  runtime: Runtime,
  projectId: string,
  context: {
    context_key: string;
    name: string;
    purpose: string;
    watch_paths: readonly string[];
    owned_concepts: readonly string[];
    upstream_contexts: readonly string[];
    downstream_contexts: readonly string[];
  },
): Promise<void> {
  await runtime.db.query(
    `INSERT INTO bounded_contexts (
       project_id, context_key, name, purpose, watch_paths, owned_concepts,
       upstream_contexts, downstream_contexts, status, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,'active', now(), now())
     ON CONFLICT (project_id, context_key) DO UPDATE SET
       name = EXCLUDED.name,
       purpose = EXCLUDED.purpose,
       watch_paths = EXCLUDED.watch_paths,
       owned_concepts = EXCLUDED.owned_concepts,
       upstream_contexts = EXCLUDED.upstream_contexts,
       downstream_contexts = EXCLUDED.downstream_contexts,
       status = 'active',
       updated_at = now()`,
    [
      projectId,
      context.context_key,
      context.name,
      context.purpose,
      JSON.stringify(context.watch_paths),
      JSON.stringify(context.owned_concepts),
      JSON.stringify(context.upstream_contexts),
      JSON.stringify(context.downstream_contexts),
    ],
  );
}

async function upsertTerm(
  runtime: Runtime,
  projectId: string,
  term: {
    term_key: string;
    canonical_term: string;
    definition: string;
    bounded_context_key: string | null;
    forbidden_aliases: readonly string[];
    examples: readonly string[];
  },
): Promise<void> {
  await runtime.db.query(
    `INSERT INTO glossary_terms (
       project_id, term_key, canonical_term, definition, bounded_context_key,
       forbidden_aliases, examples, status, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,'active', now(), now())
     ON CONFLICT (project_id, term_key) DO UPDATE SET
       canonical_term = EXCLUDED.canonical_term,
       definition = EXCLUDED.definition,
       bounded_context_key = EXCLUDED.bounded_context_key,
       forbidden_aliases = EXCLUDED.forbidden_aliases,
       examples = EXCLUDED.examples,
       status = 'active',
       updated_at = now()`,
    [
      projectId,
      term.term_key,
      term.canonical_term,
      term.definition,
      term.bounded_context_key,
      JSON.stringify(term.forbidden_aliases),
      JSON.stringify(term.examples),
    ],
  );
}

export async function seedOpenClinxrDomainModel(
  runtime: Runtime,
  projectId: string,
): Promise<void> {
  for (const context of OPENCLINXR_CONTEXTS) {
    await upsertContext(runtime, projectId, context);
  }
  for (const term of OPENCLINXR_GLOSSARY) {
    await upsertTerm(runtime, projectId, term);
  }
}

function seedSelfModelGithub(github: FakeGithubClient): void {
  github.seedUser('oauth-intentmeans-owner', { id: 11, login: 'intentmeans-owner' });
  github.seedRepo({
    id: SELF_MODEL_REPO_ID,
    full_name: 'simnova/intent-means',
    default_branch: 'main',
    archived: false,
    adminUsers: [11],
    installationId: SELF_MODEL_INSTALLATION_ID,
  });
  github.refs.set('simnova/intent-means:main', SELF_MODEL_SHA);
  github.trees.set(`${SELF_MODEL_REPO_ID}:${SELF_MODEL_SHA}`, `tree${SELF_MODEL_SHA.slice(0, 36)}`);
}

export async function seedIntentMeansSelfModel(runtime: Runtime): Promise<SelfModelTokens> {
  if (runtime.github instanceof FakeGithubClient) {
    seedSelfModelGithub(runtime.github);
  }
  const tokens: SelfModelTokens = {
    owner: 'im_demo_owner_token_intentmeans_self_model_local_0001',
    engineer: 'im_demo_engineer_token_intentmeans_self_model_0002',
  };

  const applied = await runtime.db.query<{ version: number }>(
    `SELECT version FROM self_model_seeds WHERE project_id = $1 AND seed_key = $2`,
    [SELF_MODEL_PROJECT_ID, SELF_MODEL_SEED_KEY],
  );
  if (applied[0] && Number(applied[0].version) >= SELF_MODEL_SEED_VERSION) {
    await insertToken(runtime, SELF_MODEL_PROJECT_ID, SELF_MODEL_OWNER_ID, tokens.owner);
    await insertToken(runtime, SELF_MODEL_PROJECT_ID, SELF_MODEL_ENGINEER_ID, tokens.engineer);
    return tokens;
  }

  const existing = await runtime.db.query(`SELECT id FROM projects WHERE id = $1`, [
    SELF_MODEL_PROJECT_ID,
  ]);
  if (!existing[0]) {
    await runtime.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO projects (id, name, intent_version, profile) VALUES ($1, $2, 1, $3::jsonb)`,
        [SELF_MODEL_PROJECT_ID, 'IntentMeans', JSON.stringify(PROFILE)],
      );
      await tx.query(
        `INSERT INTO project_repos (id, project_id, github_repo_id, installation_id, repo_full_name, default_branch)
         VALUES ('repo_intentmeans', $1, $2, $3, 'simnova/intent-means', 'main')`,
        [SELF_MODEL_PROJECT_ID, SELF_MODEL_REPO_ID, SELF_MODEL_INSTALLATION_ID],
      );
      await tx.query(
        `INSERT INTO principals (project_id, id, role, github_user_id, display_name, harness, personality)
         VALUES
           ($1, $2, 'owner', 11, 'IntentMeans Owner', 'human', 'Project Owner'),
           ($1, $3, 'worker', 12, 'IntentMeans Engineer', 'human', 'Read-only org engineer')`,
        [SELF_MODEL_PROJECT_ID, SELF_MODEL_OWNER_ID, SELF_MODEL_ENGINEER_ID],
      );
      await tx.query(
        `INSERT INTO intent_versions (
           project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id
         ) VALUES ($1, 1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8)`,
        [
          SELF_MODEL_PROJECT_ID,
          'Anchor parallel development to human-owned Intent without diluting existing repository gates.',
          'Teams inspect Durable Intent, Bounded Contexts, and Ubiquitous Language. Automated evidence stays unsealed. Human verdicts stay SHA-pinned.',
          JSON.stringify(OUTCOMES),
          JSON.stringify(CONSTRAINTS),
          JSON.stringify([
            'silent charter mutation',
            'borrowed legitimacy',
            'AI slop dashboards',
            'calling automated evidence a sealed verdict',
          ]),
          JSON.stringify([
            'advisory harness runs',
            'design-before-code exploration',
            'human-role browser dogfooding',
          ]),
          SELF_MODEL_OWNER_ID,
        ],
      );
    });
  }

  for (const context of SELF_MODEL_CONTEXTS) {
    await upsertContext(runtime, SELF_MODEL_PROJECT_ID, context);
  }
  for (const term of SELF_MODEL_GLOSSARY) {
    await upsertTerm(runtime, SELF_MODEL_PROJECT_ID, term);
  }
  await runtime.db.query(
    `INSERT INTO self_model_seeds (project_id, seed_key, version, applied_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (project_id) DO UPDATE SET
       seed_key = EXCLUDED.seed_key,
       version = EXCLUDED.version,
       applied_at = now()`,
    [SELF_MODEL_PROJECT_ID, SELF_MODEL_SEED_KEY, SELF_MODEL_SEED_VERSION],
  );
  await insertToken(runtime, SELF_MODEL_PROJECT_ID, SELF_MODEL_OWNER_ID, tokens.owner);
  await insertToken(runtime, SELF_MODEL_PROJECT_ID, SELF_MODEL_ENGINEER_ID, tokens.engineer);
  return tokens;
}
