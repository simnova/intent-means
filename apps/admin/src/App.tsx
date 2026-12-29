import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Link,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { AdminPage, AdminProjectPage } from './admin';
import {
  type Bootstrap,
  type ConsoleState,
  callTool,
  fetchBootstrap,
  fetchConsole,
  fetchSession,
  type PersonaKey,
} from './api';
import {
  CaliperMark,
  LockedIntentBar,
  ProvenanceDrawer,
  ReviewSurfaceBadge,
  ReviewSurfaceChoice,
  type ReviewSurfaceChoiceValue,
  StaleHeadGuard,
  StruckVerdictStamp,
  ThrowSwitch,
  UnsealedSocket,
} from './components';
import { BoundedContextMap, UbiquitousLanguageList } from './domain-model';

const NAV = [
  ['/', 'Brand'],
  ['/map', 'State map'],
  ['/engineer', 'Engineer'],
  ['/engineer/handoff', 'Handoff'],
  ['/closer', 'Closer'],
  ['/closer/confirm', 'Confirm'],
  ['/owner', 'Cage Match'],
  ['/owner/settle', 'Charter'],
  ['/admin', 'Admin'],
] as const;

type DogfoodProject = 'openclinxr' | 'intentmeans';

function Shell({
  children,
  sessionNote,
  persona,
  setPersona,
  dogfood,
  dogfoodProject,
  setDogfoodProject,
}: {
  children: React.ReactNode;
  sessionNote: string;
  persona: PersonaKey;
  setPersona: (persona: PersonaKey) => void;
  dogfood: boolean;
  dogfoodProject: DogfoodProject;
  setDogfoodProject: (project: DogfoodProject) => void;
}) {
  const location = useLocation();
  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <CaliperMark />
          INTENTMEANS
          <small>FIELD INSTRUMENT · WORKSHOP STAMP · FINAL SYSTEM</small>
        </div>
        <div className="status-pill" data-testid="session-status">
          {sessionNote}
        </div>
      </header>
      <div className="vernier" aria-hidden="true" />
      <div className="main">
        {dogfood ? (
          <>
            {/* biome-ignore lint/a11y/useSemanticElements: keep the existing div layout; role="group" with aria-label exposes this switcher to assistive tech */}
            <div className="persona-bar" role="group" aria-label="Dogfood project">
              <ThrowSwitch
                testId="project-openclinxr"
                tone={dogfoodProject === 'openclinxr' ? 'dark' : 'default'}
                pressed={dogfoodProject === 'openclinxr'}
                onClick={() => setDogfoodProject('openclinxr')}
              >
                OpenClinXR
              </ThrowSwitch>
              <ThrowSwitch
                testId="project-intentmeans"
                tone={dogfoodProject === 'intentmeans' ? 'dark' : 'default'}
                pressed={dogfoodProject === 'intentmeans'}
                onClick={() => setDogfoodProject('intentmeans')}
              >
                IntentMeans self-model
              </ThrowSwitch>
            </div>
            {/* biome-ignore lint/a11y/useSemanticElements: keep the existing div layout; role="group" with aria-label exposes this switcher to assistive tech */}
            <div className="persona-bar" role="group" aria-label="Dogfood persona">
              {(['engineer', 'closer', 'owner'] as const).map((key) => (
                <ThrowSwitch
                  key={key}
                  testId={`persona-${key}`}
                  tone={persona === key ? 'dark' : 'default'}
                  pressed={persona === key}
                  onClick={() => setPersona(key)}
                >
                  {key}
                </ThrowSwitch>
              ))}
            </div>
          </>
        ) : null}
        <nav className="nav" aria-label="Admin screens">
          {NAV.map(([href, label]) => (
            <Link
              key={href}
              to={href}
              aria-current={location.pathname === href ? 'page' : undefined}
            >
              {label}
            </Link>
          ))}
        </nav>
        {children}
      </div>
      <footer className="footer">
        Token spec · 14 bound color variants · Inter / PT Mono / PT Serif · Zero AI gradients or
        glow
      </footer>
    </div>
  );
}

function AdminProjectRoute({
  session,
}: {
  session: Parameters<typeof AdminProjectPage>[0]['session'];
}) {
  const { projectId } = useParams();
  return <AdminProjectPage key={projectId ?? ''} session={session} />;
}

function BrandPage({ state }: { state: ConsoleState | null }) {
  return (
    <section>
      <div className="kicker">01 / MAKER HARDWARE IDENTITY + STRUCK INK ATTESTATION</div>
      <h1>
        Pin the proof.
        <br />
        Strike the seal.
        <br />
        Ship the dream.
      </h1>
      <p>
        Frontier-lab agent control, built on a machined daylight chassis for all-day cross-persona
        clarity. Automated runs stay hollow and unsealed. Human verdicts strike Signal Green.
      </p>
      <div className="grid-2">
        <div className="card titanium">
          <div className="kicker">MAKER'S MARK · THE PINNED CALIPER</div>
          <p>
            Fixed vertical rail for Durable Intent. Sliding jaw + safety orange pin for provisional
            Means.
          </p>
        </div>
        <div className="card">
          <div className="tokens">
            <div className="swatch">CHASSIS #F2F1ED</div>
            <div className="swatch carbon">CARBON #141517</div>
            <div className="swatch orange">SAFETY ORANGE #FF4D00</div>
            <div className="swatch green">SIGNAL GREEN #0E7A4B</div>
          </div>
        </div>
      </div>
      <div className="grid-2" style={{ marginTop: 16 }}>
        <div data-testid="brand-unsealed-example">
          <div className="kicker">STYLE EXAMPLE · UNSEALED SOCKET</div>
          <UnsealedSocket>AUTOMATED · UNSEALED — zero settlement authority</UnsealedSocket>
        </div>
        <div className="card" data-testid="brand-seal-explanation">
          <div className="kicker">HOW SEALING WORKS</div>
          <p>
            Automated runs stay unsealed and carry no settlement authority. Signal Green needs a
            SHA-pinned human verdict recorded against a specific commit; this page shows no verdict,
            person, SHA, date, or test count unless it is in console state.
          </p>
        </div>
      </div>
      {(state?.personas ?? [])
        .filter((persona) => persona.automated && persona.harness !== 'human')
        .map((persona) => (
          <div key={persona.principal_id} style={{ marginTop: 8 }}>
            <UnsealedSocket>
              AUTOMATED · UNSEALED · {persona.display_name} / {persona.harness} —{' '}
              {persona.personality ?? 'agent contributor'}
            </UnsealedSocket>
          </div>
        ))}
      <ProvenanceDrawer>
        SHA-256 digests, watch-path maps, and constraint definition hashes stay collapsed here.
        {state ? ` Project ${state.project.name}.` : ''}
      </ProvenanceDrawer>
    </section>
  );
}

function MapPage({ state }: { state: ConsoleState | null }) {
  const selfModel = state?.project.id === 'prj_intentmeans';
  const crossingPrs = (state?.pull_requests ?? []).filter(
    (pr) => (pr.blast_radius?.crossed_bounded_contexts ?? []).length > 0,
  );
  return (
    <section>
      <div className="kicker">
        STATE-TRANSITION ARCHITECTURE · FRONTIER AGENT CONTROL FOR MAKERS
      </div>
      <h1>
        {selfModel
          ? 'IntentMeans Bounded Contexts map this repository onto Durable Intent'
          : 'How work moves from a pull request to a settled charter entry'}
      </h1>
      <LockedIntentBar
        intentVersion={state?.project.intent_version}
        constraints={(state?.locked_constraints ?? []).map((item) => item.id)}
      />
      {state?.intent.purpose ? (
        <div className="card" data-testid="state-map-purpose" style={{ marginBottom: 12 }}>
          <div className="kicker">DURABLE INTENT · PURPOSE</div>
          <p>{state.intent.purpose}</p>
        </div>
      ) : null}
      <BoundedContextMap contexts={state?.bounded_contexts ?? []} />
      {crossingPrs.length > 0 ? (
        <div className="card" data-testid="crossed-contexts" style={{ marginTop: 12 }}>
          <div className="kicker">PR SCOPE · CROSSED BOUNDED CONTEXTS</div>
          {crossingPrs.map((pr) => (
            <div
              key={`${pr.github_repo_id}-${pr.pr_number}`}
              data-testid="crossed-context-row"
              style={{ marginTop: 8 }}
            >
              <p>
                <strong>PR #{pr.pr_number}</strong>{' '}
                <span className="mono">{pr.head_sha_short || pr.head_sha.slice(0, 7)}</span>
              </p>
              {(pr.blast_radius?.crossed_bounded_contexts ?? []).map((entry) => (
                <p key={entry.context_key} className="mono">
                  {entry.name ? `${entry.context_key} (${entry.name})` : entry.context_key}
                  {entry.matched_paths.length > 0 ? `: ${entry.matched_paths.join(' · ')}` : ''}
                </p>
              ))}
            </div>
          ))}
        </div>
      ) : null}
      {selfModel ? (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="kicker">SELF-MODEL · UX HARD CONSTRAINTS</div>
          {(state?.locked_constraints ?? []).map((constraint) => (
            <p key={constraint.id}>
              <strong>{constraint.id}</strong> {constraint.invariant}
            </p>
          ))}
        </div>
      ) : (
        <>
          <div className="card">
            <div className="kicker">FLOW 01 · ORG ENGINEER</div>
            <p>Scope gate → amber triage → pinned handoff → green cleared.</p>
          </div>
          <div className="card" style={{ marginTop: 12 }}>
            <div className="kicker">FLOW 02 · DELEGATED CLOSER</div>
            <p>Plain-language review → confirm + stale-head guard → struck receipt.</p>
          </div>
          <div className="card" style={{ marginTop: 12 }}>
            <div className="kicker">FLOW 03 · PROJECT OWNER</div>
            <p>Cage match gating → proof attached → 5-row settlement diff → certified charter.</p>
          </div>
        </>
      )}
    </section>
  );
}

function EngineerPage({ state }: { state: ConsoleState | null }) {
  const pr = state?.pull_requests[0];
  const [copied, setCopied] = useState(false);
  return (
    <section>
      <div className="kicker">ADVISORY GATE · DOES NOT BLOCK MERGE</div>
      <h1>PR #{pr?.pr_number ?? 13} touches one path group too many.</h1>
      <div className="grid-3">
        <div className="card" data-testid="changed-paths">
          <div className="kicker">01 / CHANGED PATHS</div>
          <h2>
            {pr?.path_groups.length ?? 3} path groups touched; limit {pr?.path_group_limit ?? 2}
          </h2>
          {(pr?.path_groups ?? []).map((group) => (
            <div key={group.group} className={`card ${group.over_limit ? 'amber' : ''}`}>
              <strong>{group.group}</strong>
              {group.paths.map((path) => (
                <div key={path} className="mono">
                  {path}
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="card">
          <div className="kicker">02 / TRIGGERED CONSTRAINTS</div>
          {(pr?.triggered_constraints ?? [])
            .filter((item) => item.touched)
            .map((item) => (
              <div key={item.id} className="card amber">
                <strong>{item.id}</strong>
                <p>{item.invariant}</p>
              </div>
            ))}
        </div>
        <div className="card">
          <div className="kicker">03 / TO CLEAR AMBER</div>
          <p>Split out packages/kernel, or copy a SHA-pinned handoff for the owner.</p>
          <ThrowSwitch
            testId="copy-pinned-handoff"
            tone="primary"
            onClick={() => {
              void navigator.clipboard?.writeText(pr?.head_sha ?? '');
              setCopied(true);
            }}
          >
            {copied
              ? 'COPIED PINNED HANDOFF'
              : `COPY PINNED HANDOFF (${pr?.head_sha_short ?? '2a5c992'})`}
          </ThrowSwitch>
        </div>
      </div>
      <UnsealedSocket>
        AUTOMATED · UNSEALED CI suite passed, but only scope grouping triggered Amber.
      </UnsealedSocket>
      <ProvenanceDrawer>
        commit {pr?.head_sha} · files {(pr?.changed_files ?? []).join(', ')}
      </ProvenanceDrawer>
    </section>
  );
}

function HandoffPage({ state }: { state: ConsoleState | null }) {
  const pr = state?.pull_requests[0];
  const cleared = Boolean(pr?.cleared);
  const humanVerdictAttached = Boolean(pr?.human_verdict_attached);
  // Gate cleared is not a sealed verdict: green and the struck stamp require
  // a human verdict attached to this SHA as well as a cleared gate.
  const sealed = cleared && humanVerdictAttached;
  if (!state) {
    return (
      <section>
        <div className="kicker">STATE TRANSITION · HOW AMBER RESOLVES WITHOUT DEAD ENDS</div>
        <h1>From pinned handoff through the gate</h1>
        <div className="card" data-testid="handoff-no-state">
          <div className="kicker">CONSOLE STATE</div>
          <p>Console state is loading or unavailable.</p>
        </div>
      </section>
    );
  }
  if (!pr) {
    return (
      <section>
        <div className="kicker">STATE TRANSITION · HOW AMBER RESOLVES WITHOUT DEAD ENDS</div>
        <h1>From pinned handoff through the gate</h1>
        <div className="card" data-testid="handoff-no-pr">
          <div className="kicker">NO OPEN PR</div>
          <p>No open pull request.</p>
        </div>
      </section>
    );
  }
  return (
    <section>
      <div className="kicker">STATE TRANSITION · HOW AMBER RESOLVES WITHOUT DEAD ENDS</div>
      <h1>
        {sealed
          ? 'From pinned handoff to a cleared Green gate'
          : 'From pinned handoff through the gate'}
      </h1>
      <div className="grid-2">
        <div className="card amber" data-testid="handoff-before">
          <div className="kicker">BEFORE · HANDOFF PINNED</div>
          <p className="mono">SHA {pr.head_sha_short}</p>
          <UnsealedSocket>
            Waiting on commit split or Owner attestation. New push auto-refreshes SHA.
          </UnsealedSocket>
        </div>
        <div className={`card ${sealed ? 'green' : ''}`} data-testid="handoff-after">
          <div className="kicker">
            {sealed
              ? 'AFTER · GREEN CLEARED'
              : cleared
                ? 'AFTER · GATE CLEARED · NO HUMAN VERDICT ATTACHED'
                : 'AFTER · PENDING'}
          </div>
          {sealed ? (
            <StruckVerdictStamp
              title="SEALED · GATE CLEARED"
              quote="Scope budget satisfied and a human verdict is attached to this SHA."
              meta={`SHA ${pr.head_sha_short}`}
            />
          ) : cleared ? (
            <p>The gate is cleared with no human verdict attached.</p>
          ) : (
            <p>Gate stays Amber until the watched path-group budget is restored.</p>
          )}
        </div>
      </div>
      <ProvenanceDrawer>Pinned SHA {pr.head_sha}</ProvenanceDrawer>
    </section>
  );
}

function CloserPage({
  state,
  notes,
  setNotes,
  outcome,
  setOutcome,
}: {
  state: ConsoleState | null;
  notes: string;
  setNotes: (value: string) => void;
  outcome: 'pass' | 'tweak' | 'fail' | null;
  setOutcome: (value: 'pass' | 'tweak' | 'fail') => void;
}) {
  const navigate = useNavigate();
  return (
    <section>
      <div className="kicker">PLAIN-LANGUAGE CLINICAL ATTESTATION · WORN META QUEST 3 CHECK</div>
      <h1>Does the new Quest 3 build feel smooth and clear for clinical use?</h1>
      <p>
        Welcome. No engineering tools or code review required — wear the Quest 3 build and record
        your verdict.
      </p>
      <div className="grid-2">
        <div className="card">
          <div className="kicker">01 / WHAT YOU ARE TESTING</div>
          <h2>Foveated OpenXR Compositor (v2.4)</h2>
          <ol>
            <li>Visual comfort for 5+ minutes.</li>
            <li>Chart legibility at exam distance.</li>
            <li>Motion smoothness around the exam bay.</li>
          </ol>
          <div className="card titanium">
            Your review confirms visual comfort and legibility for this specific prototype build
            only. It is NOT a formal FDA regulatory sign-off or general medical clearance.
          </div>
        </div>
        <div className="card">
          <div className="kicker">02 / RECORD YOUR REAL-SURFACE VERDICT</div>
          <div className="grid-3">
            {(
              [
                ['pass', 'Pass'],
                ['tweak', 'Needs Revision'],
                ['fail', 'Fail'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="choice"
                data-testid={`verdict-${value}`}
                aria-pressed={outcome === value}
                onClick={() => setOutcome(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <label>
            Required observation notes
            <textarea
              data-testid="verdict-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              rows={5}
              style={{ width: '100%', marginTop: 8 }}
            />
          </label>
          <p className="mono">{notes.length} characters</p>
          <ThrowSwitch
            testId="review-confirm-verdict"
            tone="go"
            disabled={!outcome || notes.trim().length < 8}
            onClick={() => navigate('/closer/confirm')}
          >
            REVIEW & CONFIRM VERDICT →
          </ThrowSwitch>
        </div>
      </div>
      <ProvenanceDrawer>
        SHA {state?.pull_requests[0]?.head_sha} · Quest 3 runtime hash
      </ProvenanceDrawer>
    </section>
  );
}

const REVIEWED_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

function ConfirmPage({
  state,
  notes,
  outcome,
  token,
  dogfood,
  onDone,
}: {
  state: ConsoleState | null;
  notes: string;
  outcome: 'pass' | 'tweak' | 'fail' | null;
  token: string;
  dogfood: boolean;
  onDone: () => Promise<void>;
}) {
  const rawCurrent = state?.pull_requests[0]?.head_sha ?? '';
  // Only a well-formed commit SHA may be pinned in browser storage: the
  // value arrives from the server response, so an unexpected shape is
  // treated as absent rather than stored and trusted later.
  const current = REVIEWED_SHA_PATTERN.test(rawCurrent) ? rawCurrent : '';
  const [pinned] = useState(() => {
    const stored = sessionStorage.getItem('im-reviewed-sha');
    if (stored && REVIEWED_SHA_PATTERN.test(stored)) return stored;
    if (current) sessionStorage.setItem('im-reviewed-sha', current);
    return current;
  });
  const stale = Boolean(pinned && current && pinned !== current);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // No default: the reviewer must explicitly choose where the verdict
  // happened. headset_worn is never assumed silently.
  const [reviewSurfaceChoice, setReviewSurfaceChoice] = useState<ReviewSurfaceChoiceValue | null>(
    null,
  );
  // Signal Green is reserved for a SHA-pinned human verdict: the receipt
  // card (and its stamp) turn green only once a receipt exists.
  const hasReceipt = Boolean(receipt || state?.receipts[0]);

  async function seal() {
    if (!reviewSurfaceChoice) {
      setError('Choose the review surface (web-reviewed or headset-worn) before sealing.');
      return;
    }
    setError(null);
    try {
      await callTool(token, 'confirm_human_verdict', {
        expected_head_sha: pinned,
        github_repo_id: state?.pull_requests[0]?.github_repo_id,
        pr_number: state?.pull_requests[0]?.pr_number,
      });
      await callTool(token, 'record_evidence', {
        target_type: 'constraint',
        target_id: 'CON-CLIN-03',
        github_repo_id: state?.pull_requests[0]?.github_repo_id,
        head_sha: pinned,
        kind: 'trace',
        uri: 'intentmeans://closer/quest3',
        tier: 'real_surface_verdict',
        review_surface: reviewSurfaceChoice,
        result: outcome === 'pass' ? 'pass' : outcome === 'fail' ? 'fail' : 'partial',
        summary: notes,
      });
      setReceipt('EV-2026-1225-041');
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Seal failed');
    }
  }

  return (
    <section>
      <div className="kicker">
        CLINICAL CLOSER COMPLETION · CONFIRMATION, STALE-HEAD INTERLOCK & RECEIPT
      </div>
      <h1>Confirm verdict, guard against silent head drift, and strike the receipt</h1>
      <div className="grid-3">
        <div className="card">
          <div className="kicker">01 / CONFIRMATION PREVIEW</div>
          <p>Before: Pending worn Quest 3 review</p>
          <p>After: Pass ({outcome ?? 'unset'})</p>
          <p className="serif">{notes}</p>
          <ReviewSurfaceChoice
            value={reviewSurfaceChoice}
            onChange={setReviewSurfaceChoice}
            testIdPrefix="review-surface-choice"
          />
          <ThrowSwitch
            testId="confirm-strike-seal"
            tone="go"
            disabled={stale || !outcome || !reviewSurfaceChoice}
            onClick={() => void seal()}
          >
            CONFIRM & STRIKE VERDICT SEAL
          </ThrowSwitch>
        </div>
        <div>
          {stale || error?.includes('STALE_HEAD') ? (
            <StaleHeadGuard reviewedSha={pinned} newestSha={current || '8b4d110'} />
          ) : (
            <div className="card carbon">
              <div className="kicker">STALE-HEAD GUARD ARMED</div>
              <p>If a newer commit lands mid-review, borrowed legitimacy is blocked.</p>
            </div>
          )}
          {dogfood ? (
            <ThrowSwitch
              testId="simulate-stale-head"
              tone="primary"
              onClick={() =>
                void fetch('/api/dev/stale-head', { method: 'POST' }).then(() => onDone())
              }
            >
              LOAD NEWER HEAD & RE-TEST
            </ThrowSwitch>
          ) : null}
          {stale ? (
            <ThrowSwitch
              testId="repin-newest-head"
              onClick={() => {
                sessionStorage.setItem('im-reviewed-sha', current);
                window.location.reload();
              }}
            >
              PIN STRICTLY TO NEW HEAD {current.slice(0, 7)}
            </ThrowSwitch>
          ) : null}
        </div>
        <div className={`card ${hasReceipt ? 'green' : ''}`} data-testid="sealed-receipt">
          <div className="kicker">02 / RECORDED RECEIPT</div>
          {hasReceipt ? (
            <>
              <StruckVerdictStamp
                title={
                  state?.receipts[0]?.review_surface === 'web_reviewed'
                    ? 'WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)'
                    : 'SEALED · REAL-SURFACE PASS'
                }
                quote={notes || state?.receipts[0]?.summary || 'Verdict sealed'}
                meta={`SHA ${(pinned || '').slice(0, 7)}`}
              />
              <ReviewSurfaceBadge
                reviewSurface={
                  receipt
                    ? reviewSurfaceChoice
                    : (state?.receipts[0]?.review_surface as
                        | 'web_reviewed'
                        | 'headset_worn'
                        | 'automated'
                        | null
                        | undefined)
                }
                environmentTier={receipt ? undefined : state?.receipts[0]?.environment_tier}
              />
            </>
          ) : (
            <UnsealedSocket>Receipt issues only after a SHA-pinned human seal.</UnsealedSocket>
          )}
        </div>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      <ProvenanceDrawer>commit {pinned} · receipt EV-2026-1225-041</ProvenanceDrawer>
    </section>
  );
}

type ConsoleDecision = ConsoleState['decisions'][number];

// The contender and SHA settlement may submit. Null keeps settlement locked.
function settlementTarget(decision: ConsoleDecision | undefined) {
  if (decision?.status !== 'awaiting_real_surface' || !decision.settle_unlocked) {
    return null;
  }
  const index = decision.contenders.findIndex(
    (item) => item.id === decision.settleable_contender_id,
  );
  const contender = decision.contenders[index];
  if (!contender?.proof_attached || !decision.verified_head_sha) {
    return null;
  }
  return { contender, number: index + 1, headSha: decision.verified_head_sha };
}

// Default to the first decision settlement may actually submit, then the
// first awaiting one. The picker can override either.
function defaultDecision(decisions: ConsoleDecision[]) {
  return (
    decisions.find((item) => settlementTarget(item)) ??
    decisions.find((item) => item.status === 'awaiting_real_surface') ??
    decisions[0]
  );
}

function selectedDecision(decisions: ConsoleDecision[], selectedId: string | null) {
  return decisions.find((item) => item.id === selectedId) ?? defaultDecision(decisions);
}

// select_winner rejects any kind outside the decision surface's
// accepted_kinds, so never fall back to a hard-coded kind: prefer 'trace'
// only when the surface accepts it, otherwise its first accepted kind.
function settlementKind(state: ConsoleState | null, decision: ConsoleDecision | undefined) {
  const accepted =
    state?.profile?.surfaces?.find((surface) => surface.id === decision?.surface)?.accepted_kinds ??
    [];
  const kinds = accepted.filter((kind) => typeof kind === 'string' && kind.length > 0);
  return kinds.includes('trace') ? 'trace' : kinds[0];
}

function DecisionPicker({
  decisions,
  value,
  onChange,
  testId,
}: {
  decisions: ConsoleDecision[];
  value: string;
  onChange: (decisionId: string) => void;
  testId: string;
}) {
  if (decisions.length <= 1) {
    return null;
  }
  return (
    <label style={{ display: 'block', marginTop: 12 }}>
      Decision to settle
      <select
        data-testid={testId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        style={{ display: 'block', marginTop: 8 }}
      >
        {decisions.map((item) => (
          <option key={item.id} value={item.id}>
            {item.id} · {item.status}
            {settlementTarget(item) ? ' · settle unlocked' : ''} — {item.question}
          </option>
        ))}
      </select>
    </label>
  );
}

function OwnerPage({
  state,
  token,
  onDone,
}: {
  state: ConsoleState | null;
  token: string;
  onDone: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const decisions = state?.decisions ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const decision = selectedDecision(decisions, selectedId);
  const target = settlementTarget(decision);
  return (
    <section>
      <div className="kicker">PROJECT OWNER CONSOLE · CAGE MATCH</div>
      <h1>{decision ? `${decision.id} · Open Cage Match` : 'No open Cage Match decisions'}</h1>
      <p>
        Side-by-side CTA gating: hollow automated runs cannot unlock settlement until a struck human
        stamp drops the pin.
      </p>
      <DecisionPicker
        decisions={decisions}
        value={decision?.id ?? ''}
        onChange={setSelectedId}
        testId="owner-decision-picker"
      />
      {decisions.map((item) => (
        <div
          key={item.id}
          className="card"
          data-testid="cage-match-decision"
          data-selected={item.id === decision?.id ? 'true' : undefined}
          style={{ marginTop: 12 }}
        >
          <div className="kicker">
            {item.id} · {item.status}
          </div>
          <p>{item.question}</p>
          <div className="grid-2">
            {item.contenders.map((contender, index) => (
              <div key={contender.id} className={`card ${contender.proof_attached ? 'green' : ''}`}>
                <div className="kicker">CONTENDER 0{index + 1}</div>
                <h2>{contender.label}</h2>
                {contender.proof_attached ? (
                  <>
                    <StruckVerdictStamp
                      title={
                        contender.human_verdict?.review_surface === 'web_reviewed'
                          ? 'WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)'
                          : 'SEALED · HUMAN VERDICT'
                      }
                      quote={
                        contender.human_verdict?.summary ?? 'SHA-pinned human verdict attached.'
                      }
                      meta={contender.id}
                    />
                    <ReviewSurfaceBadge
                      reviewSurface={
                        contender.human_verdict?.review_surface as
                          | 'web_reviewed'
                          | 'headset_worn'
                          | 'automated'
                          | null
                          | undefined
                      }
                      environmentTier={contender.human_verdict?.environment_tier}
                    />
                  </>
                ) : contender.human_verdict ? (
                  <div data-testid="unproven-human-verdict">
                    <p>
                      <strong>
                        HUMAN VERDICT · {contender.human_verdict.result.toUpperCase()}
                        {contender.human_verdict.result === 'pass'
                          ? ' · NOT VALID FOR THE CURRENT HEAD OR REQUIRED SURFACE'
                          : ''}
                      </strong>
                    </p>
                    <p className="serif">{contender.human_verdict.summary}</p>
                    <p className="mono">
                      SHA {contender.human_verdict.head_sha?.slice(0, 7) ?? 'not recorded'}
                    </p>
                  </div>
                ) : (
                  <UnsealedSocket>
                    AUTOMATED · UNSEALED — harness evidence cannot certify this Contender
                  </UnsealedSocket>
                )}
                {contender.automated_runs.map((run) => (
                  <UnsealedSocket key={run.summary ?? contender.id}>
                    AUTOMATED · {run.persona?.display_name ?? 'agent'} · {run.summary}
                  </UnsealedSocket>
                ))}
              </div>
            ))}
          </div>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
        <ThrowSwitch
          testId="request-human-proof"
          tone="primary"
          disabled={!decision}
          onClick={() =>
            void callTool(token, 'record_note', {
              kind: 'blocker',
              ref_id: decision?.id ?? 'decision',
              message: `Request human proof for ${decision?.id ?? 'decision'}`,
            }).then(onDone)
          }
        >
          REQUEST HUMAN PROOF
        </ThrowSwitch>
        {target ? (
          <ThrowSwitch
            testId="settle-decision"
            tone="go"
            onClick={() =>
              navigate(`/owner/settle?decision=${encodeURIComponent(decision?.id ?? '')}`)
            }
          >
            SETTLE {decision?.id} ON CONTENDER {target.number}
          </ThrowSwitch>
        ) : (
          <ThrowSwitch testId="settle-decision-locked" disabled>
            SETTLE {decision?.id ?? 'DECISION'} (LOCKED)
          </ThrowSwitch>
        )}
      </div>
      <LockedIntentBar
        intentVersion={state?.project.intent_version}
        constraints={(decision?.constraint_ids ?? state?.locked_constraints ?? []).map((item) =>
          typeof item === 'string' ? item : item.id,
        )}
      />
      <ProvenanceDrawer>
        decision {decision?.id} version {decision?.version}
      </ProvenanceDrawer>
    </section>
  );
}

function SettlePage({
  state,
  token,
  onDone,
}: {
  state: ConsoleState | null;
  token: string;
  onDone: () => Promise<void>;
}) {
  const [searchParams] = useSearchParams();
  // OwnerPage names the decision it was settling; the picker can change it.
  const [selectedId, setSelectedId] = useState<string | null>(() => searchParams.get('decision'));
  const decisions = state?.decisions ?? [];
  const decision = selectedDecision(decisions, selectedId);
  const target = settlementTarget(decision);
  const kind = settlementKind(state, decision);
  const sealed = decision?.status === 'certified' || target !== null;
  const rationale = target
    ? `Selected Contender ${target.number} (${target.contender.label}) on a passing human verdict at ${target.headSha.slice(0, 7)}.`
    : (decision?.verdict?.rationale ?? 'Certified by human verdict.');
  const [error, setError] = useState<string | null>(null);
  const [recordedId, setRecordedId] = useState<string | null>(null);
  const [reviewSurfaceChoice, setReviewSurfaceChoice] = useState<ReviewSurfaceChoiceValue | null>(
    null,
  );

  function pickDecision(decisionId: string) {
    setSelectedId(decisionId);
    setError(null);
    setReviewSurfaceChoice(null);
  }
  const selfModel = state?.project.id === 'prj_intentmeans';

  async function recordCharter() {
    setError(null);
    try {
      if (!token) {
        throw new Error('Owner session token missing');
      }
      if (!decision || !target) {
        throw new Error('No contender holds a passing human verdict for its current head.');
      }
      if (!reviewSurfaceChoice) {
        throw new Error(
          'Choose the review surface (web-reviewed or headset-worn) before settling.',
        );
      }
      if (!kind) {
        throw new Error(
          `No accepted evidence kind for surface ${decision.surface ?? 'unknown'} in the console profile.`,
        );
      }
      await callTool(token, 'select_winner', {
        decision_id: decision.id,
        expected_version: decision.version,
        result: 'pass',
        winner_id: target.contender.id,
        head_sha: target.headSha,
        kind,
        rationale,
        assumptions: [
          reviewSurfaceChoice === 'headset_worn' ? 'worn Quest 3' : 'web-reviewed in browser',
        ],
        review_surface: reviewSurfaceChoice,
      });
      setRecordedId(decision.id);
      // Without ?decision= the reload would otherwise move to another Decision.
      setSelectedId(decision.id);
      setReviewSurfaceChoice(null);
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Charter record failed');
    }
  }
  if (selfModel) {
    return (
      <section>
        <div className="kicker">INTENTMEANS SELF-MODEL · LIVING CHARTER</div>
        <h1>Durable Intent, Bounded Contexts, and Ubiquitous Language for this repository</h1>
        <LockedIntentBar
          intentVersion={state?.project.intent_version}
          constraints={(state?.locked_constraints ?? []).map((item) => item.id)}
        />
        <div className="card" data-testid="self-model-charter">
          <div className="kicker">PURPOSE</div>
          <p>{state?.intent.purpose}</p>
          {(state?.locked_constraints ?? []).map((constraint) => (
            <p key={constraint.id}>
              <strong>{constraint.id}</strong> {constraint.invariant}
            </p>
          ))}
        </div>
        <UbiquitousLanguageList terms={state?.ubiquitous_language ?? []} />
        <BoundedContextMap contexts={state?.bounded_contexts ?? []} />
        <ProvenanceDrawer>
          project {state?.project.id} · seed intentmeans-self-model
        </ProvenanceDrawer>
      </section>
    );
  }
  return (
    <section>
      <div className="kicker">OPENCLINXR · LIVING CHARTER</div>
      <h1>Durable Intent, Bounded Contexts, Ubiquitous Language, and unsettled Cage Matches</h1>
      <LockedIntentBar
        intentVersion={state?.project.intent_version}
        constraints={(state?.locked_constraints ?? []).map((item) => item.id)}
      />
      <div className="card" data-testid="openclinxr-charter">
        <div className="kicker">PURPOSE</div>
        <p>{state?.intent.purpose}</p>
        {state?.intent.end_state ? (
          <>
            <div className="kicker">END STATE</div>
            <p>{state.intent.end_state}</p>
          </>
        ) : null}
        {(state?.locked_constraints ?? []).map((constraint) => (
          <p key={constraint.id}>
            <strong>{constraint.id}</strong> {constraint.invariant}
          </p>
        ))}
      </div>
      {(state?.settled_decisions ?? []).length > 0 ? (
        <div className="card" data-testid="settled-decisions" style={{ marginTop: 12 }}>
          <div className="kicker">SETTLED DECISIONS</div>
          {(state?.settled_decisions ?? []).map((item) => (
            <p key={item.id}>
              <strong>{item.id}</strong> {item.settled_choice}
            </p>
          ))}
        </div>
      ) : null}
      <DecisionPicker
        decisions={decisions}
        value={decision?.id ?? ''}
        onChange={pickDecision}
        testId="settle-decision-picker"
      />
      {decision ? (
        <div className="grid-2" style={{ marginTop: 12 }}>
          <div className="card" data-testid="settlement-diff">
            <div className="kicker">STEP 01 · SETTLEMENT DIFF PREVIEW ({decision.id})</div>
            <p>Decision status: Active Cage Match → {sealed ? 'Certified Means' : 'Pending'}</p>
            <p>Human proof seal: {sealed ? 'Sealed' : 'Pending SHA-pinned human verdict'}</p>
            <p>Durable Intent: Unchanged · Locked in Carbon</p>
            <ReviewSurfaceChoice
              value={reviewSurfaceChoice}
              onChange={setReviewSurfaceChoice}
              testIdPrefix="settle-review-surface-choice"
            />
            <ThrowSwitch
              testId="confirm-record-charter"
              tone="go"
              disabled={!target || !kind || !reviewSurfaceChoice}
              onClick={() => void recordCharter()}
            >
              CONFIRM & RECORD IN CHARTER
            </ThrowSwitch>
            {recordedId === decision.id || decision.status === 'certified' ? (
              <p data-testid="charter-recorded" role="status">
                {decision.id} recorded in the Living Charter.
              </p>
            ) : null}
            {error ? <p role="alert">{error}</p> : null}
          </div>
          <div className="card">
            <div className="kicker">CHARTER ENTRY · {decision.id}</div>
            {sealed ? (
              <StruckVerdictStamp
                title="SEALED · HUMAN VERDICT"
                quote={rationale}
                meta={target?.contender.id ?? decision.verdict?.winner_id ?? decision.id}
              />
            ) : (
              <UnsealedSocket>
                Charter entry stays unsealed until human proof is attached.
              </UnsealedSocket>
            )}
          </div>
        </div>
      ) : null}
      <UbiquitousLanguageList terms={state?.ubiquitous_language ?? []} />
      <BoundedContextMap contexts={state?.bounded_contexts ?? []} />
      <ProvenanceDrawer>project {state?.project.id} · seed openclinxr-model-v4</ProvenanceDrawer>
    </section>
  );
}

export function App() {
  const location = useLocation();
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [persona, setPersona] = useState<PersonaKey>(() => {
    const stored = sessionStorage.getItem('im-persona');
    return stored === 'closer' || stored === 'owner' || stored === 'engineer' ? stored : 'engineer';
  });
  const [consoleState, setConsoleState] = useState<ConsoleState | null>(null);
  const [sessionNote, setSessionNote] = useState('Loading session');
  const [sessionInfo, setSessionInfo] = useState<{
    authenticated: boolean;
    oauth_configured: boolean;
    user?: { login: string; github_user_id: number };
  } | null>(null);
  const [notes, setNotes] = useState(
    'Wore Quest 3 for 7 minutes through full exam bay walkthrough and vital-chart check. Zero judder on quick head turns, crisp chart legibility at 60cm, and zero eye fatigue.',
  );
  const [outcome, setOutcome] = useState<'pass' | 'tweak' | 'fail' | null>('pass');
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [dogfoodProject, setDogfoodProject] = useState<DogfoodProject>(() => {
    const stored = sessionStorage.getItem('im-project');
    return stored === 'intentmeans' ? 'intentmeans' : 'openclinxr';
  });

  const reload = useCallback(
    async (nextPersona = persona, boot = bootstrap, nextProject = dogfoodProject) => {
      const nextToken =
        nextProject === 'intentmeans' && boot?.self_model
          ? nextPersona === 'engineer'
            ? boot.self_model.engineer.token
            : boot.self_model.owner.token
          : boot?.personas[nextPersona]?.token;
      if (!nextToken) return;
      setConsoleState(await fetchConsole(nextToken));
    },
    [bootstrap, dogfoodProject, persona],
  );

  useEffect(() => {
    void (async () => {
      try {
        const session = await fetchSession();
        setSessionInfo(session as typeof sessionInfo);
        setOauthConfigured(session.oauth_configured);
        const boot = await fetchBootstrap();
        setBootstrap(boot);
        if (boot) {
          setSessionNote('Local dogfood mode');
          const stored = sessionStorage.getItem('im-persona');
          const initial =
            stored === 'closer' || stored === 'owner' || stored === 'engineer'
              ? stored
              : 'engineer';
          setPersona(initial);
          const storedProject = sessionStorage.getItem('im-project');
          const initialProject = storedProject === 'intentmeans' ? 'intentmeans' : 'openclinxr';
          const initialToken =
            initialProject === 'intentmeans' && boot.self_model
              ? initial === 'engineer'
                ? boot.self_model.engineer.token
                : boot.self_model.owner.token
              : boot.personas[initial]?.token;
          if (initialToken) {
            setConsoleState(await fetchConsole(initialToken));
          }
        } else if (session.authenticated) {
          setSessionNote(`Signed in as ${session.user?.login ?? 'GitHub user'}`);
        } else if (session.oauth_configured) {
          setSessionNote('GitHub OAuth required');
        } else {
          setSessionNote('Configure GitHub OAuth or local dogfood mode');
        }
      } catch (error) {
        setSessionNote(error instanceof Error ? error.message : 'Failed to load');
      }
    })();
    // Bootstrap once. Reloading whenever tokens remint invalidates in-flight console reads.
  }, []);

  const token =
    dogfoodProject === 'intentmeans' && bootstrap?.self_model
      ? persona === 'engineer'
        ? bootstrap.self_model.engineer.token
        : bootstrap.self_model.owner.token
      : (bootstrap?.personas[persona]?.token ?? '');
  const dogfood = Boolean(bootstrap);

  const body = useMemo(() => {
    if (!bootstrap && oauthConfigured && !location.pathname.startsWith('/admin')) {
      return (
        <p>
          <a href="/api/auth/github">Sign in with GitHub</a> for org-scoped read-only visibility.
        </p>
      );
    }
    return (
      <Routes>
        <Route path="/" element={<BrandPage state={consoleState} />} />
        <Route path="/map" element={<MapPage state={consoleState} />} />
        <Route path="/engineer" element={<EngineerPage state={consoleState} />} />
        <Route path="/engineer/handoff" element={<HandoffPage state={consoleState} />} />
        <Route
          path="/closer"
          element={
            <CloserPage
              state={consoleState}
              notes={notes}
              setNotes={setNotes}
              outcome={outcome}
              setOutcome={setOutcome}
            />
          }
        />
        <Route
          path="/closer/confirm"
          element={
            <ConfirmPage
              state={consoleState}
              notes={notes}
              outcome={outcome}
              token={bootstrap?.personas.closer.token ?? token}
              dogfood={dogfood}
              onDone={() => reload('closer')}
            />
          }
        />
        <Route path="/admin" element={<AdminPage session={sessionInfo} />} />
        <Route
          path="/admin/projects/:projectId"
          element={<AdminProjectRoute session={sessionInfo} />}
        />
        <Route
          path="/owner"
          element={
            <OwnerPage
              state={consoleState}
              token={bootstrap?.personas.owner.token ?? token}
              onDone={() => reload('owner')}
            />
          }
        />
        <Route
          path="/owner/settle"
          element={
            <SettlePage
              state={consoleState}
              token={bootstrap?.personas.owner.token ?? token}
              onDone={() => reload('owner')}
            />
          }
        />
      </Routes>
    );
  }, [
    bootstrap,
    consoleState,
    dogfood,
    location.pathname,
    notes,
    oauthConfigured,
    outcome,
    reload,
    sessionInfo,
    token,
  ]);

  return (
    <Shell
      sessionNote={sessionNote}
      persona={persona}
      setPersona={(next) => {
        sessionStorage.setItem('im-persona', next);
        setPersona(next);
        void reload(next);
      }}
      dogfood={dogfood}
      dogfoodProject={dogfoodProject}
      setDogfoodProject={(next) => {
        sessionStorage.setItem('im-project', next);
        setDogfoodProject(next);
        void reload(persona, bootstrap, next);
      }}
    >
      {body}
    </Shell>
  );
}
