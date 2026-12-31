import { createRuntime, handleHttpTool, handleMcp, type Runtime } from '@intentmeans/engine';
import { FakeGithubClient } from '@intentmeans/github';
import { DEFAULT_PROFILE } from '@intentmeans/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDb } from './helpers/db.js';

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MISSING_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

const PROFILE = {
  ...DEFAULT_PROFILE,
  surfaces: [
    { id: 'owner_review', accepted_kinds: ['owner_review'], metrics_schema: ['summary'] },
    {
      id: 'clinical_review',
      accepted_kinds: ['clinical_signoff'],
      metrics_schema: ['rubric_score'],
    },
  ],
  scope_gate: {
    ...DEFAULT_PROFILE.scope_gate,
    path_groups: ['packages/**', 'apps/**'],
    amber_max_files: 2,
    amber_max_path_groups: 2,
    red_max_files: 5,
    protected_deletions: ['packages/auth/index.ts'],
  },
};

type EvidenceRow = {
  id: string;
  seq: number;
  target_type: string;
  target_id: string;
  tier: string;
  kind: string;
  uri: string;
  result: string;
  summary: string | null;
  principal_id: string | null;
  github_repo_id: number | null;
  head_sha: string | null;
  definition_sha256: string | null;
  watch_tree_sha: string | null;
  created_at: string | null;
};

type NoteRow = {
  note_id: string;
  event_id: number;
  kind: string | null;
  message: string | null;
  ref_id: string | null;
  principal_id: string | null;
  created_at: string | null;
};

function auth(token: string): Headers {
  return new Headers({ authorization: `Bearer ${token}` });
}

describe('API friction fixes (PR #13)', () => {
  let runtime: Runtime;
  let github: FakeGithubClient;
  let ownerToken: string;
  let workerToken: string;
  let closerToken: string;
  let ownerPrincipalId: string;
  let workerPrincipalId: string;
  let authDecisionId: string;
  let otherDecisionId: string;
  let cleanDecisionId: string;
  let constrainedDecisionId: string;

  beforeEach(async () => {
    delete process.env.INTENTMEANS_LOCAL_GITHUB_FAKE;
    const db = await openTestDb();
    github = new FakeGithubClient();
    github.seedUser('oauth-owner', { id: 1, login: 'owner' });
    github.seedRepo({
      id: 11,
      full_name: 'simnova/demo',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.seedRepo({
      id: 99,
      full_name: 'simnova/other',
      default_branch: 'main',
      archived: false,
      adminUsers: [1],
      installationId: 22,
    });
    github.trees.set(`11:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.trees.set(`99:${SHA}`, 'treeoidtreeoidtreeoidtreeoidtreeoidtreeo');
    github.objects.set(`11:${SHA}:packages/auth`, {
      oid: 'authoidauthoidauthoidauthoidauthoidauthoid',
      typename: 'Tree',
    });
    github.refs.set('simnova/demo:opt-1', SHA);
    github.refs.set('simnova/other:opt-2', SHA);
    runtime = createRuntime(db, github, {
      webhookSecret: 'webhook-secret',
      githubAppId: '99',
      autoReconcile: false,
      directPushRetryMs: 0,
    });

    const created = await handleHttpTool(
      runtime,
      'create_project',
      { name: 'Demo', profile: PROFILE, github_oauth_token: 'oauth-owner' },
      new Headers(),
    );
    expect(created.status).toBe(200);
    const createdBody = created.body as {
      project_id: string;
      token: string;
      owner_principal_id: string;
    };
    ownerToken = createdBody.token;
    ownerPrincipalId = createdBody.owner_principal_id;

    const worker = await handleHttpTool(
      runtime,
      'create_principal',
      { role: 'worker', github_user_id: 42 },
      auth(ownerToken),
    );
    workerToken = (worker.body as { token: string }).token;
    workerPrincipalId = (worker.body as { principal_id: string }).principal_id;

    const closer = await handleHttpTool(
      runtime,
      'create_principal',
      {
        role: 'delegated_closer',
        github_user_id: 77,
        closer_scope: { constraint_ids: ['C-CLIN-1'], surfaces: ['clinical_review'] },
      },
      auth(ownerToken),
    );
    expect(closer.status).toBe(200);
    closerToken = (closer.body as { token: string }).token;

    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 11, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );
    await handleHttpTool(
      runtime,
      'register_repo',
      { github_repo_id: 99, installation_id: 22, github_oauth_token: 'oauth-owner' },
      auth(ownerToken),
    );

    const pathlessOutcomes = ['O-3', 'O-4', 'O-5', 'O-6', 'O-7'].map((id) => ({
      id,
      observable: `${id} observable`,
      proof: `${id} proof`,
      status: 'active',
    }));
    const intent = await handleHttpTool(
      runtime,
      'upsert_intent',
      {
        expected_intent_version: 0,
        purpose: 'Ship auth',
        end_state: 'Users sign in',
        outcomes: [
          {
            id: 'O-1',
            observable: 'Users can sign in',
            proof: 'Login works',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'owner_review',
            status: 'active',
          },
          {
            id: 'O-2',
            observable: 'Other outcome',
            proof: 'Other works',
            watch_paths: [{ github_repo_id: 99, prefix: 'packages/other/' }],
            status: 'active',
          },
          ...pathlessOutcomes,
        ],
        constraints: [
          {
            id: 'C-1',
            invariant: 'Auth remains reviewed',
            watch_paths: [{ github_repo_id: 11, prefix: 'packages/auth/' }],
            surface: 'owner_review',
            blocks_merge: true,
            status: 'active',
          },
          {
            id: 'C-CLIN-1',
            invariant: 'Clinical sign-off',
            watch_paths: [],
            surface: 'clinical_review',
            blocks_merge: true,
            status: 'active',
          },
        ],
        forbidden: [],
        unlocked: [],
      },
      auth(ownerToken),
    );
    expect(intent.status).toBe(200);

    authDecisionId = await openDecision('O-1', [], 'Which login flow?');
    otherDecisionId = await openDecision('O-2', [], 'Other flow?');
    cleanDecisionId = await openDecision('O-3', [], 'Pathless clean flow?');
    constrainedDecisionId = await openDecision('O-4', ['C-1'], 'Pathless constrained flow?');
  });

  afterEach(async () => {
    delete process.env.INTENTMEANS_LOCAL_GITHUB_FAKE;
    await runtime.db.close();
  });

  async function openDecision(
    outcomeId: string,
    constraintIds: string[],
    question: string,
  ): Promise<string> {
    const opened = await handleHttpTool(
      runtime,
      'decision',
      {
        action: 'open',
        outcome_id: outcomeId,
        surface: 'owner_review',
        question,
        constraint_ids: constraintIds,
        contenders: [{ label: 'A', github_repo_id: 11, ref: 'opt-1' }],
      },
      auth(ownerToken),
    );
    expect(opened.status).toBe(200);
    return (opened.body as { decision: { id: string } }).decision.id;
  }

  async function recordOutcomeEvidence(
    token: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ status: number; body: unknown }> {
    return handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        kind: 'unit',
        uri: 'https://example.test/run/1',
        result: 'pass',
        ...extra,
      },
      auth(token),
    );
  }

  it('defaults record_evidence to agent_harness for owner/worker/closer and requires explicit real_surface_verdict', async () => {
    const ownerDefault = await recordOutcomeEvidence(ownerToken, { summary: 'owner default' });
    expect(ownerDefault.status).toBe(200);
    expect((ownerDefault.body as { summary: string }).summary).toBe('owner default');

    const ownerExplicit = await recordOutcomeEvidence(ownerToken, {
      tier: 'real_surface_verdict',
      uri: 'https://example.test/run/2',
    });
    expect(ownerExplicit.status).toBe(200);
    expect((ownerExplicit.body as { summary: string | null }).summary).toBeNull();

    const workerDefault = await recordOutcomeEvidence(workerToken, {
      uri: 'https://example.test/run/3',
    });
    expect(workerDefault.status).toBe(200);

    const workerReal = await recordOutcomeEvidence(workerToken, {
      tier: 'real_surface_verdict',
      uri: 'https://example.test/run/4',
    });
    expect(workerReal.status).toBe(403);
    expect((workerReal.body as { error: string }).error).toBe('FORBIDDEN_ROLE');

    const closerDefault = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-CLIN-1',
        kind: 'clinical_signoff',
        uri: 'https://example.test/clinic/1',
        result: 'pass',
      },
      auth(closerToken),
    );
    expect(closerDefault.status).toBe(200);

    const closerExplicit = await handleHttpTool(
      runtime,
      'record_evidence',
      {
        target_type: 'constraint',
        target_id: 'C-CLIN-1',
        kind: 'clinical_signoff',
        uri: 'https://example.test/clinic/2',
        result: 'pass',
        tier: 'real_surface_verdict',
      },
      auth(closerToken),
    );
    expect(closerExplicit.status).toBe(200);

    const agentEvidence = await handleHttpTool(
      runtime,
      'list_evidence',
      { tier: 'agent_harness' },
      auth(ownerToken),
    );
    expect(agentEvidence.status).toBe(200);
    expect((agentEvidence.body as { total: number }).total).toBe(3);

    const realEvidence = await handleHttpTool(
      runtime,
      'list_evidence',
      { tier: 'real_surface_verdict' },
      auth(ownerToken),
    );
    expect(realEvidence.status).toBe(200);
    const realBody = realEvidence.body as { evidence: EvidenceRow[]; total: number };
    expect(realBody.total).toBe(2);
    expect(realBody.evidence.every((row) => row.tier === 'real_surface_verdict')).toBe(true);

    const ownerDefaultId = (ownerDefault.body as { evidence_id: string }).evidence_id;
    const outcomeAgent = await handleHttpTool(
      runtime,
      'list_evidence',
      { target_type: 'outcome', target_id: 'O-1', tier: 'agent_harness' },
      auth(workerToken),
    );
    const outcomeAgentIds = (outcomeAgent.body as { evidence: EvidenceRow[] }).evidence.map(
      (row) => row.id,
    );
    expect(outcomeAgentIds).toContain(ownerDefaultId);
  });

  it('persists summary, rejects non-string summary, and rejects invalid tier', async () => {
    const withSummary = await recordOutcomeEvidence(ownerToken, { summary: 'round-trip summary' });
    expect(withSummary.status).toBe(200);
    expect((withSummary.body as { summary: string }).summary).toBe('round-trip summary');

    const listed = await handleHttpTool(
      runtime,
      'list_evidence',
      { target_type: 'outcome', target_id: 'O-1' },
      auth(workerToken),
    );
    expect(listed.status).toBe(200);
    const listedBody = listed.body as { evidence: EvidenceRow[]; total: number };
    expect(listedBody.total).toBe(1);
    expect(listedBody.evidence[0]?.summary).toBe('round-trip summary');

    const badSummary = await recordOutcomeEvidence(ownerToken, { summary: 42 });
    expect(badSummary.status).toBe(422);
    expect((badSummary.body as { error: string }).error).toBe('VALIDATION_ERROR');

    const badTier = await recordOutcomeEvidence(ownerToken, { tier: 'bogus' });
    expect(badTier.status).toBe(422);
    expect((badTier.body as { error: string }).error).toBe('VALIDATION_ERROR');
  });

  it('list_evidence filters, paginates newest-first, clamps limit, and is readable by all roles', async () => {
    const first = await recordOutcomeEvidence(ownerToken, { summary: 'first' });
    const second = await recordOutcomeEvidence(ownerToken, {
      kind: 'lint',
      result: 'fail',
      summary: 'second',
      uri: 'https://example.test/run/2',
    });
    const third = await recordOutcomeEvidence(ownerToken, {
      result: 'partial',
      uri: 'https://example.test/run/3',
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
    const firstId = (first.body as { evidence_id: string }).evidence_id;
    const secondId = (second.body as { evidence_id: string }).evidence_id;
    const thirdId = (third.body as { evidence_id: string }).evidence_id;

    const all = await handleHttpTool(runtime, 'list_evidence', {}, auth(workerToken));
    expect(all.status).toBe(200);
    const allBody = all.body as {
      evidence: EvidenceRow[];
      total: number;
      limit: number;
      offset: number;
    };
    expect(allBody.total).toBe(3);
    expect(allBody.limit).toBe(50);
    expect(allBody.offset).toBe(0);
    expect(allBody.evidence.map((row) => row.id)).toEqual([thirdId, secondId, firstId]);
    const seqs = allBody.evidence.map((row) => row.seq);
    expect(seqs[0]).toBeGreaterThan(seqs[1] ?? 0);
    expect(seqs[1]).toBeGreaterThan(seqs[2] ?? 0);
    expect(allBody.evidence[0]?.summary).toBeNull();
    expect(allBody.evidence[2]?.summary).toBe('first');
    expect(allBody.evidence[2]?.principal_id).toBe(ownerPrincipalId);
    expect(allBody.evidence[2]?.target_type).toBe('outcome');
    expect(allBody.evidence[2]?.target_id).toBe('O-1');
    expect(allBody.evidence[2]?.github_repo_id).toBeNull();
    expect(allBody.evidence[2]?.definition_sha256).toHaveLength(64);
    expect(allBody.evidence[2]?.created_at).toContain('T');

    const byKind = await handleHttpTool(
      runtime,
      'list_evidence',
      { kind: 'unit' },
      auth(ownerToken),
    );
    expect((byKind.body as { total: number }).total).toBe(2);

    const byResult = await handleHttpTool(
      runtime,
      'list_evidence',
      { result: 'fail' },
      auth(closerToken),
    );
    expect(byResult.status).toBe(200);
    expect((byResult.body as { total: number }).total).toBe(1);

    const byTier = await handleHttpTool(
      runtime,
      'list_evidence',
      { tier: 'real_surface_verdict' },
      auth(workerToken),
    );
    expect((byTier.body as { total: number }).total).toBe(0);

    const page = await handleHttpTool(
      runtime,
      'list_evidence',
      { limit: 2, offset: 0 },
      auth(workerToken),
    );
    const pageBody = page.body as { evidence: EvidenceRow[]; total: number; limit: number };
    expect(pageBody.total).toBe(3);
    expect(pageBody.evidence.map((row) => row.id)).toEqual([thirdId, secondId]);

    const page2 = await handleHttpTool(
      runtime,
      'list_evidence',
      { limit: 2, offset: 2 },
      auth(workerToken),
    );
    expect((page2.body as { evidence: EvidenceRow[] }).evidence.map((row) => row.id)).toEqual([
      firstId,
    ]);

    const clamped = await handleHttpTool(
      runtime,
      'list_evidence',
      { limit: 999 },
      auth(workerToken),
    );
    expect((clamped.body as { limit: number }).limit).toBe(200);

    const badFilter = await handleHttpTool(
      runtime,
      'list_evidence',
      { tier: 'bogus' },
      auth(workerToken),
    );
    expect(badFilter.status).toBe(422);

    const unauthenticated = await handleHttpTool(runtime, 'list_evidence', {}, new Headers());
    expect(unauthenticated.status).toBe(401);

    const mcpCall = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'intentmeans_list_evidence',
          arguments: { target_type: 'outcome', limit: 1 },
        },
      },
      auth(workerToken),
    );
    const structured = (
      mcpCall.body as { result: { structuredContent: { evidence: EvidenceRow[]; total: number } } }
    ).result.structuredContent;
    expect(structured.total).toBe(3);
    expect(structured.evidence).toHaveLength(1);
    expect(structured.evidence[0]?.id).toBe(thirdId);
  });

  it('record_note returns prefixed note_id and list_notes reads back with filtering and pagination', async () => {
    const blocker = await handleHttpTool(
      runtime,
      'record_note',
      { kind: 'blocker', ref_id: 'O-1', message: 'blocked on login' },
      auth(workerToken),
    );
    expect(blocker.status).toBe(200);
    const blockerBody = blocker.body as { note_id: string; event_id: unknown };
    expect(blockerBody.note_id).toMatch(/^note_[0-9a-f]+$/);
    expect(Number(blockerBody.event_id)).toBeGreaterThan(0);

    const adaptation = await handleHttpTool(
      runtime,
      'record_note',
      { kind: 'adaptation', ref_id: 'O-1', message: 'adapted approach' },
      auth(ownerToken),
    );
    expect(adaptation.status).toBe(200);
    const adaptationBody = adaptation.body as { note_id: string; event_id: unknown };
    expect(adaptationBody.note_id).toMatch(/^note_/);

    const otherBlocker = await handleHttpTool(
      runtime,
      'record_note',
      { kind: 'blocker', ref_id: 'O-2', message: 'other blocked' },
      auth(workerToken),
    );
    expect(otherBlocker.status).toBe(200);
    const otherBody = otherBlocker.body as { note_id: string; event_id: unknown };

    const all = await handleHttpTool(runtime, 'list_notes', {}, auth(workerToken));
    expect(all.status).toBe(200);
    const allBody = all.body as { notes: NoteRow[]; total: number; limit: number; offset: number };
    expect(allBody.total).toBe(3);
    expect(allBody.notes.map((note) => note.message)).toEqual([
      'other blocked',
      'adapted approach',
      'blocked on login',
    ]);
    const first = allBody.notes[0]!;
    expect(first.note_id).toBe(otherBody.note_id);
    expect(first.event_id).toBe(Number(otherBody.event_id));
    expect(first.kind).toBe('blocker');
    expect(first.ref_id).toBe('O-2');
    expect(first.principal_id).toBe(workerPrincipalId);
    expect(first.created_at).toContain('T');
    expect(allBody.notes[2]?.note_id).toBe(blockerBody.note_id);

    const byKind = await handleHttpTool(
      runtime,
      'list_notes',
      { kind: 'blocker' },
      auth(ownerToken),
    );
    expect((byKind.body as { total: number }).total).toBe(2);

    const byRef = await handleHttpTool(runtime, 'list_notes', { ref_id: 'O-1' }, auth(closerToken));
    expect(byRef.status).toBe(200);
    expect((byRef.body as { total: number }).total).toBe(2);

    const noMatch = await handleHttpTool(
      runtime,
      'list_notes',
      { kind: 'adaptation', ref_id: 'O-2' },
      auth(workerToken),
    );
    expect((noMatch.body as { total: number }).total).toBe(0);

    const page = await handleHttpTool(
      runtime,
      'list_notes',
      { limit: 1, offset: 1 },
      auth(workerToken),
    );
    const pageBody = page.body as { notes: NoteRow[]; total: number };
    expect(pageBody.total).toBe(3);
    expect(pageBody.notes[0]?.message).toBe('adapted approach');
    expect(pageBody.notes[0]?.note_id).toBe(adaptationBody.note_id);

    const closerRecord = await handleHttpTool(
      runtime,
      'record_note',
      { kind: 'blocker', message: 'closer cannot record' },
      auth(closerToken),
    );
    expect(closerRecord.status).toBe(403);

    const mcpList = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 41, method: 'tools/list' },
      auth(workerToken),
    );
    const toolNames = (
      mcpList.body as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(toolNames).toContain('intentmeans_list_notes');
    expect(toolNames).toContain('intentmeans_list_evidence');

    const mcpCall = await handleMcp(
      runtime,
      {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: { name: 'intentmeans_list_notes', arguments: { kind: 'blocker' } },
      },
      auth(closerToken),
    );
    const structured = (
      mcpCall.body as { result: { structuredContent: { notes: NoteRow[]; total: number } } }
    ).result.structuredContent;
    expect(structured.total).toBe(2);
  });

  it('capsule includes surface/status/total_outcomes and honours include_all_outcomes', async () => {
    const capsule = await handleHttpTool(runtime, 'get_intent_context', {}, auth(workerToken));
    expect(capsule.status).toBe(200);
    const body = capsule.body as {
      outcomes: Array<Record<string, unknown>>;
      total_outcomes: number;
      etag: string;
    };
    expect(body.total_outcomes).toBe(7);
    expect(body.outcomes).toHaveLength(5);
    for (const outcome of body.outcomes) {
      expect(outcome).toHaveProperty('surface');
      expect(outcome).toHaveProperty('status');
    }
    const first = body.outcomes.find((outcome) => outcome.id === 'O-1')!;
    expect(first.surface).toBe('owner_review');
    expect(first.status).toBe('active');

    const all = await handleHttpTool(
      runtime,
      'get_intent_context',
      { include_all_outcomes: true },
      auth(workerToken),
    );
    const allBody = all.body as {
      outcomes: Array<Record<string, unknown>>;
      total_outcomes: number;
      etag: string;
    };
    expect(allBody.total_outcomes).toBe(7);
    expect(allBody.outcomes).toHaveLength(7);
    expect(allBody.etag).not.toBe(body.etag);
    const pathless = allBody.outcomes.find((outcome) => outcome.id === 'O-3')!;
    expect(pathless.surface).toBeNull();
    expect(pathless.status).toBe('active');

    const capped = await handleHttpTool(
      runtime,
      'get_intent_context',
      { include_all_outcomes: false },
      auth(workerToken),
    );
    expect((capped.body as { outcomes: unknown[] }).outcomes).toHaveLength(5);
  });

  it('capsule decision filtering excludes decisions for unrelated and nonexistent paths', async () => {
    const matched = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11, paths: ['packages/auth/login.ts'] },
      auth(workerToken),
    );
    expect(matched.status).toBe(200);
    const matchedIds = (matched.body as { decisions: Array<{ id: string }> }).decisions.map(
      (decision) => decision.id,
    );
    expect(matchedIds).toContain(authDecisionId);
    expect(matchedIds).not.toContain(otherDecisionId);

    const missing = await handleHttpTool(
      runtime,
      'get_intent_context',
      { github_repo_id: 11, paths: ['nope/missing.ts'] },
      auth(workerToken),
    );
    expect(missing.status).toBe(200);
    const missingIds = (missing.body as { decisions: Array<{ id: string }> }).decisions.map(
      (decision) => decision.id,
    );
    expect(missingIds).not.toContain(authDecisionId);
    expect(missingIds).not.toContain(otherDecisionId);
    expect(missingIds).not.toContain(constrainedDecisionId);

    const allDecisions = await handleHttpTool(
      runtime,
      'get_intent_context',
      {
        github_repo_id: 11,
        paths: ['nope/missing.ts'],
        include_all_decisions: true,
      },
      auth(workerToken),
    );
    const allIds = (allDecisions.body as { decisions: Array<{ id: string }> }).decisions.map(
      (decision) => decision.id,
    );
    expect(allIds).toEqual(
      expect.arrayContaining([
        authDecisionId,
        otherDecisionId,
        cleanDecisionId,
        constrainedDecisionId,
      ]),
    );
    expect(allIds).toHaveLength(4);
  });

  it('add_watch_paths appends to an outcome, dedupes, bumps version, and updates the definition hash', async () => {
    const before = await handleHttpTool(
      runtime,
      'get_intent_context',
      { include_all_outcomes: true },
      auth(ownerToken),
    );
    const beforeBody = before.body as {
      intent_version: number;
      outcomes: Array<{ id: string; definition_sha256: string }>;
    };
    expect(beforeBody.intent_version).toBe(1);
    const beforeOutcome = beforeBody.outcomes.find((outcome) => outcome.id === 'O-1')!;
    const beforeSha = beforeOutcome.definition_sha256;

    const added = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        watch_paths: [
          { github_repo_id: 11, prefix: 'packages/billing/' },
          { github_repo_id: 11, prefix: 'packages/auth/' },
          { github_repo_id: 11, prefix: 'packages/billing/' },
        ],
      },
      auth(ownerToken),
    );
    expect(added.status).toBe(200);
    const addedBody = added.body as {
      intent_version: number;
      target_type: string;
      target_id: string;
      added_count: number;
      watch_paths: Array<{ github_repo_id: number; prefix: string }>;
      definition_sha256: string;
    };
    expect(addedBody.intent_version).toBe(2);
    expect(addedBody.target_type).toBe('outcome');
    expect(addedBody.target_id).toBe('O-1');
    expect(addedBody.added_count).toBe(1);
    expect(addedBody.watch_paths).toEqual(
      expect.arrayContaining([
        { github_repo_id: 11, prefix: 'packages/auth/' },
        { github_repo_id: 11, prefix: 'packages/billing/' },
      ]),
    );
    expect(addedBody.watch_paths).toHaveLength(2);
    expect(addedBody.definition_sha256).not.toBe(beforeSha);
    expect(addedBody.definition_sha256).toHaveLength(64);

    const after = await handleHttpTool(
      runtime,
      'get_intent_context',
      { include_all_outcomes: true },
      auth(ownerToken),
    );
    const afterBody = after.body as {
      intent_version: number;
      outcomes: Array<{ id: string; definition_sha256: string; watch_paths?: unknown }>;
    };
    expect(afterBody.intent_version).toBe(2);
    const afterOutcome = afterBody.outcomes.find((outcome) => outcome.id === 'O-1')!;
    expect(afterOutcome.definition_sha256).toBe(addedBody.definition_sha256);
    expect(afterOutcome.watch_paths).toEqual(
      expect.arrayContaining([{ github_repo_id: 11, prefix: 'packages/billing/' }]),
    );

    const duplicate = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'packages/billing/' }],
      },
      auth(ownerToken),
    );
    expect(duplicate.status).toBe(200);
    const duplicateBody = duplicate.body as { intent_version: number; added_count: number };
    expect(duplicateBody.added_count).toBe(0);
    expect(duplicateBody.intent_version).toBe(3);
  });

  it('add_watch_paths can add the first watch path to a pathless outcome', async () => {
    const added = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-3',
        watch_paths: [{ github_repo_id: 99, prefix: 'apps/other/' }],
      },
      auth(ownerToken),
    );
    expect(added.status).toBe(200);
    const addedBody = added.body as {
      intent_version: number;
      added_count: number;
      watch_paths: Array<{ github_repo_id: number; prefix: string }>;
    };
    expect(addedBody.intent_version).toBe(2);
    expect(addedBody.added_count).toBe(1);
    expect(addedBody.watch_paths).toEqual([{ github_repo_id: 99, prefix: 'apps/other/' }]);
  });

  it('add_watch_paths appends to a constraint and updates its definition hash', async () => {
    const before = await handleHttpTool(runtime, 'get_intent_context', {}, auth(ownerToken));
    const beforeBody = before.body as {
      constraints: Array<{ id: string; definition_sha256: string }>;
    };
    const beforeSha = beforeBody.constraints.find((item) => item.id === 'C-1')?.definition_sha256;

    const added = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'constraint',
        target_id: 'C-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'apps/clinic/' }],
      },
      auth(ownerToken),
    );
    expect(added.status).toBe(200);
    const addedBody = added.body as {
      intent_version: number;
      added_count: number;
      watch_paths: Array<{ github_repo_id: number; prefix: string }>;
      definition_sha256: string;
    };
    expect(addedBody.intent_version).toBe(2);
    expect(addedBody.added_count).toBe(1);
    expect(addedBody.watch_paths).toEqual([
      { github_repo_id: 11, prefix: 'packages/auth/' },
      { github_repo_id: 11, prefix: 'apps/clinic/' },
    ]);
    expect(addedBody.definition_sha256).not.toBe(beforeSha);
  });

  it('add_watch_paths refuses to narrow a merge-blocking constraint that applies to every PR', async () => {
    const snapshot = async () => ({
      project: await runtime.db.query('SELECT intent_version FROM projects'),
      versions: await runtime.db.query(
        'SELECT version, constraints FROM intent_versions ORDER BY version',
      ),
      events: await runtime.db.query("SELECT id FROM events WHERE kind = 'intent_updated'"),
    });
    const before = await snapshot();

    const refused = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'constraint',
        target_id: 'C-CLIN-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'apps/clinic/' }],
      },
      auth(ownerToken),
    );

    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      error: 'VALIDATION_ERROR',
      message: expect.stringContaining('applies to every PR'),
    });
    expect(await snapshot()).toEqual(before);
  });

  it('add_watch_paths can add the first path to a constraint that does not block merges', async () => {
    await runtime.db.query(
      `UPDATE intent_versions SET constraints = (
         SELECT jsonb_agg(CASE WHEN c->>'id' = 'C-CLIN-1' THEN jsonb_set(c, '{blocks_merge}', 'false') ELSE c END)
         FROM jsonb_array_elements(constraints) c
       )`,
    );
    const added = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'constraint',
        target_id: 'C-CLIN-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'apps/clinic/' }],
      },
      auth(ownerToken),
    );
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      added_count: 1,
      watch_paths: [{ github_repo_id: 11, prefix: 'apps/clinic/' }],
    });
  });

  it('add_watch_paths rejects globs, invalid paths, unknown targets/repos, empty lists, and non-owner roles', async () => {
    const workerAttempt = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'packages/billing/' }],
      },
      auth(workerToken),
    );
    expect(workerAttempt.status).toBe(403);
    expect((workerAttempt.body as { error: string }).error).toBe('FORBIDDEN_ROLE');

    const closerAttempt = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'packages/billing/' }],
      },
      auth(closerToken),
    );
    expect(closerAttempt.status).toBe(403);

    const empty = await handleHttpTool(
      runtime,
      'add_watch_paths',
      { target_type: 'outcome', target_id: 'O-1', watch_paths: [] },
      auth(ownerToken),
    );
    expect(empty.status).toBe(422);

    const glob = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'packages/**' }],
      },
      auth(ownerToken),
    );
    expect(glob.status).toBe(422);
    expect((glob.body as { error: string }).error).toBe('VALIDATION_ERROR');

    const invalid = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        watch_paths: [{ github_repo_id: 11, prefix: '../evil' }],
      },
      auth(ownerToken),
    );
    expect(invalid.status).toBe(422);

    const unknownRepo = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-1',
        watch_paths: [{ github_repo_id: 999, prefix: 'apps/x/' }],
      },
      auth(ownerToken),
    );
    expect(unknownRepo.status).toBe(404);
    expect((unknownRepo.body as { error: string }).error).toBe('NOT_FOUND');

    const unknownOutcome = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'outcome',
        target_id: 'O-NOPE',
        watch_paths: [{ github_repo_id: 11, prefix: 'apps/x/' }],
      },
      auth(ownerToken),
    );
    expect(unknownOutcome.status).toBe(404);

    const unknownConstraint = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'constraint',
        target_id: 'C-NOPE',
        watch_paths: [{ github_repo_id: 11, prefix: 'apps/x/' }],
      },
      auth(ownerToken),
    );
    expect(unknownConstraint.status).toBe(404);

    const badTargetType = await handleHttpTool(
      runtime,
      'add_watch_paths',
      {
        target_type: 'decision',
        target_id: 'O-1',
        watch_paths: [{ github_repo_id: 11, prefix: 'apps/x/' }],
      },
      auth(ownerToken),
    );
    expect(badTargetType.status).toBe(422);

    const capsule = await handleHttpTool(runtime, 'get_intent_context', {}, auth(ownerToken));
    expect((capsule.body as { intent_version: number }).intent_version).toBe(1);

    const ownerTools = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 51, method: 'tools/list' },
      auth(ownerToken),
    );
    const ownerNames = (
      ownerTools.body as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(ownerNames).toContain('intentmeans_add_watch_paths');

    const workerTools = await handleMcp(
      runtime,
      { jsonrpc: '2.0', id: 52, method: 'tools/list' },
      auth(workerToken),
    );
    const workerNames = (
      workerTools.body as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((tool) => tool.name);
    expect(workerNames).not.toContain('intentmeans_add_watch_paths');
    expect(workerNames).toContain('intentmeans_list_evidence');
    expect(workerNames).toContain('intentmeans_list_notes');
  });

  it('fake-GitHub mode allows constraint evidence with all watch paths missing while strict mode rejects it', async () => {
    const payload = {
      target_type: 'constraint',
      target_id: 'C-1',
      github_repo_id: 11,
      head_sha: MISSING_SHA,
      kind: 'unit',
      uri: 'https://example.test/missing/1',
      result: 'pass',
    };

    const strict = await handleHttpTool(runtime, 'record_evidence', payload, auth(workerToken));
    expect(strict.status).toBe(422);
    expect((strict.body as { error: string }).error).toBe('ALL_WATCH_PATHS_MISSING');

    const seeded = await handleHttpTool(
      runtime,
      'record_evidence',
      { ...payload, head_sha: SHA, uri: 'https://example.test/seeded/1' },
      auth(workerToken),
    );
    expect(seeded.status).toBe(200);
    expect((seeded.body as { watch_tree_sha: string }).watch_tree_sha).toHaveLength(64);

    process.env.INTENTMEANS_LOCAL_GITHUB_FAKE = '1';
    try {
      const fakeAllowed = await handleHttpTool(
        runtime,
        'record_evidence',
        { ...payload, uri: 'https://example.test/missing/2', summary: 'local fake ok' },
        auth(workerToken),
      );
      expect(fakeAllowed.status).toBe(200);
      expect((fakeAllowed.body as { watch_tree_sha: string | null }).watch_tree_sha).toBeNull();
      expect((fakeAllowed.body as { summary: string }).summary).toBe('local fake ok');
    } finally {
      delete process.env.INTENTMEANS_LOCAL_GITHUB_FAKE;
    }

    const strictAgain = await handleHttpTool(
      runtime,
      'record_evidence',
      { ...payload, uri: 'https://example.test/missing/3' },
      auth(workerToken),
    );
    expect(strictAgain.status).toBe(422);
    expect((strictAgain.body as { error: string }).error).toBe('ALL_WATCH_PATHS_MISSING');
  });
});
