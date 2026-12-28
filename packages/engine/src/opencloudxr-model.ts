import {
  type CoChangePair,
  mintContenderIds,
  parseAdvisoryList,
  parseBoundedContextInput,
  parseConstraints,
  parseGlossaryTermInput,
  parseOutcomes,
  validateCoChangePairs,
  validateProfile,
} from '@intentmeans/kernel';
import { OPENCLOUDXR_REPO_ID } from './openclinxr-model.js';
import type { Runtime } from './runtime.js';
import { upsertContext, upsertTerm } from './self-model.js';

export const OPENCLOUDXR_PROJECT_ID = 'prj_opencloudxr';
export const OPENCLOUDXR_SEED_KEY = 'opencloudxr-model-v1';
export const OPENCLOUDXR_SEED_VERSION = 1;

export const OPENCLOUDXR_CO_CHANGE_PAIRS: CoChangePair[] = validateCoChangePairs([
  {
    id: 'opencloudxr-q72-wire-parity',
    label: 'Q72 wire codec parity (Go <-> JS)',
    left_paths: ['internal/transport/wire.go'],
    right_paths: ['internal/viewer/web/q72-wire.mjs'],
    parity_test_paths: ['internal/viewer/test/q72_wire_ltr.test.mjs'],
    rationale:
      'The Go Q72 wire codec in internal/transport/wire.go and the viewer codec in internal/viewer/web/q72-wire.mjs must stay byte-for-byte identical; editing one side without the other drifts the Q72 wire format proven by the LTR parity test.',
  },
  {
    id: 'opencloudxr-audio-wire-parity',
    label: 'Audio wire parity (Go <-> viewer test)',
    left_paths: ['internal/transport/audio_wire.go'],
    right_paths: ['internal/viewer/test/audio_wire.test.mjs'],
    parity_test_paths: ['internal/viewer/test/audio_wire.test.mjs'],
    rationale:
      'The Go audio wire codec in internal/transport/audio_wire.go is held by the viewer audio_wire parity test; editing the codec without that test leaves the audio wire contract unverified.',
  },
  {
    id: 'opencloudxr-health-summary-parity',
    label: 'Health summary parity (Go <-> viewer dashboard helpers)',
    left_paths: ['internal/transport/health_summary.go'],
    right_paths: ['internal/viewer/web/dashboard-helpers.mjs'],
    rationale:
      'The Go health summary in internal/transport/health_summary.go and the viewer dashboard helpers in internal/viewer/web/dashboard-helpers.mjs describe the same health contract; editing one side without the other drifts how health is summarized and displayed.',
  },
]);

const OWNER_ID = 'own_patrick';
const RELATED_PROJECT_ID = 'prj_openclinxr';
const INSTALLATION_ID = 9001;

function watchPaths(...prefixes: string[]) {
  return prefixes.map((prefix) => ({ github_repo_id: OPENCLOUDXR_REPO_ID, prefix }));
}

const PROFILE = {
  surfaces: [
    {
      id: 'offline-suite',
      accepted_kinds: ['unit_test', 'make_test', 'golden_vector'],
      metrics_schema: ['tests_passed', 'tests_failed', 'golden_vectors_checked'],
    },
    {
      id: 'mac-gpu-bench',
      accepted_kinds: ['encode_check', 'optical_benchmark', 'probe'],
      metrics_schema: ['encode_ms', 'fps', 'dropped_frames', 'bitrate_mbps', 'ssim', 'psnr_db'],
    },
    {
      id: 'quest-headset',
      accepted_kinds: ['headset_session', 'worn_review'],
      metrics_schema: [
        'fps',
        'frame_time_ms',
        'wire_latency_ms',
        'dropped_frames',
        'comfort_rating',
      ],
    },
  ],
  scope_gate: {
    path_groups: [
      'cmd/opencloudxr/**',
      'internal/encoder/**',
      'internal/controller/**',
      'internal/transport/**',
      'internal/urlbridge/**',
      'internal/viewer/**',
      'internal/audio/**',
      'bench/**',
      'examples/**',
      'docs/**',
      'scripts/**',
      'tools/**',
      'third_party/**',
      '.github/**',
    ],
    amber_max_files: 20,
    amber_max_path_groups: 2,
    red_max_files: 50,
    protected_deletions: [],
    max_exception_ttl_hours: 168,
    max_open_scopes_per_principal: 5,
  },
  provenance_policy: { allowlisted_bots: [] },
  attention_budget: { max_open_real_surface: 8, max_pending_prs_per_surface: 10 },
};

const PURPOSE =
  'OpenCloudXR is a single Go binary for Apple Silicon that renders stereo WebXR scenes on a Mac GPU, encodes them as HEVC with VideoToolbox, and streams them over WebTransport to a browser headset, with no external runtime assets.';
const END_STATE =
  'The standalone opencloudxr binary runs from any directory on Apple Silicon: embedded Metal shaders and viewer assets render and present the scene, the Go and JS wire codecs stay in byte-for-byte parity, and a worn-headset session proves the streamed experience before any result is claimed.';

const OUTCOMES = [
  {
    id: 'OUT-OCX-01',
    observable:
      'A single opencloudxr binary built on Apple Silicon runs standalone from any directory, with Metal shaders and viewer assets embedded and no external runtime files required.',
    proof:
      'make build produces ./bin/opencloudxr and the offline-suite unit_test and golden_vector checks pass under make test.',
    watch_paths: watchPaths(
      'cmd/opencloudxr/',
      'internal/encoder/shaders/',
      'internal/viewer/embed.go',
      'internal/viewer/web/',
    ),
    surface: 'offline-suite',
    status: 'active',
  },
  {
    id: 'OUT-OCX-02',
    observable:
      'The Go and JS wire codecs remain byte-for-byte identical for the feedback packet, gaze trailer, and Q72 packets, so neither side drifts from the other.',
    proof:
      'make test golden_vector checks compare the Go and JS codecs byte-for-byte on the feedback, gaze, and Q72 wire packets.',
    watch_paths: watchPaths(
      'internal/controller/feedback.go',
      'internal/controller/feedback_gaze.go',
      'internal/transport/wire.go',
      'internal/viewer/web/feedback.mjs',
      'internal/viewer/web/feedback_gaze.mjs',
      'internal/viewer/web/q72-wire.mjs',
    ),
    surface: 'offline-suite',
    status: 'active',
  },
  {
    id: 'OUT-OCX-03',
    observable:
      'The analytical Mobius foveation warp and its inverse stay exact bijectors between the Metal shader and the viewer unwarp.',
    proof:
      'Round-trip checks stay below 1e-12 in f64 and below 1e-5 in f32, and a Mac GPU encode_check exercises the shader path.',
    watch_paths: watchPaths(
      'internal/encoder/shaders/foveated_bgra_nv12.metal',
      'internal/viewer/web/foveated-unwarp.mjs',
    ),
    surface: 'mac-gpu-bench',
    status: 'active',
  },
  {
    id: 'OUT-OCX-04',
    observable:
      'When encoded frames are lost, the stream recovers through the chosen loss-recovery means without forcing a full session restart.',
    proof:
      'Mac GPU bench and encode_check runs exercise loss recovery, and a worn Quest headset session judges the recovered stream.',
    watch_paths: watchPaths(
      'internal/transport/wire.go',
      'internal/viewer/web/q72-wire.mjs',
      'internal/encoder/dualvt.h',
      'internal/encoder/encoder_darwin.go',
    ),
    surface: 'quest-headset',
    status: 'active',
  },
  {
    id: 'OUT-OCX-05',
    observable:
      'In the clinical exam demo, the patient performs exam actions with motion that a reviewer can judge on the real surface.',
    proof:
      'A worn Quest headset session judges the patient motion, backed by the demo offline-suite checks.',
    watch_paths: watchPaths('examples/clinical-exam-demo/'),
    surface: 'quest-headset',
    status: 'active',
  },
];

const CONSTRAINTS = [
  {
    id: 'CON-OCX-01',
    invariant:
      'Zero external runtime assets: Metal shaders and WebXR viewer files stay embedded via //go:embed so the single binary runs standalone from any directory.',
    watch_paths: watchPaths(
      'internal/encoder/shaders/',
      'internal/viewer/embed.go',
      'internal/viewer/web/',
      'internal/urlbridge/bridge.go',
      'internal/urlbridge/webxr_shim.js',
    ),
    surface: 'offline-suite',
    blocks_merge: true,
    status: 'active',
  },
  {
    id: 'CON-OCX-02',
    invariant:
      'Byte-for-byte Go <-> JS wire parity: the 48-byte feedback packet, its 12-byte gaze trailer, and the Q72 wire packets stay identical between Go and JS, held by golden vectors.',
    watch_paths: watchPaths(
      'internal/controller/feedback.go',
      'internal/controller/feedback_gaze.go',
      'internal/transport/wire.go',
      'internal/viewer/web/feedback.mjs',
      'internal/viewer/web/feedback_gaze.mjs',
      'internal/viewer/web/q72-wire.mjs',
    ),
    surface: 'offline-suite',
    blocks_merge: true,
    status: 'active',
  },
  {
    id: 'CON-OCX-03',
    invariant:
      'Exact analytical Mobius foveation bijection: the Metal warp and the viewer unwarp remain exact inverses with round-trip error below 1e-12 in f64 and below 1e-5 in f32.',
    watch_paths: watchPaths(
      'internal/encoder/shaders/foveated_bgra_nv12.metal',
      'internal/viewer/web/foveated-unwarp.mjs',
    ),
    surface: 'offline-suite',
    blocks_merge: true,
    status: 'active',
  },
  {
    id: 'CON-OCX-04',
    invariant:
      'No hardcoded silicon tables: hardware decisions come only from live sysctl, Metal, and VideoToolbox probes, never chip-name string matching.',
    watch_paths: watchPaths('internal/encoder/probe_darwin.m', 'internal/encoder/probe_darwin.go'),
    surface: 'mac-gpu-bench',
    blocks_merge: true,
    status: 'active',
  },
  {
    id: 'CON-OCX-05',
    invariant:
      'Concurrent dual-eye VideoToolbox dispatch: VTCompressionSessionEncodeFrame is never serialized across eyes 0 and 1 on hevc.rtvc; each eye owns its own queue and admission slot.',
    watch_paths: watchPaths(
      'internal/encoder/dualvt.h',
      'internal/encoder/dualvt_darwin.m',
      'internal/encoder/encoder_darwin.go',
    ),
    surface: 'mac-gpu-bench',
    blocks_merge: true,
    status: 'active',
  },
];

const FORBIDDEN = [
  'external runtime assets outside the embedded binary',
  'hardcoded Apple silicon chip tables',
  'serialized dual-eye VideoToolbox dispatch',
  'Go/JS wire drift without golden vectors',
  'claiming proven headset results without worn evidence',
];

const UNLOCKED = [
  'trunk-direct pushes evaluated against hard constraints',
  'live Kimodo MLX motion generation in the clinical exam demo',
  'opt-in LTR recovery via Q72E_LTR_RECOVERY=1',
  'Mac GPU benchmarks and encode checks without a headset',
];

const CONTEXTS = [
  {
    context_key: 'encoder',
    name: 'Encoder',
    purpose:
      'Encodes stereo frames on Apple Silicon with Metal shaders and dual-eye VideoToolbox HEVC, probing live hardware capabilities instead of hardcoded chip tables.',
    watch_paths: ['internal/encoder/**'],
    owned_concepts: [
      'HEVC Encoder Session',
      'Dual-Eye VideoToolbox Dispatch',
      'Mobius Foveation Warp',
      'Hardware Probe',
    ],
    upstream_contexts: ['clinical-exam-demo'],
    downstream_contexts: ['transport'],
  },
  {
    context_key: 'transport',
    name: 'Transport',
    purpose:
      'Streams encoded frames to the headset over HTTP/3 WebTransport and bridges headless browser scenes through the localhost urlbridge.',
    watch_paths: ['internal/transport/**', 'internal/urlbridge/**'],
    owned_concepts: ['WebTransport Streaming', 'Q72 Wire Codec', 'URL Bridge', 'LTR Recovery'],
    upstream_contexts: ['encoder', 'controller'],
    downstream_contexts: ['viewer'],
  },
  {
    context_key: 'controller',
    name: 'Controller',
    purpose:
      'Pure Go control laws and codecs: AIMD congestion control, projective overscan, and the 48-byte feedback and gaze wire packets.',
    watch_paths: ['internal/controller/**'],
    owned_concepts: [
      '48-Byte Feedback Packet',
      'Gaze Trailer',
      'AIMD Congestion Control',
      'Projective Overscan',
    ],
    upstream_contexts: ['viewer'],
    downstream_contexts: ['transport'],
  },
  {
    context_key: 'viewer',
    name: 'Viewer',
    purpose:
      'Embedded browser viewer that decodes the HEVC stream with WebCodecs, unwarps foveation, reprojects pose, and reports feedback to the host.',
    watch_paths: ['internal/viewer/**'],
    owned_concepts: [
      'WebXR Viewer',
      'HEVC WebCodecs Decode',
      'Foveated Unwarp',
      'Pose Reprojection',
    ],
    upstream_contexts: ['transport'],
    downstream_contexts: ['controller', 'clinical-exam-demo'],
  },
  {
    context_key: 'clinical-exam-demo',
    name: 'Clinical Exam Demo',
    purpose:
      'Standalone clinical exam demo scene that feeds patient motion and exam actions into the streaming pipeline for headset review.',
    watch_paths: ['examples/clinical-exam-demo/**'],
    owned_concepts: [
      'Clinical Exam Demo',
      'Kimodo MLX Motion',
      'Patient Motion',
      'Prebuilt Animation Clips',
    ],
    upstream_contexts: ['viewer'],
    downstream_contexts: ['encoder'],
  },
];

const GLOSSARY_TERMS = [
  {
    term_key: 'q72l-ack',
    canonical_term: 'Q72L ACK',
    definition:
      'The 16-byte viewer-to-host Q72L datagram that acknowledges a VideoToolbox LTR token for one eye.',
    bounded_context_key: 'transport',
    forbidden_aliases: ['LTR packet', 'keyframe request'],
    examples: ['The viewer sends a Q72L ACK echoing the LTR token it decoded.'],
  },
  {
    term_key: 'ltr-refresh',
    canonical_term: 'LTR refresh',
    definition:
      'Long-Term Reference refresh recovery: the encoder refreshes an acknowledged LTR frame instead of sending a full IDR keyframe. Opt-in via Q72E_LTR_RECOVERY=1.',
    bounded_context_key: 'transport',
    forbidden_aliases: ['IDR fallback', 'periodic keyframe', 'rekey'],
    examples: ['With Q72E_LTR_RECOVERY=1, a lost frame can recover by LTR refresh.'],
  },
  {
    term_key: 'idr-fallback',
    canonical_term: 'IDR fallback',
    definition:
      'Recovery by sending a full IDR keyframe when no acknowledged LTR token is available for an LTR refresh.',
    bounded_context_key: 'transport',
    forbidden_aliases: ['LTR refresh', 'periodic IDR'],
    examples: ['Without an acked LTR token, the encoder falls back to an IDR keyframe.'],
  },
  {
    term_key: 'mobius-foveation',
    canonical_term: 'Mobius foveation',
    definition:
      'The analytical Mobius warp that concentrates encoded resolution near the gaze center, inverted exactly by the viewer unwarp.',
    bounded_context_key: 'encoder',
    forbidden_aliases: ['foveated rendering', 'eye-tracked blur'],
    examples: ['Mobius foveation warps the stereo image around the gaze center.'],
  },
  {
    term_key: 'trunk-direct',
    canonical_term: 'trunk-direct',
    definition:
      'A repo workflow mode where pushes to the default branch are evaluated as trunk pushes against hard constraints instead of PR-gated merges.',
    bounded_context_key: null,
    forbidden_aliases: ['direct push', 'unreviewed push'],
    examples: [
      'OpenCloudXR uses trunk-direct on main, so a trunk push records trunk_push_evaluated.',
    ],
  },
];

type SeedDecision = {
  outcome_id: string;
  surface: string;
  question: string;
  constraint_ids: string[];
  budget: { max_rounds: number };
  contenders: Array<{
    label: string;
    github_repo_id: number;
    ref: string;
    launch_handle?: string;
  }>;
  triggers: Array<{ kind: string }>;
};

const DECISIONS: SeedDecision[] = [
  {
    outcome_id: 'OUT-OCX-05',
    surface: 'quest-headset',
    question:
      'For patient motion in the clinical exam demo, should motion come from live 8-step Kimodo MLX generation or from prebuilt dynamic animation clips?',
    constraint_ids: [],
    budget: { max_rounds: 3 },
    contenders: [
      {
        label: '8-step Kimodo MLX live generation',
        github_repo_id: OPENCLOUDXR_REPO_ID,
        ref: 'main',
        launch_handle: 'examples/clinical-exam-demo',
      },
      {
        label: 'Prebuilt dynamic animation clips',
        github_repo_id: OPENCLOUDXR_REPO_ID,
        ref: 'main',
        launch_handle: 'examples/clinical-exam-demo',
      },
    ],
    triggers: [{ kind: 'on_contradicting_evidence' }],
  },
  {
    outcome_id: 'OUT-OCX-04',
    surface: 'quest-headset',
    question:
      'When frames are lost, should recovery use HEVC LTR refresh with the Q72L ACK loop (opt-in via Q72E_LTR_RECOVERY=1) or IDR keyframe fallback?',
    constraint_ids: ['CON-OCX-02', 'CON-OCX-05'],
    budget: { max_rounds: 3 },
    contenders: [
      {
        label: 'HEVC LTR refresh with Q72L ACK loop',
        github_repo_id: OPENCLOUDXR_REPO_ID,
        ref: 'main',
      },
      {
        label: 'IDR keyframe fallback',
        github_repo_id: OPENCLOUDXR_REPO_ID,
        ref: 'main',
      },
    ],
    triggers: [{ kind: 'on_contradicting_evidence' }],
  },
];

type RepoRegistration = 'active' | 'held_by_other_project' | 'archived';

async function repoRegistration(runtime: Runtime): Promise<RepoRegistration> {
  const rows = await runtime.db.query<{ project_id: string; archived_at: unknown }>(
    `SELECT project_id, archived_at FROM project_repos WHERE github_repo_id = $1`,
    [OPENCLOUDXR_REPO_ID],
  );
  const isActive = (row: { archived_at: unknown }) =>
    row.archived_at === null || row.archived_at === undefined;
  if (rows.some((row) => row.project_id === OPENCLOUDXR_PROJECT_ID && isActive(row))) {
    return 'active';
  }
  if (rows.some((row) => row.project_id !== OPENCLOUDXR_PROJECT_ID && isActive(row))) {
    return 'held_by_other_project';
  }
  return 'archived';
}

async function seedDecisions(runtime: Runtime, projectId: string): Promise<void> {
  for (const [index, decision] of DECISIONS.entries()) {
    const decisionId = `D-${index + 1}`;
    const minted = mintContenderIds(decisionId, decision.contenders.length);
    const contenders = decision.contenders.map((contender, contenderIndex) => ({
      id: minted[contenderIndex]!,
      label: contender.label,
      github_repo_id: contender.github_repo_id,
      ref: contender.ref,
      ref_verified: true,
      ...(contender.launch_handle ? { launch_handle: contender.launch_handle } : {}),
    }));
    await runtime.db.query(
      `INSERT INTO decisions (
         project_id, id, outcome_id, surface, constraint_ids, status, question, budget, contenders,
         provisional_contender_id, verdict, triggers, supersedes_id, external_ref, version
       ) VALUES ($1,$2,$3,$4,$5::jsonb,'awaiting_real_surface',$6,$7::jsonb,$8::jsonb,NULL,NULL,$9::jsonb,NULL,NULL,1)
       ON CONFLICT (project_id, id) DO UPDATE SET
         outcome_id = EXCLUDED.outcome_id,
         surface = EXCLUDED.surface,
         constraint_ids = EXCLUDED.constraint_ids,
         question = EXCLUDED.question,
         budget = EXCLUDED.budget,
         contenders = EXCLUDED.contenders,
         triggers = EXCLUDED.triggers`,
      [
        projectId,
        decisionId,
        decision.outcome_id,
        decision.surface,
        JSON.stringify(decision.constraint_ids),
        decision.question,
        JSON.stringify(decision.budget),
        JSON.stringify(contenders),
        JSON.stringify(decision.triggers),
      ],
    );
  }
}

export async function seedOpenCloudXrModel(runtime: Runtime): Promise<{
  project_id: string;
  seeded: boolean;
  repo_registration: RepoRegistration;
}> {
  const profile = validateProfile(PROFILE);
  const outcomes = parseOutcomes(OUTCOMES, profile);
  const constraints = parseConstraints(CONSTRAINTS, profile);
  const forbidden = parseAdvisoryList(FORBIDDEN, 'forbidden', 25);
  const unlocked = parseAdvisoryList(UNLOCKED, 'unlocked', 25);
  const contexts = CONTEXTS.map((context) => parseBoundedContextInput(context));
  const glossary = GLOSSARY_TERMS.map((term) => parseGlossaryTermInput(term));
  const projectId = OPENCLOUDXR_PROJECT_ID;

  return runtime.db.transaction(async (tx) => {
    const seedRuntime: Runtime = { ...runtime, db: tx };
    const applied = await tx.query<{ version: number }>(
      `SELECT version FROM self_model_seeds WHERE project_id = $1 AND seed_key = $2`,
      [projectId, OPENCLOUDXR_SEED_KEY],
    );
    if (applied[0] && Number(applied[0].version) >= OPENCLOUDXR_SEED_VERSION) {
      return {
        project_id: projectId,
        seeded: false,
        repo_registration: await repoRegistration(seedRuntime),
      };
    }

    const existing = await tx.query(`SELECT id FROM projects WHERE id = $1`, [projectId]);
    if (!existing[0]) {
      await tx.query(
        `INSERT INTO projects (id, name, intent_version, profile, branch_claims_enabled, related_project_ids)
         VALUES ($1, $2, 0, $3::jsonb, false, $4::jsonb)`,
        [projectId, 'OpenCloudXR', JSON.stringify(profile), JSON.stringify([RELATED_PROJECT_ID])],
      );
    }
    // Placeholder github_user_id values are negative so they can never match a real
    // GitHub account. A real owner must be bound by GitHub-username invite or by an
    // operator update to a verified positive GitHub user id.
    await tx.query(
      `INSERT INTO principals (project_id, id, role, github_user_id, display_name, harness, personality)
       VALUES
         ($1, $2, 'owner', -1, 'Patrick Gidich', 'human', 'Project Owner'),
         ($1, 'wrk_engineer', 'worker', -3, 'Org Engineer', 'human', 'Read-only scope gate engineer')
       ON CONFLICT (project_id, id) DO UPDATE SET
         github_user_id = CASE
           WHEN principals.github_user_id IS NULL OR principals.github_user_id > 0 AND principals.github_user_id NOT IN (1, 3)
             THEN principals.github_user_id
           ELSE EXCLUDED.github_user_id
         END`,
      [projectId, OWNER_ID],
    );
    // related_project_ids are plain text ids with no FK: prj_openclinxr need not exist in this database.
    await tx.query(
      `UPDATE projects SET branch_claims_enabled = false, related_project_ids = $2::jsonb WHERE id = $1`,
      [projectId, JSON.stringify([RELATED_PROJECT_ID])],
    );

    // A partial unique index allows only one ACTIVE registration per github_repo_id,
    // and prj_openclinxr already registers this repo in shared databases. Never
    // archive, move, or change the other project's row: insert this project's row
    // archived (foreign keys still work) so the owner can activate it later through
    // unregister_repo / register_repo once the other project releases the repo.
    // register_repo must pass workflow_mode: 'trunk_direct': re-activation
    // resets an omitted mode to pr_gated.
    const heldByOther = await repoRegistration(seedRuntime);
    const archivedAt = heldByOther === 'held_by_other_project' ? new Date().toISOString() : null;
    await tx.query(
      `INSERT INTO project_repos (
         id, project_id, github_repo_id, installation_id, repo_full_name, default_branch,
         enforcement_status, workflow_mode, archived_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'notify_only', 'trunk_direct', $7)
       ON CONFLICT (id) DO UPDATE SET
         github_repo_id = EXCLUDED.github_repo_id,
         installation_id = EXCLUDED.installation_id,
         repo_full_name = EXCLUDED.repo_full_name,
         default_branch = EXCLUDED.default_branch,
         enforcement_status = 'notify_only',
         workflow_mode = 'trunk_direct',
         archived_at = EXCLUDED.archived_at`,
      [
        'repo_prj_opencloudxr',
        projectId,
        OPENCLOUDXR_REPO_ID,
        INSTALLATION_ID,
        'simnova/open-cloudxr',
        'main',
        archivedAt,
      ],
    );

    const current = await tx.query<{ intent_version: number }>(
      `SELECT intent_version FROM projects WHERE id = $1`,
      [projectId],
    );
    const nextVersion = Number(current[0]?.intent_version ?? 0) + 1;
    await tx.query(
      `INSERT INTO intent_versions (
         project_id, version, purpose, end_state, outcomes, constraints, forbidden, unlocked, actor_id
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9)`,
      [
        projectId,
        nextVersion,
        PURPOSE,
        END_STATE,
        JSON.stringify(outcomes),
        JSON.stringify(constraints),
        JSON.stringify(forbidden),
        JSON.stringify(unlocked),
        OWNER_ID,
      ],
    );
    await tx.query(
      `UPDATE projects SET name = $2, intent_version = $3, profile = $4::jsonb WHERE id = $1`,
      [projectId, 'OpenCloudXR', nextVersion, JSON.stringify(profile)],
    );

    for (const context of contexts) {
      await upsertContext(seedRuntime, projectId, context);
    }
    for (const term of glossary) {
      await upsertTerm(seedRuntime, projectId, term);
    }
    await seedDecisions(seedRuntime, projectId);
    await tx.query(
      `INSERT INTO self_model_seeds (project_id, seed_key, version, applied_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (project_id) DO UPDATE SET
         seed_key = EXCLUDED.seed_key,
         version = EXCLUDED.version,
         applied_at = now()`,
      [projectId, OPENCLOUDXR_SEED_KEY, OPENCLOUDXR_SEED_VERSION],
    );

    return {
      project_id: projectId,
      seeded: true,
      repo_registration: await repoRegistration(seedRuntime),
    };
  });
}
