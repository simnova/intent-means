import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Link,
  matchPath,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { AdminPage, AdminProjectPage } from './admin';
import {
  type AdminProject,
  type Bootstrap,
  type ConsoleState,
  callTool,
  fetchAdminProjects,
  fetchBootstrap,
  fetchConsole,
  fetchMemberConsole,
  fetchSession,
  type PersonaKey,
} from './api';
import {
  type CloserDraft,
  type ConstraintWrite,
  closeBlocker,
  draftFor,
  editVerdict,
  evidenceKind,
  isProjectWide,
  isStaleHeadFixtureTarget,
  MIN_NOTES,
  meetsRequiredSurface,
  pinReviewedHead,
  pullRequestRepoLabel,
  pullRequestSearch,
  type ReceiptView,
  reviewedHead,
  selectPullRequest,
  storedReceipt,
  type TriggeredConstraint,
  touchedConstraints,
} from './closer-binding';
import {
  CaliperMark,
  LockedIntentBar,
  ProvenanceDrawer,
  type ReviewSurface,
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

const NAV_TITLE = new Map<string, string>(NAV.map(([href, label]) => [href, label]));
const DEFAULT_DOCUMENT_TITLE = 'IntentMeans · Field Instrument';

function sectionPath(pathname: string): string {
  if (pathname.startsWith('/admin/projects/')) return '/admin';
  let end = pathname.length;
  while (end > 1 && pathname.endsWith('/', end)) end -= 1;
  return pathname.slice(0, end) || '/';
}

function titleForPathname(pathname: string): string {
  const label = NAV_TITLE.get(sectionPath(pathname));
  return label ? `IntentMeans · ${label}` : DEFAULT_DOCUMENT_TITLE;
}

type DogfoodProject = 'openclinxr' | 'intentmeans';

const INTENTMEANS_SELF_MODEL_UNAVAILABLE =
  'IntentMeans self-model is unavailable in this bootstrap.';

function intentMeansToken(boot: Bootstrap | null | undefined, persona: PersonaKey): string | null {
  const self = boot?.self_model;
  if (!self) return null;
  return persona === 'engineer' ? self.engineer.token : self.owner.token;
}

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
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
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
          {NAV.map(([href, label]) => {
            const current = sectionPath(location.pathname) === href;
            return (
              <Link key={href} to={href} aria-current={current ? 'page' : undefined}>
                {label}
              </Link>
            );
          })}
        </nav>
        <main id="main-content" tabIndex={-1}>
          {children}
        </main>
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
  sessionError,
}: {
  session: Parameters<typeof AdminProjectPage>[0]['session'];
  sessionError: string | null;
}) {
  const { projectId } = useParams();
  return <AdminProjectPage key={projectId ?? ''} session={session} sessionError={sessionError} />;
}

// The console names a repository only on its pull requests.
function repoNamesFrom(pulls: ConsoleState['pull_requests']): ReadonlyMap<number, string> {
  const names = new Map<number, string>();
  for (const pr of pulls) {
    const name = pr.repo_full_name?.trim();
    if (name && !names.has(pr.github_repo_id)) {
      names.set(pr.github_repo_id, name);
    }
  }
  return names;
}

// Console watch paths arrive as repo-qualified prefix entries; a console may
// also send plain path strings. Only what the console actually sent is shown —
// never a repaired, defaulted, or inferred path.
function watchPathLabel(entry: unknown, repoNames: ReadonlyMap<number, string>): string | null {
  if (typeof entry === 'string') {
    const path = entry.trim();
    return path.length > 0 ? path : null;
  }
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }
  const row = entry as Record<string, unknown>;
  const rawPrefix = row.prefix;
  const prefix = typeof rawPrefix === 'string' ? rawPrefix.trim() : null;
  const repoId = row.github_repo_id;
  const hasRepoId = typeof repoId === 'number' && Number.isFinite(repoId);
  if (prefix === '') {
    return hasRepoId
      ? `${repoNames.get(repoId) ?? `GitHub repository ${repoId}`} · all paths`
      : null;
  }
  if (prefix === null) {
    return null;
  }
  if (hasRepoId) {
    return `${repoNames.get(repoId) ?? `GitHub repository ${repoId}`} · ${prefix}`;
  }
  return prefix;
}

// One constraint exactly as the console reported it for a PR: the id, the full
// definition digest, and the watched paths. No verdict styling lives here —
// provenance is plain text, never a seal, green, or pass/fail claim.
function BrandConstraintProvenance({
  constraint,
  repoNames,
}: {
  constraint: TriggeredConstraint;
  repoNames: ReadonlyMap<number, string>;
}) {
  const watchPaths = constraint.watch_paths
    .map((entry) => watchPathLabel(entry, repoNames))
    .filter((label): label is string => label !== null);
  return (
    <div data-testid="brand-provenance-constraint">
      <p>{constraint.id}</p>
      <p>
        {constraint.definition_sha256
          ? `definition_sha256 ${constraint.definition_sha256}`
          : 'definition_sha256 missing from this console response'}
      </p>
      {watchPaths.length > 0 ? (
        // Duplicate labels carry no extra provenance; the set keeps one row per
        // distinct path so each row can be keyed by its own text.
        [...new Set(watchPaths)].map((label) => <p key={label}>watch path {label}</p>)
      ) : (
        <p>
          {isProjectWide(constraint)
            ? 'watch path none — project-wide, not tied to a watched path'
            : 'watch paths present but unreadable in this console response'}
        </p>
      )}
    </div>
  );
}

// Keep pending heads visible even before any triggered constraints are available.
function brandProvenanceGroups(state: ConsoleState) {
  const repoNames = repoNamesFrom(state.pull_requests);
  const byRepo = new Map<number, Array<ConsoleState['pull_requests'][number]>>();
  for (const pr of state.pull_requests) {
    if (pr.evaluation_pending || pr.triggered_constraints.length > 0) {
      const list = byRepo.get(pr.github_repo_id) ?? [];
      list.push(pr);
      byRepo.set(pr.github_repo_id, list);
    }
  }
  if (byRepo.size === 0) {
    const open = state.pull_requests.length;
    return (
      <p>
        {open === 0
          ? `Project ${state.project.name} has no open pull request, so there are no triggered constraints to show.`
          : `Project ${state.project.name} has ${open} open pull request${open === 1 ? '' : 's'}; none reports triggered constraints.`}
      </p>
    );
  }
  return [...byRepo.entries()].map(([repoId, prs]) => {
    const repo = prs[0];
    return (
      <div key={repoId} data-testid="brand-provenance-repo">
        <p>{repo ? pullRequestRepoLabel(repo) : `GitHub repository ${repoId}`}</p>
        {prs.map((pr) => (
          <div
            key={`${repoId}:${pr.pr_number}:${pr.head_sha}`}
            data-testid="brand-provenance-pr"
            data-evaluation-pending={pr.evaluation_pending ? 'true' : 'false'}
          >
            <p>
              PR #{pr.pr_number} · head {pr.head_sha}
              {pr.evaluation_pending ? ' · evaluation pending — provisional' : ''}
            </p>
            {pr.triggered_constraints.map((constraint) => (
              <div
                key={constraint.id}
                data-testid="brand-provenance-constraint-entry"
                data-touched={constraint.touched ? 'true' : 'false'}
              >
                <p>
                  {constraint.touched ? 'touched for this head' : 'untouched for this head'}
                  {pr.evaluation_pending ? ' · provisional' : ''}
                </p>
                <BrandConstraintProvenance constraint={constraint} repoNames={repoNames} />
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  });
}

// The Brand drawer's technical provenance: real console data only. Absent
// state and no triggered constraints are stated plainly, never filled in.
function BrandProvenance({ state }: { state: ConsoleState | null }) {
  return (
    <div data-testid="brand-provenance">
      <p>
        SHA-256 digests, watch-path maps, and constraint definition hashes stay collapsed here.
        {state ? ` Project ${state.project.name}.` : ''}
      </p>
      {state ? (
        brandProvenanceGroups(state)
      ) : (
        <p>Console state has not loaded; no constraint provenance to show yet.</p>
      )}
    </div>
  );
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
        <BrandProvenance state={state} />
      </ProvenanceDrawer>
    </section>
  );
}

function AdminLink({ login }: { login: string | undefined }) {
  return (
    <p>
      You are signed in as {login ?? 'GitHub user'}.{' '}
      <Link to="/admin" data-testid="admin-projects-link">
        Open Admin
      </Link>{' '}
      for your projects.
    </p>
  );
}

function MemberMap({ project, login }: { project: string | null; login: string | undefined }) {
  const [result, setResult] = useState<ConsoleState | AdminProject[] | 'failed' | null>(null);

  useEffect(() => {
    if (result !== null) return;
    let active = true;
    async function load() {
      if (project !== null) return fetchMemberConsole(project);
      const { projects } = await fetchAdminProjects();
      if (!active) return projects;
      const only = projects.length === 1 ? projects[0] : undefined;
      return only ? fetchMemberConsole(only.project_id) : projects;
    }
    void load().then(
      (value) => {
        if (active) setResult(value);
      },
      () => {
        if (active) setResult('failed');
      },
    );
    return () => {
      active = false;
    };
  }, [project, result]);

  if (!result) return <p>Loading State Map…</p>;
  if (result === 'failed') {
    return (
      <p role="alert">
        Could not load the State Map.{' '}
        <button type="button" onClick={() => setResult(null)}>
          Retry
        </button>
      </p>
    );
  }
  if (!Array.isArray(result)) return <MapPage state={result} />;
  if (!result.length) return <AdminLink login={login} />;
  const nameCounts = new Map<string, number>();
  for (const { name } of result) {
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  return (
    <section>
      <h1>Choose a project for the State Map</h1>
      <ul>
        {result.map((item) => (
          <li key={item.project_id}>
            <Link to={`/map?project=${encodeURIComponent(item.project_id)}`}>
              {item.name}
              {(nameCounts.get(item.name) ?? 0) > 1 && ` (${item.project_id})`}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ScopeRowHeader({ pr }: { pr: ConsoleState['pull_requests'][number] }) {
  return (
    <p>
      <strong>PR #{pr.pr_number}</strong> <span className="mono">{pullRequestRepoLabel(pr)}</span>{' '}
      <span className="mono">{pr.head_sha_short || pr.head_sha.slice(0, 7)}</span>
      {pr.evaluation_pending ? (
        <>
          <br />
          <strong>Provisional scope</strong> ·{' '}
          {pr.evaluation_error
            ? 'Last Scope Gate attempt failed. Retry pending.'
            : 'Scope Gate evaluation in progress.'}
        </>
      ) : null}
    </p>
  );
}

function MapPage({ state }: { state: ConsoleState | null }) {
  const selfModel = state?.project.id === 'prj_intentmeans';
  const lockedConstraints = state?.locked_constraints ?? [];
  const showConstraints =
    selfModel || ((state?.project.intent_version ?? 0) > 0 && lockedConstraints.length > 0);
  const mergePolicies = new Map(
    state?.intent?.constraints?.map(({ id, blocks_merge }) => [id, blocks_merge]),
  );
  const repoNames = repoNamesFrom(state?.pull_requests ?? []);
  const crossingPrs = (state?.pull_requests ?? []).filter(
    (pr) => (pr.blast_radius?.crossed_bounded_contexts ?? []).length > 0,
  );
  const warningPrs = (state?.pull_requests ?? []).filter(
    (pr) => (pr.blast_radius?.co_change_warnings ?? []).length > 0,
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
      {state?.intent.end_state ? (
        <div className="card" data-testid="state-map-end-state" style={{ marginBottom: 12 }}>
          <div className="kicker">DURABLE INTENT · END STATE</div>
          <p>{state.intent.end_state}</p>
        </div>
      ) : null}
      {(state?.intent.outcomes?.length ?? 0) > 0 ? (
        <div className="card" data-testid="state-map-outcomes" style={{ marginBottom: 12 }}>
          <div className="kicker">DURABLE INTENT · OUTCOMES</div>
          <ul>
            {(state?.intent.outcomes ?? []).map((outcome) => {
              // Active and legacy outcomes without a status still carry an
              // outstanding proof requirement. Achieved and retired outcomes
              // keep their proof as historical criteria only, never as a
              // completed seal or green evidence.
              const proof = typeof outcome.proof === 'string' ? outcome.proof.trim() : '';
              const status = typeof outcome.status === 'string' ? outcome.status.trim() : '';
              const historical = status === 'achieved' || status === 'retired';
              const parentOutcomeId =
                typeof outcome.parent_outcome_id === 'string'
                  ? outcome.parent_outcome_id.trim()
                  : '';
              const watchPaths = new Set(
                (outcome.watch_paths ?? []).map((entry) => watchPathLabel(entry, repoNames)),
              );
              watchPaths.delete(null);
              return (
                <li key={outcome.id} data-testid="state-map-outcome">
                  <strong>{outcome.id}</strong> {outcome.observable}
                  {status ? (
                    <span data-testid="state-map-outcome-status"> Status: {status}</span>
                  ) : null}
                  {parentOutcomeId ? (
                    <div data-testid="state-map-outcome-parent">Parent: {parentOutcomeId}</div>
                  ) : null}
                  {watchPaths.size > 0 ? (
                    <div data-testid="state-map-outcome-watch-paths">
                      {[...watchPaths].map((label) => (
                        <p key={label} data-testid="state-map-outcome-watch-path">
                          Watch path: {label}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  {proof ? (
                    <div data-testid="state-map-outcome-proof">
                      <div className="kicker">
                        {historical ? 'HISTORICAL CRITERIA' : 'REQUIRED PROOF'}
                      </div>
                      <p>{proof}</p>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {(state?.intent.forbidden?.length ?? 0) > 0 ? (
        <div className="card" data-testid="state-map-forbidden" style={{ marginBottom: 12 }}>
          <div className="kicker">DURABLE INTENT · FORBIDDEN</div>
          <ul>
            {(state?.intent.forbidden ?? []).map((item) => (
              <li key={item} data-testid="state-map-forbidden-item">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {(state?.intent.unlocked?.length ?? 0) > 0 ? (
        <div className="card" data-testid="state-map-unlocked" style={{ marginBottom: 12 }}>
          <div className="kicker">DURABLE INTENT · UNLOCKED</div>
          <ul>
            {(state?.intent.unlocked ?? []).map((item) => (
              <li key={item} data-testid="state-map-unlocked-item">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <BoundedContextMap contexts={state ? (state.bounded_contexts ?? []) : null} />
      {crossingPrs.length > 0 ? (
        <div className="card" data-testid="crossed-contexts" style={{ marginTop: 12 }}>
          <div className="kicker">PR SCOPE · CROSSED BOUNDED CONTEXTS</div>
          {crossingPrs.map((pr) => (
            <div
              key={`${pr.github_repo_id}-${pr.pr_number}`}
              data-testid="crossed-context-row"
              style={{ marginTop: 8 }}
            >
              <ScopeRowHeader pr={pr} />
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
      {warningPrs.length > 0 ? (
        <div className="card" data-testid="co-change-warnings" style={{ marginTop: 12 }}>
          <div className="kicker">PR SCOPE · CO-CHANGE ADVISORY</div>
          {warningPrs.flatMap((pr) =>
            (pr.blast_radius?.co_change_warnings ?? []).map((warning) => {
              const rationale = warning.rationale.trim();
              const parityTestPaths = warning.parity_test_paths.filter(
                (path) => path.trim().length > 0,
              );
              return (
                <div
                  key={`${pr.github_repo_id}-${pr.pr_number}-${warning.pair_id}`}
                  data-testid="co-change-warning-row"
                  style={{ marginTop: 8 }}
                >
                  <ScopeRowHeader pr={pr} />
                  <p className="mono">Pair: {warning.label}</p>
                  <p className="mono">Touched: {warning.touched_paths.join(' · ')}</p>
                  <p className="mono">
                    Missing counterparts: {warning.missing_counterparts.join(' · ')}
                  </p>
                  {rationale ? <p className="mono">Rationale: {rationale}</p> : null}
                  {parityTestPaths.map((path) => (
                    <p key={path} className="mono">
                      Parity test: {path}
                    </p>
                  ))}
                </div>
              );
            }),
          )}
        </div>
      ) : null}
      {showConstraints ? (
        <div className="card" data-testid="state-map-locked-constraints" style={{ marginTop: 12 }}>
          <div className="kicker">
            {selfModel ? 'SELF-MODEL · LOCKED CONSTRAINTS' : 'LOCKED CONSTRAINTS'}
          </div>
          {lockedConstraints.map((constraint) => {
            const blocksMerge = mergePolicies.get(constraint.id);
            const policy =
              blocksMerge === true
                ? 'blocking'
                : blocksMerge === false
                  ? 'non-blocking'
                  : 'unspecified';
            return (
              <p key={constraint.id} data-testid="state-map-locked-constraint">
                <strong>{constraint.id}</strong> {constraint.invariant}
                <br />
                <span className="mono">Merge policy: {policy}</span>
              </p>
            );
          })}
        </div>
      ) : null}
      {!selfModel && (
        <>
          <div className="card" style={showConstraints ? { marginTop: 12 } : undefined}>
            <div className="kicker">FLOW 01 · ORG ENGINEER</div>
            <p>
              Scope gate → amber triage → pinned handoff → gate cleared. A cleared gate alone
              carries no seal: Signal Green requires a SHA-pinned human verdict attached to that
              SHA.
            </p>
          </div>
          <div className="card" style={{ marginTop: 12 }}>
            <div className="kicker">FLOW 02 · DELEGATED CLOSER</div>
            <p>Plain-language review → confirm + stale-head guard → struck receipt.</p>
          </div>
          <div className="card" style={{ marginTop: 12 }}>
            <div className="kicker">FLOW 03 · PROJECT OWNER</div>
            <p>
              Cage match gating → proof attached → settlement diff preview → confirm &amp; record in
              the Living Charter.
            </p>
          </div>
        </>
      )}
    </section>
  );
}

// Copy feedback stays pinned to the project, PR, and head SHA the copy was
// started for, so a confirmation can never certify a different head than the
// one on screen.
type HandoffCopyFeedback = {
  projectId: string;
  prNumber: number;
  headSha: string;
  status: 'pending' | 'copied' | 'failed';
};

function EngineerPage({ state }: { state: ConsoleState | null }) {
  const pr = state?.pull_requests[0];
  // The copy control reports only what the clipboard proved about the head on
  // screen. Feedback is keyed to the project, PR, and head SHA it was started
  // for: any of those changing hides it, a completion landing after a newer
  // attempt is dropped, and absent PR data never earns copy feedback (that
  // empty state is handled separately).
  const [copyFeedback, setCopyFeedback] = useState<HandoffCopyFeedback | null>(null);
  const copyAttemptRef = useRef(0);
  const activeFeedback =
    pr?.head_sha &&
    copyFeedback &&
    copyFeedback.projectId === state?.project.id &&
    copyFeedback.prNumber === pr.pr_number &&
    copyFeedback.headSha === pr.head_sha
      ? copyFeedback
      : null;

  async function copyPinnedHandoff() {
    if (activeFeedback?.status === 'pending') return;
    const feedback: HandoffCopyFeedback = {
      projectId: state?.project.id ?? '',
      prNumber: pr?.pr_number ?? 0,
      headSha: pr?.head_sha ?? '',
      status: 'pending',
    };
    // A retry supersedes the attempt before it; a late completion from that
    // earlier attempt must not overwrite this one's outcome.
    const attempt = ++copyAttemptRef.current;
    setCopyFeedback(feedback);
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard) {
        // The Clipboard API can be missing entirely (insecure or hardened
        // browsers): that is a failed copy, not a silent success.
        throw new Error('Clipboard unavailable');
      }
      // Announce success only once the full head SHA has actually reached the
      // clipboard: permission prompts and denials settle here, not at click.
      await clipboard.writeText(feedback.headSha);
      if (attempt === copyAttemptRef.current) {
        setCopyFeedback({ ...feedback, status: 'copied' });
      }
    } catch {
      if (attempt === copyAttemptRef.current) {
        setCopyFeedback({ ...feedback, status: 'failed' });
      }
    }
  }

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
            disabled={activeFeedback?.status === 'pending'}
            onClick={() => void copyPinnedHandoff()}
          >
            {activeFeedback?.status === 'pending'
              ? `COPYING PINNED HANDOFF (${pr?.head_sha_short ?? '2a5c992'})…`
              : activeFeedback?.status === 'copied'
                ? 'COPIED PINNED HANDOFF'
                : `COPY PINNED HANDOFF (${pr?.head_sha_short ?? '2a5c992'})`}
          </ThrowSwitch>
          {activeFeedback?.status === 'copied' ? (
            <p role="status" data-testid="handoff-copy-confirmation">
              Full head SHA <span className="mono">{activeFeedback.headSha}</span> for PR #
              {activeFeedback.prNumber} is on the clipboard. Paste it to the owner as the pinned
              handoff.
            </p>
          ) : null}
          {activeFeedback?.status === 'failed' ? (
            <div role="alert" data-testid="handoff-copy-failure">
              <p style={{ marginTop: 12 }}>
                Clipboard access was missing or denied, so nothing was copied. Copy the full head
                SHA below by hand before handing off.
              </p>
              <label htmlFor="handoff-manual-sha">
                Full head SHA for PR #{activeFeedback.prNumber}
              </label>
              <div>
                <input
                  id="handoff-manual-sha"
                  data-testid="handoff-manual-sha"
                  className="fi-input mono"
                  readOnly
                  spellCheck={false}
                  value={activeFeedback.headSha}
                  onFocus={(event) => event.currentTarget.select()}
                  style={{ width: '100%' }}
                />
              </div>
            </div>
          ) : null}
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

type CloserPageProps = {
  state: ConsoleState | null;
  draft: CloserDraft | null;
  setDraft: React.Dispatch<React.SetStateAction<CloserDraft | null>>;
};

type PinWriteState = { key: string; ok: boolean; error: string | null };

function useCloserReview({ state, draft, setDraft }: CloserPageProps) {
  const { search } = useLocation();
  const navigate = useNavigate();
  const pr = selectPullRequest(state, search);
  const projectId = state?.project.id ?? '';
  const head = pr
    ? reviewedHead(projectId, pr)
    : {
        pinned: '',
        current: '',
        stale: false,
        storageError: null as string | null,
        persisted: false,
      };
  const key = pr ? `${projectId}:${pr.github_repo_id}:${pr.pr_number}@${head.pinned}` : '';
  const review = draftFor(draft, key);
  const [pinWrite, setPinWrite] = useState<PinWriteState | null>(null);
  const touched = touchedConstraints(pr).map((constraint) => ({
    constraint,
    blocker: state ? closeBlocker(state.viewer, constraint) : null,
  }));
  const targets = touched
    .filter((item) => !item.blocker && review.ticked.includes(item.constraint.id))
    .map((item) => item.constraint);

  // The first look at a PR pins its head; only an explicit re-pin replaces it.
  // A storage failure here blocks recording: a verdict must never be written
  // against a pin that was not confirmed in browser storage.
  useEffect(() => {
    if (!pr || head.storageError) {
      setPinWrite(null);
      return;
    }
    if (head.persisted) {
      setPinWrite({ key, ok: true, error: null });
      return;
    }
    if (!head.pinned) {
      setPinWrite({
        key,
        ok: false,
        error: 'Could not confirm the reviewed-commit pin: browser storage is unavailable.',
      });
      return;
    }
    if (!pinReviewedHead(projectId, pr, head.pinned)) {
      setPinWrite({
        key,
        ok: false,
        error: 'Could not save the reviewed-commit pin: browser storage is unavailable.',
      });
      return;
    }
    setPinWrite({ key, ok: true, error: null });
  }, [projectId, pr, head.storageError, head.persisted, head.pinned, key]);

  const pinError =
    head.storageError ?? (pinWrite && pinWrite.key === key && !pinWrite.ok ? pinWrite.error : null);
  const pinConfirmed =
    !head.storageError &&
    Boolean(head.pinned) &&
    (head.persisted || (pinWrite?.key === key && pinWrite.ok));

  const ready =
    Boolean(pr && head.current) &&
    !head.stale &&
    pinConfirmed &&
    targets.length > 0 &&
    targets.every((constraint) => evidenceKind(constraint, review.verdict.kinds)) &&
    review.verdict.outcome !== null &&
    review.verdict.notes.trim().length >= MIN_NOTES;

  return {
    pr,
    head,
    review,
    touched,
    targets,
    ready,
    canClose: touched.some((item) => !item.blocker),
    pinError,
    pinConfirmed,
    update: (change: (current: CloserDraft) => CloserDraft) =>
      setDraft((current) => change(draftFor(current, key))),
    repin: () => {
      if (!pr) return;
      if (!pinReviewedHead(projectId, pr, head.current)) {
        setPinWrite({
          key,
          ok: false,
          error: 'Could not replace the reviewed-commit pin: browser storage is unavailable.',
        });
        return;
      }
      // The verdict was formed on the old commit, so it is dropped with the old pin.
      setDraft(null);
      void navigate(`/closer${pullRequestSearch(pr)}`);
    },
  };
}

type CloserReview = ReturnType<typeof useCloserReview>;

// Says why nothing can be sealed, or renders nothing when something can.
function CloserEmptyState({ state, review }: { state: ConsoleState | null; review: CloserReview }) {
  const { search } = useLocation();
  let message: string | null = null;
  if (!state) {
    message = 'Pull requests have not loaded. Nothing can be sealed yet.';
  } else if (state.pull_requests.length === 0) {
    message = 'No open pull request. There is nothing to review or seal.';
  } else if (!review.pr) {
    message = search
      ? 'The selected pull request is not open in this project. Pick another one.'
      : 'Pick the pull request you reviewed. Nothing is selected for you.';
  } else if (review.touched.length === 0) {
    message = 'This pull request touches no constraint that needs a human verdict.';
  } else if (!review.canClose) {
    message = 'This pull request touches no constraint you can close.';
  }
  return message ? (
    <div data-testid="closer-empty">
      <UnsealedSocket>{message}</UnsealedSocket>
    </div>
  ) : null;
}

function SelectedPullRequest({ review }: { review: CloserReview }) {
  const { pr, head } = review;
  if (!pr) return null;
  return (
    <div className="card titanium" data-testid="selected-pr">
      <strong>
        {pullRequestRepoLabel(pr)} · PR #{pr.pr_number}
      </strong>
      <p className="mono">{pr.head_branch}</p>
      <p className="mono">Head SHA {pr.head_sha}</p>
      {head.stale ? <p className="mono">Reviewed SHA {head.pinned}</p> : null}
      {pr.evaluation_error ? (
        <p role="alert">
          The last evaluation attempt failed (attempt {pr.evaluation_error.attempts}):{' '}
          {pr.evaluation_error.message}
          <br />
          IntentMeans will retry. The constraints shown may be out of date.
        </p>
      ) : pr.evaluation_pending ? (
        <p>This PR is being re-evaluated. The touched constraints may change.</p>
      ) : null}
    </div>
  );
}

function PinStorageError({ review }: { review: CloserReview }) {
  if (!review.pinError) return null;
  return (
    <div className="card" data-testid="pin-storage-error" role="alert">
      <div className="kicker">REVIEW PIN NOT CONFIRMED · STORAGE BLOCKED</div>
      <p>
        This verdict cannot be recorded until the reviewed commit is pinned in browser storage.
        Nothing was written and no stale pin was advanced.
      </p>
      <p className="mono">{review.pinError}</p>
    </div>
  );
}

function StaleHeadInterlock({ review }: { review: CloserReview }) {
  const { head } = review;
  return (
    <>
      <PinStorageError review={review} />
      {head.stale ? (
        <>
          <StaleHeadGuard reviewedSha={head.pinned} newestSha={head.current || 'unknown'} />
          {head.current ? (
            <ThrowSwitch testId="repin-newest-head" onClick={review.repin}>
              PIN STRICTLY TO NEW HEAD {head.current.slice(0, 7)}
            </ThrowSwitch>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function ConstraintIdentity({ constraint }: { constraint: TriggeredConstraint }) {
  return (
    <>
      <strong className="mono">{constraint.id}</strong>
      <p>{constraint.invariant}</p>
      {constraint.requires_review_surface ? (
        <p className="mono">
          Requires a {constraint.requires_review_surface.replaceAll('_', '-')} verdict
        </p>
      ) : null}
      {isProjectWide(constraint) ? (
        <p className="mono">Project-wide: this verdict is not pinned to a commit</p>
      ) : null}
    </>
  );
}

function CloserPage(props: CloserPageProps) {
  const { state } = props;
  const navigate = useNavigate();
  const review = useCloserReview(props);
  const { pr, touched, update } = review;
  const { outcome, notes, kinds } = review.review.verdict;
  return (
    <section>
      <div className="kicker">PLAIN-LANGUAGE ATTESTATION · ONE PULL REQUEST, ONE COMMIT</div>
      <h1>
        {pr
          ? `Does PR #${pr.pr_number} respect the constraints it touches?`
          : 'Which pull request did you review?'}
      </h1>
      <p>
        No code review required. Pick the pull request, try its build, then record your verdict on
        the constraints you checked.
      </p>
      <fieldset data-testid="closer-pr-picker">
        <legend className="kicker">OPEN PULL REQUESTS</legend>
        <div className="grid-3">
          {(state?.pull_requests ?? []).map((item) => {
            const repoLabel = pullRequestRepoLabel(item);
            return (
              <button
                key={`${item.github_repo_id}:${item.pr_number}`}
                type="button"
                className="choice"
                data-testid={`closer-pr-${item.github_repo_id}-${item.pr_number}`}
                aria-pressed={item === pr}
                onClick={() => navigate(`/closer${pullRequestSearch(item)}`)}
              >
                {repoLabel} · PR #{item.pr_number}
                <br />
                <span className="mono">
                  {item.head_branch} · {item.head_sha.slice(0, 7)}
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>
      <CloserEmptyState state={state} review={review} />
      <StaleHeadInterlock review={review} />
      <div className="grid-2">
        <div className="card">
          <div className="kicker">01 / WHAT YOUR VERDICT COVERS</div>
          <SelectedPullRequest review={review} />
          {touched.map(({ constraint, blocker }) => {
            const ticked = review.review.ticked.includes(constraint.id);
            return (
              <div
                key={constraint.id}
                className="card"
                data-testid={`touched-constraint-${constraint.id}`}
              >
                <ConstraintIdentity constraint={constraint} />
                {blocker ? (
                  <p className="mono">{blocker}</p>
                ) : (
                  <>
                    <label>
                      <input
                        type="checkbox"
                        data-testid={`cover-${constraint.id}`}
                        aria-label={`I checked this constraint ${constraint.id}`}
                        checked={ticked}
                        onChange={() =>
                          update((draft) => ({
                            ...draft,
                            ticked: ticked
                              ? draft.ticked.filter((id) => id !== constraint.id)
                              : [...draft.ticked, constraint.id],
                          }))
                        }
                      />{' '}
                      I checked this constraint
                    </label>
                    {constraint.accepted_kinds.length > 1 ? (
                      <p>
                        <label>
                          Evidence kind{' '}
                          <select
                            data-testid={`kind-${constraint.id}`}
                            aria-label={`Evidence kind ${constraint.id}`}
                            value={evidenceKind(constraint, kinds) ?? ''}
                            onChange={(event) => {
                              const kind = event.target.value;
                              update((draft) =>
                                editVerdict(draft, {
                                  kinds: { ...draft.verdict.kinds, [constraint.id]: kind },
                                }),
                              );
                            }}
                          >
                            <option value="">Choose…</option>
                            {constraint.accepted_kinds.map((kind) => (
                              <option key={kind} value={kind}>
                                {kind}
                              </option>
                            ))}
                          </select>
                        </label>
                      </p>
                    ) : (
                      <p className="mono">Evidence kind {constraint.accepted_kinds[0]}</p>
                    )}
                  </>
                )}
              </div>
            );
          })}
          <p>
            Your verdict covers only the constraints you tick, at this commit. It is not a general
            approval of the pull request.
          </p>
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
                disabled={!review.canClose}
                onClick={() => update((draft) => editVerdict(draft, { outcome: value }))}
              >
                {label}
              </button>
            ))}
          </div>
          <label>
            Required observation notes
            <textarea
              data-testid="verdict-notes"
              aria-describedby="verdict-notes-guidance"
              value={notes}
              disabled={!review.canClose}
              onChange={(event) => {
                const value = event.target.value;
                update((draft) => editVerdict(draft, { notes: value }));
              }}
              rows={5}
              style={{ width: '100%', marginTop: 8 }}
            />
          </label>
          <p className="mono" id="verdict-notes-guidance" data-testid="verdict-notes-guidance">
            {notes.trim().length}/{MIN_NOTES} characters after trim (minimum {MIN_NOTES})
          </p>
          <ThrowSwitch
            testId="review-confirm-verdict"
            tone="go"
            disabled={!review.ready}
            onClick={() => pr && navigate(`/closer/confirm${pullRequestSearch(pr)}`)}
          >
            REVIEW & CONFIRM VERDICT →
          </ThrowSwitch>
        </div>
      </div>
      <ProvenanceDrawer>
        {pr ? `SHA ${pr.head_sha} · repo ${pr.github_repo_id}` : 'No pull request selected'}
      </ProvenanceDrawer>
    </section>
  );
}

function receiptTitle(receipt: ReceiptView): string {
  const result = receipt.result?.toUpperCase() ?? 'VERDICT';
  if (receipt.reviewSurface === 'headset_worn') return `SEALED · REAL-SURFACE ${result}`;
  return receipt.reviewSurface === 'web_reviewed'
    ? `WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN) · ${result}`
    : `HUMAN VERDICT · SURFACE UNSPECIFIED · ${result}`;
}

// Every constraint has its own receipt and its own green state. There is no combined green,
// so a recorded constraint can never cover one that failed or was not submitted.
function ConstraintReceipt({
  constraint,
  blocker,
  write,
  receipt,
  stale,
}: {
  constraint: TriggeredConstraint;
  blocker: string | null;
  write: ConstraintWrite | undefined;
  receipt: ReceiptView | null;
  stale: boolean;
}) {
  const meetsSurface = receipt ? meetsRequiredSurface(constraint, receipt.reviewSurface) : false;
  // Signal Green is reserved for a passing human verdict pinned to the head under review.
  const green = receipt?.result === 'pass' && Boolean(receipt.headSha) && meetsSurface && !stale;
  return (
    <div className={`card ${green ? 'green' : ''}`} data-testid={`receipt-${constraint.id}`}>
      <ConstraintIdentity constraint={constraint} />
      {blocker ? <p className="mono">{blocker}</p> : null}
      {write?.status === 'writing' ? <p role="status">Recording…</p> : null}
      {write?.status === 'failed' ? (
        <p>
          <strong>NOT RECORDED</strong> · {write.message}
        </p>
      ) : null}
      {receipt ? (
        <>
          {receipt.headSha ? (
            <StruckVerdictStamp
              title={receiptTitle(receipt)}
              quote={receipt.summary || 'No notes recorded'}
              meta={`SHA ${receipt.headSha.slice(0, 7)}`}
            />
          ) : (
            <p>
              {receiptTitle(receipt)} · {receipt.summary}
            </p>
          )}
          <ReviewSurfaceBadge
            reviewSurface={receipt.reviewSurface as ReviewSurface}
            environmentTier={receipt.environmentTier}
          />
          {meetsSurface ? null : (
            <p>This verdict does not meet the review surface the constraint requires.</p>
          )}
          <p className="mono">
            {receipt.evidenceId ? `receipt ${receipt.evidenceId} · ` : ''}result {receipt.result}
          </p>
        </>
      ) : write ? null : (
        <UnsealedSocket>No human verdict recorded for this constraint.</UnsealedSocket>
      )}
    </div>
  );
}

function ConfirmPage(
  props: CloserPageProps & { token: string; dogfood: boolean; onDone: () => Promise<void> },
) {
  const { state, setDraft, token, dogfood, onDone } = props;
  const review = useCloserReview(props);
  const { pr, head, touched, targets } = review;
  const { verdict, writes } = review.review;
  const { outcome, notes } = verdict;
  const [error, setError] = useState<string | null>(null);
  // No default: the reviewer must explicitly choose where the verdict
  // happened. headset_worn is never assumed silently.
  const [reviewSurfaceChoice, setReviewSurfaceChoice] = useState<ReviewSurfaceChoiceValue | null>(
    null,
  );
  const writing = targets.some((constraint) => writes[constraint.id]?.status === 'writing');
  const recorded = targets.filter((constraint) => writes[constraint.id]?.status === 'recorded');
  const failed = targets.filter((constraint) => writes[constraint.id]?.status === 'failed');
  // A retry sends only what has no receipt yet, so nothing is recorded twice.
  const unsent = targets.filter((constraint) => writes[constraint.id]?.status !== 'recorded');

  // While a write is unresolved or failed, an earlier receipt is not shown in its place.
  function receiptFor(constraint: TriggeredConstraint): ReceiptView | null {
    const write = writes[constraint.id];
    if (write) return write.status === 'recorded' ? write.receipt : null;
    return pr ? storedReceipt(state?.receipts ?? [], pr, constraint, head.pinned) : null;
  }

  async function simulateStaleHead() {
    // The fixture updates one demo PR; never send the request for a missing
    // selection, another repo with the same PR number, or another PR.
    if (!isStaleHeadFixtureTarget(dogfood, pr)) return;
    const target = pr;
    setError(null);
    try {
      const response = await fetch('/api/dev/stale-head', { method: 'POST' });
      if (!response.ok) {
        setError(
          `Newer head did not load (HTTP ${response.status}). ${pullRequestRepoLabel(target)} PR #${target.pr_number} was not changed and the console was not refreshed. Retry, or check the local dev API.`,
        );
        return;
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load newer head');
    }
  }

  async function seal() {
    if (!pr || !review.ready || !reviewSurfaceChoice || writing || unsent.length === 0) return;
    const reviewSurface = reviewSurfaceChoice;
    const result = outcome === 'tweak' ? 'partial' : outcome;
    const key = review.review.key;
    const note = (entries: Array<[string, ConstraintWrite]>) =>
      setDraft((current) =>
        current?.key === key && current.verdict === verdict
          ? { ...current, writes: { ...current.writes, ...Object.fromEntries(entries) } }
          : current,
      );
    setError(null);
    note(unsent.map((constraint) => [constraint.id, { status: 'writing' }]));

    for (const [index, constraint] of unsent.entries()) {
      try {
        // Re-checked before every write: the head can move between two constraints.
        await callTool(token, 'confirm_human_verdict', {
          expected_head_sha: head.pinned,
          github_repo_id: pr.github_repo_id,
          pr_number: pr.pr_number,
        });
        const response = await callTool(token, 'record_evidence', {
          target_type: 'constraint',
          target_id: constraint.id,
          ...(isProjectWide(constraint)
            ? {}
            : { github_repo_id: pr.github_repo_id, head_sha: head.pinned }),
          kind: evidenceKind(constraint, verdict.kinds),
          uri: `intentmeans://closer/${pr.github_repo_id}/pull/${pr.pr_number}`,
          tier: 'real_surface_verdict',
          review_surface: reviewSurface,
          result,
          summary: notes,
        });
        const row = (response ?? {}) as Record<string, unknown>;
        const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
        note([
          [
            constraint.id,
            {
              status: 'recorded',
              receipt: {
                evidenceId: text(row.evidence_id),
                result,
                summary: notes,
                reviewSurface: text(row.review_surface) ?? reviewSurface,
                environmentTier: text(row.environment_tier),
                headSha: isProjectWide(constraint) ? null : head.pinned,
              },
            },
          ],
        ]);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Seal failed';
        if (message.includes('STALE_HEAD')) {
          note(unsent.slice(index).map((item) => [item.id, { status: 'failed', message }]));
          break;
        }
        note([[constraint.id, { status: 'failed', message }]]);
      }
    }
    await refresh();
  }

  async function refresh() {
    try {
      await onDone();
    } catch (err) {
      setError(`Console refresh failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  }

  return (
    <section>
      <div className="kicker">CLOSER COMPLETION · CONFIRMATION, STALE-HEAD INTERLOCK & RECEIPT</div>
      <h1>Confirm verdict, guard against silent head drift, and strike the receipt</h1>
      <CloserEmptyState state={state} review={review} />
      <div className="grid-3">
        <div className="card">
          <div className="kicker">01 / CONFIRMATION PREVIEW</div>
          <SelectedPullRequest review={review} />
          <p data-testid="verdict-targets">
            {targets.length > 0
              ? `Covers ${targets.map((constraint) => constraint.id).join(', ')}`
              : 'Covers no constraint yet. Tick the ones you checked on the Closer page.'}
          </p>
          <p>Before: Pending human review</p>
          <p>After: Pass ({outcome ?? 'unset'})</p>
          <p className="serif">{notes}</p>
          <ReviewSurfaceChoice
            value={reviewSurfaceChoice}
            onChange={setReviewSurfaceChoice}
            testIdPrefix="review-surface-choice"
            disabled={writing}
          />
          {reviewSurfaceChoice
            ? targets
                .filter((constraint) => !meetsRequiredSurface(constraint, reviewSurfaceChoice))
                .map((constraint) => (
                  <p key={constraint.id}>
                    {constraint.id} will stay open: this review surface does not meet its
                    requirement.
                  </p>
                ))
            : null}
          <ThrowSwitch
            testId="confirm-strike-seal"
            tone="go"
            disabled={!review.ready || !reviewSurfaceChoice || writing || unsent.length === 0}
            onClick={() => void seal()}
          >
            {failed.length > 0 ? 'RETRY UNRECORDED CONSTRAINTS' : 'CONFIRM & STRIKE VERDICT SEAL'}
          </ThrowSwitch>
          {!writing && failed.length > 0 ? (
            <p role="alert" data-testid="seal-summary">
              {recorded.length} of {targets.length} constraints recorded. Not recorded:{' '}
              {failed.map((constraint) => constraint.id).join(', ')}.
            </p>
          ) : !writing && recorded.length > 0 ? (
            <p role="status" data-testid="seal-summary">
              {recorded.length} of {targets.length} constraints recorded.
            </p>
          ) : null}
        </div>
        <div>
          {head.stale || review.pinError ? (
            <StaleHeadInterlock review={review} />
          ) : (
            <div className="card carbon">
              <div className="kicker">STALE-HEAD GUARD ARMED</div>
              <p>If a newer commit lands mid-review, borrowed legitimacy is blocked.</p>
            </div>
          )}
          {isStaleHeadFixtureTarget(dogfood, pr) ? (
            <ThrowSwitch
              testId="simulate-stale-head"
              tone="primary"
              onClick={() => void simulateStaleHead()}
            >
              LOAD NEWER HEAD & RE-TEST
            </ThrowSwitch>
          ) : null}
        </div>
        <div data-testid="sealed-receipt">
          <div className="kicker">02 / RECEIPT PER CONSTRAINT</div>
          {pr
            ? touched.map(({ constraint, blocker }) => (
                <ConstraintReceipt
                  key={constraint.id}
                  constraint={constraint}
                  blocker={blocker}
                  write={writes[constraint.id]}
                  receipt={receiptFor(constraint)}
                  stale={head.stale}
                />
              ))
            : null}
        </div>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      <ProvenanceDrawer>
        {pr ? `commit ${head.pinned} · repo ${pr.github_repo_id}` : 'No pull request selected'}
        {touched.map(({ constraint }) => {
          const receipt = receiptFor(constraint);
          return receipt ? (
            <div key={constraint.id}>
              {constraint.id}
              {receipt.evidenceId ? ` · receipt ${receipt.evidenceId}` : ''} · result{' '}
              {receipt.result}
            </div>
          ) : null;
        })}
      </ProvenanceDrawer>
    </section>
  );
}

type ConsoleDecision = ConsoleState['decisions'][number];

function verifiedChoices(decision: ConsoleDecision | undefined) {
  if (decision?.status !== 'awaiting_real_surface') return [];
  const choices = decision.contenders.filter(
    (item) => item.proof_attached && item.verified_head_sha,
  );
  return choices.length > 1 ? choices : [];
}

function settlementTarget(decision: ConsoleDecision | undefined, chosenId = '') {
  if (decision?.status !== 'awaiting_real_surface') return null;
  const choices = verifiedChoices(decision);
  const manual = choices.length > 0;
  if (!manual && !decision.settle_unlocked) return null;
  const id = manual ? chosenId : decision.settleable_contender_id;
  const index = decision.contenders.findIndex((item) => item.id === id);
  const contender = decision.contenders[index];
  const headSha = manual ? contender?.verified_head_sha : decision.verified_head_sha;
  if (!contender?.proof_attached || !headSha) return null;
  return { contender, number: index + 1, headSha };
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

// Only open and awaiting_real_surface Decisions are open Cage Matches.
// Settled ones must be named by their real status, never called open.
function ownerHeading(decision: ConsoleDecision | undefined, stateLoaded: boolean) {
  if (!stateLoaded) {
    return 'Cage Match decisions';
  }
  if (!decision) {
    return 'No open Cage Match decisions';
  }
  if (decision.status === 'open' || decision.status === 'awaiting_real_surface') {
    return `${decision.id} · Open Cage Match`;
  }
  if (decision.status === 'certified') {
    return `${decision.id} · Certified`;
  }
  if (decision.status === 'retired') {
    return `${decision.id} · Retired`;
  }
  if (decision.status === 'revisit_flagged') {
    return `${decision.id} · Flagged for revisit`;
  }
  return `${decision.id} · ${decision.status}`;
}

// The settle page names each Decision by its real status, reusing the Owner
// page's wording above. Only a settleable Decision previews a before → after
// diff; certified, retired and flagged Decisions state what they already are.
function settleStatusText(decision: ConsoleDecision | undefined, chosenId: string) {
  if (settlementTarget(decision, chosenId)) {
    return 'Open Cage Match → Certified Means';
  }
  if (decision?.status === 'open' || decision?.status === 'awaiting_real_surface') {
    return 'Open Cage Match';
  }
  if (decision?.status === 'certified') {
    return 'Certified Means';
  }
  if (decision?.status === 'retired') {
    return 'Retired';
  }
  if (decision?.status === 'revisit_flagged') {
    return 'Flagged for revisit';
  }
  return decision?.status ?? '';
}

// A retired Decision may carry the verdict that retired it (select_winner
// records a fail verdict's result and rationale). Show it as plain text, never
// as a struck stamp, Signal Green, or a claim that proof is pending.
function retiredVerdict(decision: ConsoleDecision | undefined) {
  if (decision?.status !== 'retired' || !decision.verdict) {
    return null;
  }
  const verdict: { result?: unknown; rationale?: unknown } = decision.verdict;
  if (typeof verdict.result !== 'string' || typeof verdict.rationale !== 'string') {
    return null;
  }
  const result = verdict.result.trim();
  const rationale = verdict.rationale.trim();
  if (!result || !rationale) {
    return null;
  }
  return { result, rationale };
}

// Certified and retired Decisions are already settled: a proof request would
// write a false blocker note on them. revisit_flagged stays requestable so a
// human can still be asked for proof before the Decision reopens.
function proofRequestBlockedReason(decision: ConsoleDecision | undefined) {
  if (decision?.status === 'certified') {
    return 'Certified Decisions no longer accept proof requests.';
  }
  if (decision?.status === 'retired') {
    return 'This Decision is retired; it no longer takes proof requests.';
  }
  return null;
}

function settlementKinds(state: ConsoleState | null, decision: ConsoleDecision | undefined) {
  const accepted =
    state?.profile?.surfaces?.find((surface) => surface.id === decision?.surface)?.accepted_kinds ??
    [];
  return accepted.filter((kind) => typeof kind === 'string' && kind.length > 0);
}

function DecisionPicker({
  decisions,
  value,
  onChange,
  testId,
  disabled = false,
  unavailable = false,
}: {
  decisions: ConsoleDecision[];
  value: string;
  onChange: (decisionId: string) => void;
  testId: string;
  disabled?: boolean;
  unavailable?: boolean;
}) {
  if (decisions.length <= 1 && !unavailable) {
    return null;
  }
  return (
    <label style={{ display: 'block', marginTop: 12 }}>
      Decision to settle
      <select
        data-testid={testId}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        style={{ display: 'block', marginTop: 8 }}
      >
        {unavailable ? (
          <option value={value} disabled>
            {value ? `Unavailable selection: ${value}` : 'Unavailable selection'}
          </option>
        ) : null}
        {decisions.map((item) => (
          <option key={item.id} value={item.id}>
            {item.id} · {item.status}
            {settlementTarget(item) ? ' · settle unlocked' : ''}
            {verifiedChoices(item).length > 0 ? ' · choose contender' : ''} — {item.question}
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
  const needsChoice = verifiedChoices(decision).length > 0;
  const [pendingDecisionId, setPendingDecisionId] = useState<string | null>(null);
  // Scoped by project and Decision: a late failure belongs to the submitted
  // project's Decision, never to a same-numbered Decision in another project.
  const [error, setError] = useState<{
    projectId: string;
    decisionId: string;
    message: string;
  } | null>(null);
  const activeError =
    error && error.projectId === state?.project.id && error.decisionId === decision?.id
      ? error.message
      : null;
  const proofBlockedReason = proofRequestBlockedReason(decision);
  // A saved proof request is confirmed only against the project and Decision it
  // was recorded for; any other selection, project, or settled Decision shows
  // nothing, so the note can never be misattributed.
  const [confirmedRequest, setConfirmedRequest] = useState<{
    projectId: string;
    decisionId: string;
  } | null>(null);
  const activeConfirmation =
    confirmedRequest &&
    confirmedRequest.projectId === state?.project.id &&
    confirmedRequest.decisionId === decision?.id &&
    proofBlockedReason === null
      ? confirmedRequest
      : null;

  async function requestHumanProof() {
    const decisionId = decision?.id;
    const projectId = state?.project.id;
    if (!decisionId || !projectId || pendingDecisionId || proofBlockedReason !== null) {
      return;
    }
    setError((current) =>
      current?.projectId === projectId && current?.decisionId === decisionId ? null : current,
    );
    // A retry supersedes the earlier confirmation until both operations succeed again.
    setConfirmedRequest((current) =>
      current?.projectId === projectId && current?.decisionId === decisionId ? null : current,
    );
    if (!token) {
      setError({
        projectId,
        decisionId,
        message: 'Owner credential unavailable for the selected project.',
      });
      return;
    }
    setPendingDecisionId(decisionId);
    let recorded = false;
    try {
      await callTool(token, 'record_note', {
        kind: 'blocker',
        ref_id: decisionId,
        message: `Request human proof for ${decisionId}`,
      });
      recorded = true;
      await onDone();
      // Both the write and the refresh succeeded, so the request is worth confirming.
      setConfirmedRequest({ projectId, decisionId });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Request human proof failed';
      setError({
        projectId,
        decisionId,
        message: recorded
          ? `Human proof request for ${decisionId} was recorded, but only the refresh failed: ${message}`
          : message,
      });
    } finally {
      setPendingDecisionId((current) => (current === decisionId ? null : current));
    }
  }
  return (
    <section>
      <div className="kicker">PROJECT OWNER CONSOLE · CAGE MATCH</div>
      <h1>{ownerHeading(decision, state !== null)}</h1>
      {state === null ? <p>Console state has not loaded yet.</p> : null}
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
            {item.id === decision?.id ? <strong> · SELECTED</strong> : null}
          </div>
          <p>{item.question}</p>
          <div className="grid-2">
            {item.contenders.map((contender, index) => {
              const verdictSha = contender.human_verdict?.head_sha?.trim() ?? '';
              const hasPinnedVerdictSha = verdictSha.length > 0;
              const currentHeadSha = contender.current_head_sha?.trim() ?? '';
              const sealed = contender.proof_attached && hasPinnedVerdictSha;
              const certifiedWinner =
                !sealed && item.status === 'certified' && item.verdict?.winner_id === contender.id;
              const certifiedVerdictSha = certifiedWinner
                ? (item.verdict?.head_sha?.trim() ?? '')
                : '';
              const certifiedVerdictHasSha = certifiedVerdictSha.length > 0;
              const certifiedVerdictHeadDiffers =
                certifiedVerdictHasSha &&
                currentHeadSha.length > 0 &&
                currentHeadSha !== certifiedVerdictSha;
              const certifiedVerdictSealed = certifiedVerdictHasSha && !certifiedVerdictHeadDiffers;
              const cardGreen = sealed || certifiedVerdictSealed;
              const certifiedVerdictTitle =
                item.verdict?.review_surface === 'web_reviewed'
                  ? 'WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)'
                  : 'SEALED · HUMAN VERDICT';
              return (
                <div key={contender.id} className={`card ${cardGreen ? 'green' : ''}`}>
                  <div className="kicker">CONTENDER 0{index + 1}</div>
                  <h2>{contender.label}</h2>
                  {sealed ? (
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
                        meta={`${contender.id} · SHA ${verdictSha.slice(0, 7)}`}
                      />
                      <details
                        className="sealed-reviewed-sha-disclosure"
                        data-testid="sealed-reviewed-sha-disclosure"
                      >
                        <summary className="mono">Full reviewed SHA</summary>
                        <span
                          className="mono sealed-reviewed-sha"
                          data-testid="sealed-reviewed-sha"
                          style={{ overflowWrap: 'anywhere', userSelect: 'all' }}
                        >
                          {verdictSha}
                        </span>
                      </details>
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
                  ) : certifiedWinner ? (
                    certifiedVerdictSealed ? (
                      <>
                        <StruckVerdictStamp
                          title={certifiedVerdictTitle}
                          quote={item.verdict?.rationale ?? 'Certified by human verdict.'}
                          meta={`${contender.id} · SHA ${certifiedVerdictSha.slice(0, 7)}`}
                        />
                        <details
                          className="sealed-reviewed-sha-disclosure"
                          data-testid="sealed-reviewed-sha-disclosure"
                        >
                          <summary className="mono">Full reviewed SHA</summary>
                          <span
                            className="mono sealed-reviewed-sha"
                            data-testid="sealed-reviewed-sha"
                            style={{ overflowWrap: 'anywhere', userSelect: 'all' }}
                          >
                            {certifiedVerdictSha}
                          </span>
                        </details>
                        <ReviewSurfaceBadge
                          reviewSurface={
                            item.verdict?.review_surface as
                              | 'web_reviewed'
                              | 'headset_worn'
                              | 'automated'
                              | null
                              | undefined
                          }
                          environmentTier={item.verdict?.environment_tier}
                        />
                      </>
                    ) : certifiedVerdictHasSha ? (
                      <div data-testid="certified-winner-head-mismatch">
                        <p>
                          <strong>HUMAN VERDICT · CERTIFIED WINNER · CURRENT HEAD DIFFERS</strong>
                        </p>
                        <p className="serif">
                          {item.verdict?.rationale ?? 'Certified by human verdict.'}
                        </p>
                        <ReviewSurfaceBadge
                          reviewSurface={
                            item.verdict?.review_surface as
                              | 'web_reviewed'
                              | 'headset_worn'
                              | 'automated'
                              | null
                              | undefined
                          }
                          environmentTier={item.verdict?.environment_tier}
                        />
                        <p className="mono" data-testid="certified-winner-reviewed-sha">
                          Certified SHA{' '}
                          <span title={certifiedVerdictSha}>{certifiedVerdictSha}</span>
                        </p>
                        <p className="mono" data-testid="certified-winner-current-sha">
                          Current SHA <span title={currentHeadSha}>{currentHeadSha}</span>
                        </p>
                      </div>
                    ) : (
                      <div data-testid="certified-winner-sha-unavailable">
                        <p>
                          <strong>HUMAN VERDICT · CERTIFIED WINNER · SHA UNAVAILABLE</strong>
                        </p>
                        <p className="serif">
                          {item.verdict?.rationale ?? 'Certified by human verdict.'}
                        </p>
                        <ReviewSurfaceBadge
                          reviewSurface={
                            item.verdict?.review_surface as
                              | 'web_reviewed'
                              | 'headset_worn'
                              | 'automated'
                              | null
                              | undefined
                          }
                          environmentTier={item.verdict?.environment_tier}
                        />
                        <p className="mono">
                          Reviewed SHA unavailable; verdict cannot be pinned to a head.
                        </p>
                      </div>
                    )
                  ) : contender.human_verdict ? (
                    hasPinnedVerdictSha ? (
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
                        <ReviewSurfaceBadge
                          reviewSurface={
                            contender.human_verdict.review_surface as
                              | 'web_reviewed'
                              | 'headset_worn'
                              | 'automated'
                              | null
                              | undefined
                          }
                          environmentTier={contender.human_verdict.environment_tier}
                        />
                        <p className="mono" data-testid="unproven-reviewed-sha">
                          Reviewed SHA <span title={verdictSha}>{verdictSha}</span>
                        </p>
                        <p className="mono" data-testid="unproven-current-sha">
                          Current SHA{' '}
                          {currentHeadSha ? (
                            <span title={currentHeadSha}>{currentHeadSha}</span>
                          ) : (
                            'unavailable'
                          )}
                        </p>
                      </div>
                    ) : (
                      <div data-testid="verdict-sha-unavailable">
                        <p>
                          <strong>HUMAN VERDICT · SHA UNAVAILABLE</strong>
                        </p>
                        <p className="mono">
                          Reviewed SHA unavailable; verdict cannot be pinned to a head.
                        </p>
                      </div>
                    )
                  ) : (
                    <UnsealedSocket>
                      AUTOMATED · UNSEALED — harness evidence cannot certify this Contender
                    </UnsealedSocket>
                  )}
                  {contender.automated_runs.map((run) => {
                    const surface = run.review_surface?.trim();
                    return (
                      <UnsealedSocket key={run.id}>
                        AUTOMATED · UNSEALED
                        {run.environment_tier?.trim() ? ` · ${run.environment_tier.trim()}` : ''}
                        {surface ? ` · ${surface}` : ''} · {run.persona?.display_name ?? 'agent'}
                        {run.summary ? ` · ${run.summary}` : ''} · reported result:{' '}
                        {run.result?.trim() ? run.result.trim() : 'unavailable'}{' '}
                        <div
                          className="automated-run-evidence-id"
                          data-testid="automated-run-evidence-id"
                        >
                          {run.id}
                        </div>
                      </UnsealedSocket>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
        <ThrowSwitch
          testId="request-human-proof"
          tone="primary"
          disabled={!decision || proofBlockedReason !== null || pendingDecisionId !== null}
          onClick={() => void requestHumanProof()}
        >
          REQUEST HUMAN PROOF{decision ? ` FOR ${decision.id}` : ''}
        </ThrowSwitch>
        {proofBlockedReason ? (
          <p style={{ alignSelf: 'center', margin: 0 }}>{proofBlockedReason}</p>
        ) : null}
        {target || needsChoice ? (
          <ThrowSwitch
            testId="settle-decision"
            tone="go"
            onClick={() =>
              navigate(`/owner/settle?decision=${encodeURIComponent(decision?.id ?? '')}`)
            }
          >
            {target
              ? `SETTLE ${decision?.id} ON CONTENDER ${target.number}`
              : `CHOOSE CONTENDER FOR ${decision?.id}`}
          </ThrowSwitch>
        ) : (
          <ThrowSwitch testId="settle-decision-locked" disabled>
            SETTLE {decision?.id ?? 'DECISION'} (LOCKED)
          </ThrowSwitch>
        )}
      </div>
      {activeConfirmation ? (
        <p role="status" data-testid="proof-request-confirmation">
          Human proof requested for {activeConfirmation.decisionId}. The request note is saved;{' '}
          {needsChoice
            ? 'choose a verified contender in the settlement diff.'
            : target
              ? 'a verified passing human verdict is already pinned for this Decision, so settlement is enabled and the request can still be repeated any time.'
              : 'the Decision stays unsealed until a human verdict is pinned, so ask again any time.'}
        </p>
      ) : null}
      {activeError ? <p role="alert">{activeError}</p> : null}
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

function settlementProvenance(state: ConsoleState | null): string {
  const parts: string[] = [];
  const projectId = state?.project.id;
  const intentVersion = state?.project.intent_version;
  if (projectId) {
    parts.push(`project ${projectId}`);
  }
  if (intentVersion != null) {
    parts.push(`intent v${intentVersion}`);
  }
  return parts.join(' · ');
}

function decisionKey(projectId: string, decisionId: string) {
  return `${projectId}\0${decisionId}`;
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
  const [searchParams, setSearchParams] = useSearchParams();
  const decisionParams = searchParams.getAll('decision');
  const hasExplicitDecisionParam = decisionParams.length > 0;
  // OwnerPage names the decision it was settling; the picker can change it.
  // The URL is the selection: explicit picks write ?decision= so a copied or
  // refreshed link reopens the same preview. An explicit but
  // unknown/blank/ambiguous decision param must not fall back.
  const selectedId = hasExplicitDecisionParam
    ? decisionParams.length === 1
      ? (decisionParams[0] ?? '')
      : ''
    : null;
  // Holds a just-recorded decision until its ?decision= navigation lands, so
  // the post-submit reload cannot briefly default to another Decision.
  // Explicit picker selections clear it and write the URL instead.
  // Scoped by project and Decision: IDs are per-project, so a pin from one
  // project must not select or style the other project's same-numbered Decision.
  const [pinnedId, setPinnedId] = useState<{ projectId: string; decisionId: string } | null>(null);
  const decisions = state?.decisions ?? [];
  const projectId = state?.project.id ?? null;
  const matchedDecision = decisions.find((item) => item.id === selectedId) ?? null;
  const pinnedDecision =
    !hasExplicitDecisionParam && pinnedId && pinnedId.projectId === projectId
      ? (decisions.find((item) => item.id === pinnedId.decisionId) ?? null)
      : null;
  const explicitSelectionUnavailable =
    hasExplicitDecisionParam && decisions.length > 0 && matchedDecision === null;
  const decision =
    matchedDecision ??
    (hasExplicitDecisionParam ? undefined : (pinnedDecision ?? defaultDecision(decisions)));
  const [chosenId, setChosenId] = useState('');
  const choices = verifiedChoices(decision);
  const target = settlementTarget(decision, chosenId);
  const [chosenKind, setChosenKind] = useState('');
  const kinds = settlementKinds(state, decision);
  const kind = kinds.length === 1 ? kinds[0] : kinds.find((item) => item === chosenKind);
  const certifiedVerdictSha =
    decision?.status === 'certified' ? (decision.verdict?.head_sha?.trim() ?? '') : '';
  const hasCertifiedVerdictSha = certifiedVerdictSha.length > 0;
  const certifiedWinnerContender =
    decision?.status === 'certified'
      ? (decision.contenders.find((contender) => contender.id === decision.verdict?.winner_id) ??
        null)
      : null;
  const certifiedWinnerCurrentHeadSha = certifiedWinnerContender?.current_head_sha?.trim() ?? '';
  const certifiedVerdictHeadDiffers =
    hasCertifiedVerdictSha &&
    certifiedWinnerCurrentHeadSha.length > 0 &&
    certifiedWinnerCurrentHeadSha !== certifiedVerdictSha;
  const sealed =
    target !== null ||
    (decision?.status === 'certified' && hasCertifiedVerdictSha && !certifiedVerdictHeadDiffers);
  const certifiedMissingSha = decision?.status === 'certified' && !hasCertifiedVerdictSha;
  const retired = retiredVerdict(decision);
  const verdictReviewSurface = target
    ? target.contender.human_verdict?.review_surface
    : decision?.verdict?.review_surface;
  const verdictEnvironmentTier = target
    ? target.contender.human_verdict?.environment_tier
    : decision?.verdict?.environment_tier;
  const verdictTitle =
    verdictReviewSurface === 'web_reviewed'
      ? 'WEB-REVIEWED · HUMAN VERDICT (NOT HEADSET-WORN)'
      : 'SEALED · HUMAN VERDICT';
  const verdictMeta = target
    ? `${target.contender.id} · SHA ${target.headSha.slice(0, 7)}`
    : `${decision?.verdict?.winner_id ?? decision?.id ?? ''} · SHA ${certifiedVerdictSha.slice(0, 7)}`;
  const reviewedHeadSha = target ? target.headSha : certifiedVerdictSha;
  const rationale = target
    ? `Selected Contender ${target.number} (${target.contender.label}) on a passing human verdict at ${target.headSha.slice(0, 7)}.`
    : (decision?.verdict?.rationale ?? 'Certified by human verdict.');
  // Scoped by project and Decision: IDs are per-project, so a late failure or
  // recorded state belongs to the submitted project's Decision, never to a
  // same-numbered Decision in another project.
  const [error, setError] = useState<{
    projectId: string;
    decisionId: string;
    message: string;
  } | null>(null);
  // A failed console refresh must not erase earlier successful writes: the
  // mounted view remembers every recorded Decision, not just the latest one.
  const [recordedIds, setRecordedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewSurfaceChoice, setReviewSurfaceChoice] = useState<ReviewSurfaceChoiceValue | null>(
    null,
  );
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const submittedDecisionIdsRef = useRef<Set<string>>(new Set());

  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const currentDecisionId = decision?.id ?? null;
  const activeError =
    error &&
    decision &&
    projectId &&
    error.projectId === projectId &&
    error.decisionId === decision.id
      ? error.message
      : null;
  const contenderId = target?.contender.id;
  const headSha = target?.headSha;
  const previousSelectionRef = useRef({
    projectId,
    decisionId: currentDecisionId,
    contenderId,
    headSha,
  });
  const currentDecisionIdRef = useRef<string | null>(null);
  const currentProjectIdRef = useRef<string | null>(null);
  // A picker pick clears the review choice synchronously; this also covers
  // selection changes from back/forward navigation or another shared link.
  // The scoped error is kept: it reappears under its own Decision, not B's.
  // The ref follows the committed screen, before paint: a passive effect left a
  // gap after Back in which a finishing settlement rewrote the URL to A.
  useLayoutEffect(() => {
    currentDecisionIdRef.current = currentDecisionId;
    currentProjectIdRef.current = projectId;
  }, [currentDecisionId, projectId]);
  useLayoutEffect(() => {
    const previous = previousSelectionRef.current;
    const decisionChanged =
      previous.projectId !== projectId || previous.decisionId !== currentDecisionId;
    if (decisionChanged || (chosenId && chosenId !== contenderId)) setChosenId('');
    if (decisionChanged) {
      setChosenKind('');
    }
    if (decisionChanged || previous.contenderId !== contenderId || previous.headSha !== headSha) {
      setReviewSurfaceChoice(null);
    }
    previousSelectionRef.current = {
      projectId,
      decisionId: currentDecisionId,
      contenderId,
      headSha,
    };
  }, [currentDecisionId, projectId, contenderId, headSha, chosenId]);

  function pickDecision(decisionId: string) {
    if (submittingRef.current) {
      return;
    }
    setReviewSurfaceChoice(null);
    setChosenKind('');
    setPinnedId(null);
    // URLSearchParams.set collapses every existing decision param into one,
    // preserves unrelated params, and encodes opaque IDs.
    setSearchParams(
      (previousParams) => {
        const nextParams = new URLSearchParams(previousParams);
        nextParams.set('decision', decisionId);
        return nextParams;
      },
      { replace: true },
    );
  }
  const selfModel = state?.project.id === 'prj_intentmeans';
  const projectLabel = selfModel
    ? 'INTENTMEANS SELF-MODEL'
    : state?.project.name?.trim() || state?.project.id || 'PROJECT';
  const showSettlement = !selfModel || decisions.length > 0 || hasExplicitDecisionParam;

  async function recordCharter() {
    const decisionId = decision?.id;
    const projectIdForSubmit = state?.project.id;
    const submitKey =
      decisionId && projectIdForSubmit ? decisionKey(projectIdForSubmit, decisionId) : null;
    if (
      submittingRef.current ||
      (submitKey != null && submittedDecisionIdsRef.current.has(submitKey))
    ) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    if (decisionId && projectIdForSubmit) {
      setError((current) =>
        current?.projectId === projectIdForSubmit && current?.decisionId === decisionId
          ? null
          : current,
      );
    }
    let submitted = false;
    try {
      if (!token) {
        throw new Error('Owner credential unavailable for the selected project.');
      }
      if (!decision || !target) {
        throw new Error('No contender holds a passing human verdict for its current head.');
      }
      if (!projectIdForSubmit) {
        throw new Error('Project unavailable for the selected Decision.');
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
      submitted = true;
      submittedDecisionIdsRef.current.add(decisionKey(projectIdForSubmit, decision.id));
      setRecordedIds((current) =>
        new Set(current).add(decisionKey(projectIdForSubmit, decision.id)),
      );
      // Without ?decision= the reload would otherwise move to another Decision.
      // But a late completion must not rewrite a selection the owner has since
      // moved to (e.g. Back to an earlier ?decision=, or a project switch to a
      // same-numbered Decision): only pin the URL and clear the review choice
      // while the submitted project's Decision is still shown.
      // Writing the URL after the owner left would pull them back to this page.
      if (
        mountedRef.current &&
        currentProjectIdRef.current === projectIdForSubmit &&
        currentDecisionIdRef.current === decision.id
      ) {
        setPinnedId({ projectId: projectIdForSubmit, decisionId: decision.id });
        setSearchParams(
          (previousParams) => {
            const nextParams = new URLSearchParams(previousParams);
            nextParams.set('decision', decision.id);
            return nextParams;
          },
          { replace: true },
        );
        setReviewSurfaceChoice(null);
        setChosenKind('');
      }
      await onDone();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Charter record failed';
      if (decisionId && projectIdForSubmit) {
        setError({
          projectId: projectIdForSubmit,
          decisionId,
          message: submitted ? `Charter recorded, but refresh failed: ${message}` : message,
        });
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }
  return (
    <section>
      <div className="kicker">{projectLabel} · LIVING CHARTER</div>
      <h1>
        {selfModel
          ? 'Durable Intent, Bounded Contexts, and Ubiquitous Language for this repository'
          : 'Durable Intent, Bounded Contexts, Ubiquitous Language, and unsettled Cage Matches'}
      </h1>
      <LockedIntentBar
        intentVersion={state?.project.intent_version}
        constraints={(state?.locked_constraints ?? []).map((item) => item.id)}
      />
      <div className="card" data-testid={selfModel ? 'self-model-charter' : 'openclinxr-charter'}>
        <div className="kicker">PURPOSE</div>
        <p>{state?.intent.purpose}</p>
        {state?.intent.end_state?.trim() ? (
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
      {showSettlement ? (
        <>
          {(state?.settled_decisions ?? []).length > 0 ? (
            <div className="card" data-testid="settled-decisions" style={{ marginTop: 12 }}>
              <div className="kicker">SETTLED DECISIONS</div>
              {(state?.settled_decisions ?? []).map((item) => {
                const question = item.original_question?.trim();
                const source = item.settled_by?.trim();
                return (
                  <div key={item.id} data-testid={`settled-decision-${item.id}`}>
                    <p>
                      <strong>{item.id}</strong> {item.settled_choice}
                    </p>
                    {question ? <p>Question: {question}</p> : null}
                    {source ? <p>Settlement source: {source}</p> : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          <DecisionPicker
            decisions={decisions}
            value={explicitSelectionUnavailable ? (selectedId ?? '') : (decision?.id ?? '')}
            onChange={pickDecision}
            testId="settle-decision-picker"
            disabled={submitting}
            unavailable={explicitSelectionUnavailable}
          />
          {explicitSelectionUnavailable ? (
            <p data-testid="settle-decision-unavailable">
              The requested decision is unavailable. Choose a valid decision to continue.
            </p>
          ) : null}
          {decision ? (
            <div className="grid-2" style={{ marginTop: 12 }}>
              <div className="card" data-testid="settlement-diff">
                <div className="kicker">STEP 01 · SETTLEMENT DIFF PREVIEW ({decision.id})</div>
                <p data-testid="settlement-decision-question">{decision.question}</p>
                <p>Decision status: {settleStatusText(decision, chosenId)}</p>
                {choices.length > 0 && (
                  <label>
                    Verified contender
                    <select
                      value={chosenId}
                      disabled={submitting}
                      onChange={(event) => setChosenId(event.target.value)}
                    >
                      <option value="">Choose...</option>
                      {choices.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.id} · {item.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {choices.length > 0 && !target ? (
                  <p>Choose a contender to review its verified SHA.</p>
                ) : retired ? (
                  <p>
                    Human verdict: {retired.result.toUpperCase()} · {retired.rationale}
                  </p>
                ) : decision.status === 'retired' ? null : certifiedMissingSha ? (
                  <p>Reviewed SHA is unavailable.</p>
                ) : certifiedVerdictHeadDiffers ? (
                  <p>Human proof seal: covers the certified SHA only, not the current head.</p>
                ) : (
                  <p>Human proof seal: {sealed ? 'Sealed' : 'Pending SHA-pinned human verdict'}</p>
                )}
                <p>Durable Intent: Unchanged · Locked in Carbon</p>
                {target && kinds.length === 1 && <p className="mono">Evidence kind {kind}</p>}
                {target && kinds.length > 1 && (
                  <label>
                    Evidence kind
                    <select
                      value={kind ?? ''}
                      onChange={(event) => setChosenKind(event.target.value)}
                      disabled={submitting}
                    >
                      <option value="">Choose...</option>
                      {kinds.map((item) => (
                        <option key={item} value={item}>
                          {item}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <ReviewSurfaceChoice
                  value={reviewSurfaceChoice}
                  onChange={setReviewSurfaceChoice}
                  testIdPrefix="settle-review-surface-choice"
                  disabled={submitting || (choices.length > 0 && !target)}
                />
                <ThrowSwitch
                  testId="confirm-record-charter"
                  tone="go"
                  disabled={
                    submitting ||
                    (projectId != null && recordedIds.has(decisionKey(projectId, decision.id))) ||
                    !target ||
                    !kind ||
                    !reviewSurfaceChoice
                  }
                  onClick={() => void recordCharter()}
                >
                  CONFIRM & RECORD IN CHARTER
                </ThrowSwitch>
                {(projectId != null && recordedIds.has(decisionKey(projectId, decision.id))) ||
                decision.status === 'certified' ? (
                  <p data-testid="charter-recorded" role="status">
                    {decision.id} recorded in the Living Charter.
                  </p>
                ) : null}
                {activeError ? <p role="alert">{activeError}</p> : null}
              </div>
              <div className="card" data-testid="charter-entry">
                <div className="kicker">CHARTER ENTRY · {decision.id}</div>
                {retired ? (
                  <div data-testid="retired-verdict">
                    <p>
                      <strong>HUMAN VERDICT · {retired.result.toUpperCase()}</strong>
                    </p>
                    <p className="serif">{retired.rationale}</p>
                  </div>
                ) : decision.status === 'retired' ? (
                  <p data-testid="retired-entry">This Decision was retired.</p>
                ) : certifiedMissingSha ? (
                  <p data-testid="verdict-sha-unavailable">Reviewed SHA is unavailable.</p>
                ) : certifiedVerdictHeadDiffers ? (
                  <div data-testid="certified-head-differs">
                    <p>
                      <strong>HUMAN VERDICT · CERTIFIED WINNER · CURRENT HEAD DIFFERS</strong>
                    </p>
                    <p className="serif">{rationale}</p>
                    <div className="sealed-reviewed-sha-disclosure">
                      <div className="kicker">Certified SHA (sealed)</div>
                      <div
                        className="mono sealed-reviewed-sha"
                        data-testid="certified-verdict-sha"
                        style={{ overflowWrap: 'anywhere', userSelect: 'all' }}
                      >
                        {certifiedVerdictSha}
                      </div>
                    </div>
                    <div className="sealed-reviewed-sha-disclosure">
                      <div className="kicker">Current head SHA</div>
                      <div
                        className="mono sealed-reviewed-sha"
                        data-testid="certified-current-head-sha"
                        style={{ overflowWrap: 'anywhere', userSelect: 'all' }}
                      >
                        {certifiedWinnerCurrentHeadSha}
                      </div>
                    </div>
                    <ReviewSurfaceBadge
                      reviewSurface={
                        verdictReviewSurface as
                          | 'web_reviewed'
                          | 'headset_worn'
                          | 'automated'
                          | null
                          | undefined
                      }
                      environmentTier={verdictEnvironmentTier}
                    />
                  </div>
                ) : sealed ? (
                  <>
                    <StruckVerdictStamp title={verdictTitle} quote={rationale} meta={verdictMeta} />
                    <div
                      className="sealed-reviewed-sha-disclosure"
                      data-testid="sealed-reviewed-sha-disclosure"
                    >
                      <div className="kicker">Full reviewed SHA</div>
                      <div
                        className="mono sealed-reviewed-sha"
                        data-testid="sealed-reviewed-sha"
                        style={{ overflowWrap: 'anywhere', userSelect: 'all' }}
                      >
                        {reviewedHeadSha}
                      </div>
                    </div>
                    <ReviewSurfaceBadge
                      reviewSurface={
                        verdictReviewSurface as
                          | 'web_reviewed'
                          | 'headset_worn'
                          | 'automated'
                          | null
                          | undefined
                      }
                      environmentTier={verdictEnvironmentTier}
                    />
                  </>
                ) : (
                  <UnsealedSocket>
                    {choices.length > 0
                      ? 'Choose a verified contender to preview the Charter entry.'
                      : 'Charter entry stays unsealed until human proof is attached.'}
                  </UnsealedSocket>
                )}
              </div>
            </div>
          ) : null}
        </>
      ) : null}
      <UbiquitousLanguageList terms={state ? (state.ubiquitous_language ?? []) : null} />
      <BoundedContextMap contexts={state ? (state.bounded_contexts ?? []) : null} />
      <ProvenanceDrawer>{settlementProvenance(state)}</ProvenanceDrawer>
    </section>
  );
}

type SessionInfo = {
  authenticated: boolean;
  oauth_configured: boolean;
  user?: { login: string; github_user_id: number };
};

export function App() {
  const location = useLocation();

  useEffect(() => {
    document.title = titleForPathname(location.pathname);
  }, [location.pathname]);

  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [persona, setPersona] = useState<PersonaKey>(() => {
    try {
      const stored = sessionStorage.getItem('im-persona');
      return stored === 'closer' || stored === 'owner' || stored === 'engineer'
        ? stored
        : 'engineer';
    } catch {
      return 'engineer';
    }
  });
  const [consoleState, setConsoleState] = useState<ConsoleState | null>(null);
  const [sessionNote, setSessionNote] = useState('Loading session');
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [draft, setDraft] = useState<CloserDraft | null>(null);
  const [bootstrapPending, setBootstrapPending] = useState(true);
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [dogfoodProject, setDogfoodProject] = useState<DogfoodProject>(() => {
    try {
      const stored = sessionStorage.getItem('im-project');
      return stored === 'intentmeans' ? 'intentmeans' : 'openclinxr';
    } catch {
      return 'openclinxr';
    }
  });

  // Live-selection refs. Owner and closer writes capture onDone at click time; when
  // the write settles after a persona or project switch, the follow-up refresh must
  // consult the selection as it stands then — never the persona or project the write
  // started under — so a stale-project reload cannot drag the previous project's
  // console back over the switched project's state.
  const personaRef = useRef(persona);
  const dogfoodProjectRef = useRef(dogfoodProject);

  const consoleRequestRef = useRef(0);

  const reload = useCallback(
    async (
      nextPersona = personaRef.current,
      boot = bootstrap,
      nextProject = dogfoodProjectRef.current,
    ) => {
      consoleRequestRef.current += 1;
      const requestId = consoleRequestRef.current;
      const nextToken =
        nextProject === 'intentmeans'
          ? intentMeansToken(boot, nextPersona)
          : boot?.personas[nextPersona]?.token;
      if (!nextToken) {
        setConsoleState(null);
        if (boot && nextProject === 'intentmeans')
          setSessionNote(INTENTMEANS_SELF_MODEL_UNAVAILABLE);
        return;
      }
      let state: ConsoleState;
      try {
        state = await fetchConsole(nextToken);
      } catch (error) {
        if (requestId !== consoleRequestRef.current) return;
        throw error;
      }
      if (requestId !== consoleRequestRef.current) return;
      setConsoleState(state);
      setSessionNote('Local dogfood mode');
    },
    [bootstrap],
  );

  const reloadForSwitch = useCallback(
    async (nextPersona = persona, boot = bootstrap, nextProject = dogfoodProject) => {
      if (nextPersona !== persona || nextProject !== dogfoodProject) setConsoleState(null);
      try {
        await reload(nextPersona, boot, nextProject);
      } catch (error) {
        setConsoleState(null);
        setSessionNote(error instanceof Error ? error.message : 'Failed to load console state');
      }
    },
    [bootstrap, dogfoodProject, persona, reload],
  );

  useEffect(() => {
    void (async () => {
      let session: SessionInfo;
      try {
        session = await fetchSession();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to load session';
        setSessionError(message);
        setSessionNote(message);
        return;
      }
      setSessionInfo(session);
      setOauthConfigured(session.oauth_configured);
      try {
        const boot = await fetchBootstrap();
        setBootstrap(boot);
        setBootstrapPending(false);
        if (boot) {
          setSessionNote('Local dogfood mode');
          let stored: string | null = null;
          try {
            stored = sessionStorage.getItem('im-persona');
          } catch {
            // Best effort: denied storage must not block dogfood boot.
          }
          const initial =
            stored === 'closer' || stored === 'owner' || stored === 'engineer'
              ? stored
              : 'engineer';
          setPersona(initial);
          let storedProject: string | null = null;
          try {
            storedProject = sessionStorage.getItem('im-project');
          } catch {
            // Best effort: denied storage must not block dogfood boot.
          }
          const initialProject = storedProject === 'intentmeans' ? 'intentmeans' : 'openclinxr';
          const initialToken =
            initialProject === 'intentmeans'
              ? intentMeansToken(boot, initial)
              : boot.personas[initial]?.token;
          if (!initialToken) {
            setConsoleState(null);
            if (initialProject === 'intentmeans')
              setSessionNote(INTENTMEANS_SELF_MODEL_UNAVAILABLE);
            return;
          }
          consoleRequestRef.current += 1;
          const requestId = consoleRequestRef.current;
          try {
            const initialState = await fetchConsole(initialToken);
            if (requestId === consoleRequestRef.current) {
              setConsoleState(initialState);
            }
          } catch (error) {
            if (requestId === consoleRequestRef.current) {
              setSessionNote(error instanceof Error ? error.message : 'Failed to load');
            }
          }
        } else if (session.authenticated) {
          setSessionNote(`Signed in as ${session.user?.login ?? 'GitHub user'}`);
        } else if (session.oauth_configured) {
          setSessionNote('GitHub OAuth required');
        } else {
          setSessionNote('Configure GitHub OAuth or local dogfood mode');
        }
      } catch (error) {
        setBootstrapPending(false);
        // Session lookup already succeeded; this is a later bootstrap/console error.
        setSessionNote(error instanceof Error ? error.message : 'Failed to load');
      }
    })();
    // Bootstrap once. Reloading whenever tokens remint invalidates in-flight console reads.
  }, []);

  const token =
    dogfoodProject === 'intentmeans'
      ? (intentMeansToken(bootstrap, persona) ?? '')
      : (bootstrap?.personas[persona]?.token ?? '');
  const ownerToken =
    dogfoodProject === 'intentmeans'
      ? (intentMeansToken(bootstrap, 'owner') ?? '')
      : (bootstrap?.personas.owner.token ?? '');
  const dogfood = Boolean(bootstrap);

  const body = useMemo(() => {
    const onMap = /^\/map\/?$/.test(location.pathname);
    const onReview = ['/engineer/*', '/closer/*', '/owner/*'].some((path) =>
      matchPath(path, location.pathname),
    );
    if ((onMap || onReview) && sessionError && !sessionInfo) {
      return (
        <p role="alert">
          Could not load your session.{' '}
          <Link reloadDocument to={location.pathname + location.search}>
            Retry
          </Link>
        </p>
      );
    }
    if (onMap && bootstrapPending) return <p>Loading State Map…</p>;
    if (onMap && !bootstrap && sessionInfo?.authenticated) {
      const project = new URLSearchParams(location.search).get('project');
      return <MemberMap key={location.search} project={project} login={sessionInfo.user?.login} />;
    }
    if (!bootstrap && oauthConfigured && !location.pathname.startsWith('/admin')) {
      // A signed-in visitor already holds the GitHub identity the OAuth start
      // link asks for; point them at their working surface instead.
      if (sessionInfo?.authenticated) {
        return <AdminLink login={sessionInfo.user?.login} />;
      }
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
          element={<CloserPage state={consoleState} draft={draft} setDraft={setDraft} />}
        />
        <Route
          path="/closer/confirm"
          element={
            <ConfirmPage
              state={consoleState}
              draft={draft}
              setDraft={setDraft}
              // The viewer whose scope is shown must be the principal who seals.
              token={token}
              dogfood={dogfood}
              onDone={() => reload()}
            />
          }
        />
        <Route
          path="/admin"
          element={<AdminPage session={sessionInfo} sessionError={sessionError} />}
        />
        <Route
          path="/admin/projects/:projectId"
          element={<AdminProjectRoute session={sessionInfo} sessionError={sessionError} />}
        />
        <Route
          path="/owner"
          element={
            // Owner writes must not replace the selected persona's or project's
            // console: the refresh consults the live selection, so the scope shown
            // stays the principal's even when the write settles after a switch.
            <OwnerPage state={consoleState} token={ownerToken} onDone={() => reload()} />
          }
        />
        <Route
          path="/owner/settle"
          element={<SettlePage state={consoleState} token={ownerToken} onDone={() => reload()} />}
        />
      </Routes>
    );
  }, [
    bootstrap,
    consoleState,
    dogfood,
    location.pathname,
    location.search,
    bootstrapPending,
    draft,
    oauthConfigured,
    reload,
    sessionError,
    sessionInfo,
    token,
    ownerToken,
  ]);

  return (
    <Shell
      sessionNote={sessionNote}
      persona={persona}
      setPersona={(next) => {
        try {
          sessionStorage.setItem('im-persona', next);
        } catch {
          // Best effort: selection must still apply in memory.
        }
        personaRef.current = next;
        setPersona(next);
        void reloadForSwitch(next);
      }}
      dogfood={dogfood}
      dogfoodProject={dogfoodProject}
      setDogfoodProject={(next) => {
        try {
          sessionStorage.setItem('im-project', next);
        } catch {
          // Best effort: selection must still apply in memory.
        }
        dogfoodProjectRef.current = next;
        setDogfoodProject(next);
        void reloadForSwitch(persona, bootstrap, next);
      }}
    >
      {body}
    </Shell>
  );
}
