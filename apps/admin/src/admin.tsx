import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  type AdminInvite,
  type AdminMember,
  type AdminProject,
  type AdminToken,
  acceptAdminInvite,
  createProjectInvite,
  declineAdminInvite,
  fetchAdminProjects,
  fetchProjectInvites,
  fetchProjectMembers,
  fetchProjectTokens,
  issueProjectToken,
  type PendingInvite,
  revokeProjectInvite,
  revokeProjectMember,
  revokeProjectToken,
  signOut,
} from './api';

type SessionInfo = {
  authenticated: boolean;
  oauth_configured: boolean;
  user?: { login: string; github_user_id: number };
};

function StatusLabel({ status }: { status: string }) {
  return (
    <span className="status-label" data-status={status}>
      {status}
    </span>
  );
}

function RoleLabel({ role }: { role: string }) {
  return <span className="role-label">{role}</span>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The project currently selected on the project console. A write that settles
// after a project switch must refresh this selection, never the project the
// write was clicked under (whose page may already have been remounted).
const liveAdminProjectRef = { current: '' };

function parseScopeInput(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function closerScopeText(
  invite: Pick<AdminInvite, 'role' | 'closer_scope'>,
  unavailable = 'No scope',
): string {
  if (invite.role !== 'delegated_closer') return '—';
  const rawConstraintIds = invite.closer_scope?.constraint_ids;
  const rawSurfaces = invite.closer_scope?.surfaces;
  const constraintIds = Array.isArray(rawConstraintIds)
    ? rawConstraintIds.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
    : [];
  const surfaces = Array.isArray(rawSurfaces)
    ? rawSurfaces.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
    : [];
  if (constraintIds.length === 0 && surfaces.length === 0) return unavailable;
  const parts: string[] = [];
  if (constraintIds.length > 0) parts.push(`Constraints: ${constraintIds.join(', ')}`);
  if (surfaces.length > 0) parts.push(`Surfaces: ${surfaces.join(', ')}`);
  return parts.join(' · ');
}

function SessionErrorCard({
  message,
  showProjectNotice = false,
}: {
  message: string;
  showProjectNotice?: boolean;
}) {
  return (
    <div className="card" style={{ maxWidth: 640 }} data-testid="admin-session-error">
      <p role="alert">Could not confirm your session.</p>
      <p className="mono">{message}</p>
      <p>Reload the page to try again.{showProjectNotice && ' Project data was not requested.'}</p>
      <button
        className="switch"
        type="button"
        onClick={() => window.location.reload()}
        data-testid="admin-session-reload"
      >
        RELOAD PAGE
      </button>
    </div>
  );
}

export function AdminPage({
  session,
  sessionError,
}: {
  session: SessionInfo | null;
  sessionError?: string | null;
}) {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<AdminProject[]>([]);
  const [invites, setInvites] = useState<PendingInvite[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // After a saved acceptance the local project list may no longer reflect
  // reality until a current inventory read succeeds. While stale, suppress the
  // empty-memberships claim so a failed/still-pending refresh cannot contradict
  // the saved decision.
  const [projectsStale, setProjectsStale] = useState(false);
  const [pendingInviteIds, setPendingInviteIds] = useState(new Set<string>());
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  // Inventory reads are versioned: starting a read, or saving an invite
  // decision, retires every inventory read that started earlier. A snapshot
  // taken before a decision was saved can never restore the decided invite
  // or hide the membership it created, no matter which response lands last.
  const inventoryReadRef = useRef(0);

  /** One inventory read; `current: false` marks a read a newer one retired. */
  const refreshProjects = useCallback(async (): Promise<{
    current: boolean;
    error?: unknown;
  }> => {
    const readId = ++inventoryReadRef.current;
    try {
      const data = await fetchAdminProjects();
      if (readId !== inventoryReadRef.current) return { current: false };
      setProjects(data.projects);
      setInvites(data.pending_invites);
      setLoaded(true);
      setProjectsStale(false);
      return { current: true };
    } catch (error) {
      // A retired read leaves its results, its error, and loading to the
      // newer read that retired it.
      if (readId !== inventoryReadRef.current) return { current: false };
      return { current: true, error };
    }
  }, []);

  const load = useCallback(async () => {
    if (!session?.authenticated) return;
    setLoading(true);
    setError(null);
    const result = await refreshProjects();
    if (!result.current) return;
    if (result.error !== undefined) setError(errorMessage(result.error));
    setLoading(false);
  }, [refreshProjects, session?.authenticated]);

  useEffect(() => {
    void load();
  }, [load]);

  if (sessionError) {
    return (
      <section>
        <div className="kicker">ADMIN / SIGN IN</div>
        <h1>Admin access</h1>
        <SessionErrorCard message={sessionError} showProjectNotice />
      </section>
    );
  }

  if (!session) {
    return <p className="mono">Loading session…</p>;
  }

  if (!session.authenticated) {
    return (
      <section>
        <div className="kicker">ADMIN / SIGN IN</div>
        <h1>Admin access</h1>
        <div className="card" style={{ maxWidth: 640 }}>
          <p>Sign in with GitHub to manage projects, members, tokens, and invites.</p>
          {session.oauth_configured ? (
            <a
              className="switch primary"
              href="/api/auth/github?redirect=%2Fadmin"
              data-testid="admin-sign-in"
            >
              SIGN IN WITH GITHUB
            </a>
          ) : (
            <div className="unsealed" data-testid="admin-oauth-unconfigured">
              GitHub OAuth is not configured. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET.
            </div>
          )}
        </div>
      </section>
    );
  }

  async function onSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut();
      window.location.assign('/admin');
    } catch (e) {
      setSignOutError(errorMessage(e));
      setSigningOut(false);
    }
  }

  async function decideInvite(inviteId: string, decide: typeof acceptAdminInvite) {
    if (pendingInviteIds.has(inviteId)) return;
    setPendingInviteIds((ids) => new Set(ids).add(inviteId));
    setError(null);
    try {
      try {
        await decide(inviteId);
      } catch (e) {
        // A rejected invite may have expired or may still be pending.
        const decisionError = errorMessage(e);
        setError(decisionError);
        setLoading(true);
        const result = await refreshProjects();
        if (!result.current) return;
        if (result.error !== undefined) {
          setError(
            `${decisionError} The list could not be refreshed (${errorMessage(result.error)}). ` +
              'Use RETRY to refresh the list without repeating your decision.',
          );
        }
        setLoading(false);
        return;
      }
      // The decision is saved: retire every inventory read that started
      // earlier, because none of their snapshots can include this decision,
      // and drop only this row locally so a failed refresh below cannot
      // leave it actionable again. RETRY reloads inventory via load()
      // without repeating the decision.
      const accepted = decide === acceptAdminInvite;
      inventoryReadRef.current += 1;
      setInvites((current) => current.filter((inv) => inv.id !== inviteId));
      if (accepted) setProjectsStale(true);
      setLoading(true);
      const result = await refreshProjects();
      // A retired refresh leaves results, errors, and loading to the newer
      // read that retired it; only a current refresh may settle them.
      if (!result.current) return;
      if (result.error !== undefined) {
        setError(
          `Your decision succeeded and was saved, but the list could not be refreshed (${errorMessage(result.error)}). ` +
            'Use RETRY to refresh the list; your decision will not be repeated.',
        );
      }
      setLoading(false);
    } finally {
      setPendingInviteIds((ids) => {
        const next = new Set(ids);
        next.delete(inviteId);
        return next;
      });
    }
  }

  return (
    <section>
      <div className="kicker">ADMIN / PROJECTS</div>
      <h1>Project administration</h1>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="kicker">SIGNED IN</div>
        <p>
          <span className="mono" data-testid="admin-user-login">
            {session.user?.login ?? 'GitHub user'}
          </span>
          {session.user?.github_user_id != null ? (
            <>
              {' '}
              <span className="mono" style={{ color: 'var(--fi-graphite)' }}>
                (github_user_id {session.user.github_user_id})
              </span>
            </>
          ) : null}
        </p>
        <button
          className="switch"
          type="button"
          onClick={() => void onSignOut()}
          disabled={signingOut}
          data-testid="admin-sign-out"
        >
          SIGN OUT
        </button>
        {signOutError ? (
          <p
            className="mono"
            role="alert"
            data-testid="admin-sign-out-error"
            style={{ marginTop: 8 }}
          >
            {signOutError}
          </p>
        ) : null}
      </div>

      {error ? (
        <div className="card amber" data-testid="admin-error">
          {error}{' '}
          <button
            className="switch"
            type="button"
            onClick={() => void load()}
            data-testid="admin-retry"
          >
            RETRY
          </button>
        </div>
      ) : null}
      {loading || (!loaded && !error) ? (
        <p className="mono" data-testid="admin-loading">
          Loading…
        </p>
      ) : null}

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="kicker">PENDING INVITES FOR ME</div>
        {!loaded ? null : invites.length === 0 ? (
          <p className="mono">No pending invites.</p>
        ) : (
          <div className="table-scroll">
            <table className="fi-table" aria-label="Personal pending invites">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Role</th>
                  <th>Invited as</th>
                  <th>Invited by</th>
                  <th>Expires</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {invites.map((inv) => {
                  const invitedBy = typeof inv.invited_by === 'string' ? inv.invited_by.trim() : '';
                  return (
                    <tr key={inv.id} data-testid={`pending-invite-${inv.id}`}>
                      <td>
                        <div>{inv.project_name}</div>
                        <div
                          className="mono pending-invite-project-id"
                          data-testid={`pending-invite-project-id-${inv.id}`}
                        >
                          {inv.project_id}
                        </div>
                      </td>
                      <td>
                        <RoleLabel role={inv.role} />
                        {inv.role === 'delegated_closer' && (
                          <div className="mono pending-invite-scope">
                            {closerScopeText(inv, 'Scope unavailable')}
                          </div>
                        )}
                      </td>
                      <td className="mono">{inv.github_login}</td>
                      <td className="mono" data-testid={`pending-invite-invited-by-${inv.id}`}>
                        {invitedBy || 'Unavailable'}
                      </td>
                      <td className="mono">{inv.expires_at}</td>
                      <td>
                        <button
                          className="switch"
                          type="button"
                          onClick={() => void decideInvite(inv.id, acceptAdminInvite)}
                          disabled={pendingInviteIds.has(inv.id)}
                          data-testid={`accept-invite-${inv.id}`}
                          aria-label={`ACCEPT ${inv.project_name} (${inv.role}, ${inv.id})`}
                        >
                          ACCEPT
                        </button>{' '}
                        <button
                          className="switch"
                          type="button"
                          onClick={() => void decideInvite(inv.id, declineAdminInvite)}
                          disabled={pendingInviteIds.has(inv.id)}
                          data-testid={`decline-invite-${inv.id}`}
                          aria-label={`DECLINE ${inv.project_name} (${inv.role}, ${inv.id})`}
                        >
                          DECLINE
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <div className="kicker">MY PROJECTS</div>
        {!loaded ? null : projects.length === 0 ? (
          projectsStale ? null : (
            <p className="mono">No active project memberships.</p>
          )
        ) : (
          <ul className="project-list" data-testid="admin-project-list">
            {projects.map((p) => (
              <li key={p.project_id}>
                <Link
                  to={`/admin/projects/${encodeURIComponent(p.project_id)}`}
                  className="project-link"
                  data-testid={`project-link-${p.project_id}`}
                >
                  <span className="mono">{p.project_id}</span>
                  <span>{p.name}</span>
                  <RoleLabel role={p.role} />
                </Link>
              </li>
            ))}
          </ul>
        )}
        <div style={{ marginTop: 12 }}>
          <label className="mono" htmlFor="project-switcher">
            Project switcher
          </label>
          <div>
            <select
              id="project-switcher"
              data-testid="project-switcher"
              className="fi-input"
              disabled={!loaded}
              defaultValue=""
              onChange={(e) => {
                const value = e.target.value;
                if (value) void navigate(`/admin/projects/${encodeURIComponent(value)}`);
              }}
            >
              <option value="">Select a project…</option>
              {projects.map((p) => (
                <option key={p.project_id} value={p.project_id}>
                  {p.name} ({p.role}) — {p.project_id}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </section>
  );
}

export function AdminProjectPage({
  session,
  sessionError,
}: {
  session: SessionInfo | null;
  sessionError?: string | null;
}) {
  const { projectId = '' } = useParams();
  const navigate = useNavigate();
  const [projects, setProjects] = useState<AdminProject[]>([]);
  const [projectListError, setProjectListError] = useState<string | null>(null);
  const [members, setMembers] = useState<AdminMember[]>([]);
  const [tokens, setTokens] = useState<AdminToken[]>([]);
  const [invites, setInvites] = useState<AdminInvite[]>([]);
  const [viewer, setViewer] = useState<Pick<AdminInvite, 'role' | 'closer_scope'> | null>(null);
  const viewerRole = viewer?.role;
  const [error, setError] = useState<string | null>(null);
  const [invitesError, setInvitesError] = useState<string | null>(null);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<{
    tokenId: string;
    token: string;
    warning: string;
    principalId: string;
  } | null>(null);
  const [inviteLogin, setInviteLogin] = useState('');
  const [inviteRole, setInviteRole] = useState('worker');
  const [inviteConstraintIds, setInviteConstraintIds] = useState('');
  const [inviteSurfaces, setInviteSurfaces] = useState('');
  const [inviteSubmitting, setInviteSubmitting] = useState(false);
  // A created invite is confirmed only against the project it was posted to;
  // any other project page shows nothing, so the note cannot be misattributed.
  const [inviteConfirmation, setInviteConfirmation] = useState<{
    projectId: string;
    login: string;
    role: string;
  } | null>(null);
  // True while the most recent inventory refresh failed; the confirmed invite
  // then offers a read-only RETRY that re-reads the lists without re-posting.
  const [inventoryRefreshFailed, setInventoryRefreshFailed] = useState(false);
  const [issuePrincipalId, setIssuePrincipalId] = useState('');
  const [pendingIssue, setPendingIssue] = useState<{
    projectId: string;
    principalId: string;
  } | null>(null);
  const issuingToken = pendingIssue !== null;
  const [busy, setBusy] = useState(false);
  const [pendingRevokes, setPendingRevokes] = useState<Partial<Record<string, true>>>({});

  // Inventory reads are versioned: starting a read, or a confirmed write,
  // retires every inventory read that started earlier. A snapshot taken before
  // a write was confirmed can never restore a revoked row as active or
  // actionable, no matter which response lands last.
  const inventoryReadRef = useRef(0);

  liveAdminProjectRef.current = projectId;
  useEffect(() => {
    liveAdminProjectRef.current = projectId;
    return () => {
      if (liveAdminProjectRef.current === projectId) liveAdminProjectRef.current = '';
    };
  }, [projectId]);

  function isRevokePending(kind: 'member' | 'token' | 'invite', id: string): boolean {
    return pendingRevokes[`${projectId}:${kind}:${id}`] === true;
  }

  function memberWritePending(principalId: string): boolean {
    return (
      (pendingIssue?.projectId === projectId && pendingIssue.principalId === principalId) ||
      isRevokePending('member', principalId)
    );
  }

  const issueBlocked = issuingToken || isRevokePending('member', issuePrincipalId);

  // Refresh whichever project is selected now, not the project this callback
  // was created under.
  const load = useCallback(
    async (selectedProjectId = liveAdminProjectRef.current) => {
      if (!session?.authenticated || !selectedProjectId) return;
      const readId = ++inventoryReadRef.current;
      const isCurrent = () => readId === inventoryReadRef.current;
      setBusy(true);
      setError(null);
      setInvitesError(null);
      setTokensError(null);
      setInventoryRefreshFailed(false);
      let refreshed = true;
      try {
        const [m, projectList] = await Promise.all([
          fetchProjectMembers(selectedProjectId),
          fetchAdminProjects().then(
            (p) => ({ ok: true as const, projects: p.projects }),
            (e: unknown) => ({ ok: false as const, error: errorMessage(e) }),
          ),
        ]);
        if (!isCurrent()) return;
        setMembers(m.members);
        setViewer({ role: m.viewer_role, closer_scope: m.viewer_closer_scope ?? null });
        if (projectList.ok) {
          setProjects(projectList.projects);
          setProjectListError(null);
        } else {
          refreshed = false;
          setProjects([]);
          setProjectListError(projectList.error);
        }

        try {
          const t = await fetchProjectTokens(selectedProjectId);
          if (!isCurrent()) return;
          setTokens(t.tokens);
          setIssuedToken((current) => {
            if (!current) return current;
            const match = t.tokens.find((token) => token.id === current.tokenId);
            return match?.status === 'revoked' ? null : current;
          });
        } catch (e) {
          // Token inventory is owner-only.
          if (!isCurrent()) return;
          refreshed = false;
          setTokens([]);
          setTokensError(errorMessage(e));
        }

        try {
          const inv = await fetchProjectInvites(selectedProjectId);
          if (!isCurrent()) return;
          setInvites(inv.invites);
        } catch (e) {
          // Non-owners get 403; show clear message.
          if (!isCurrent()) return;
          refreshed = false;
          setInvites([]);
          setInvitesError(errorMessage(e));
        }
      } catch (e) {
        if (!isCurrent()) return;
        refreshed = false;
        setError(errorMessage(e));
      } finally {
        // A retired read leaves results, errors, busy, and the refresh-failure
        // flag to the newer read that retired it.
        if (isCurrent()) {
          setBusy(false);
          setInventoryRefreshFailed(!refreshed);
        }
      }
    },
    [session?.authenticated],
  );

  useEffect(() => {
    void load(projectId);
  }, [load, projectId]);

  const eligibleMembers = members.filter((m) => m.status !== 'revoked');
  const selectedMemberEligible = eligibleMembers.some((m) => m.principal_id === issuePrincipalId);
  // Mirror engine: active owners are non-revoked owners (including frozen). Recomputed from current members.
  const activeOwnerCount = members.filter(
    (m) => m.role === 'owner' && m.status !== 'revoked',
  ).length;

  useEffect(() => {
    if (issuePrincipalId && !selectedMemberEligible) {
      setIssuePrincipalId('');
    }
  }, [issuePrincipalId, selectedMemberEligible]);

  if (sessionError) {
    return (
      <section>
        <div className="kicker">ADMIN / PROJECT</div>
        <h1>Project</h1>
        <SessionErrorCard message={sessionError} />
      </section>
    );
  }

  if (!session) {
    return <p className="mono">Loading session…</p>;
  }

  if (!session.authenticated) {
    return (
      <section>
        <div className="kicker">ADMIN / PROJECT</div>
        <h1>Project</h1>
        <p>Sign in required.</p>
        <Link className="switch" to="/admin">
          Back to admin
        </Link>
      </section>
    );
  }

  const isOwner = viewerRole === 'owner';
  // Outside a confirmed invite create (which offers its own RETRY REFRESH),
  // a failed inventory refresh offers a read-only retry from the error card.
  const showLoadRetry =
    inventoryRefreshFailed &&
    inviteConfirmation?.projectId !== projectId &&
    (Boolean(error) || (isOwner && !projectListError && Boolean(tokensError || invitesError)));
  const inviteConstraintIdList = parseScopeInput(inviteConstraintIds);
  const inviteSurfaceList = parseScopeInput(inviteSurfaces);
  const closerScopeComplete =
    inviteRole !== 'delegated_closer' ||
    (inviteConstraintIdList.length > 0 && inviteSurfaceList.length > 0);

  async function onRevokeMember(principalId: string) {
    const key = `${projectId}:member:${principalId}`;
    if (memberWritePending(principalId)) return;
    const writeProjectId = projectId;
    const stillSelected = () => liveAdminProjectRef.current === writeProjectId;
    setPendingRevokes((current) => ({ ...current, [key]: true }));
    setError(null);
    try {
      await revokeProjectMember(writeProjectId, principalId);
      // The DELETE is confirmed: retire reads that started before it, apply
      // it locally before reloading so a failed refresh cannot resurrect the
      // member for token issuance or a repeat revocation, and refresh the
      // project selected now.
      inventoryReadRef.current += 1;
      if (stillSelected()) {
        setMembers((current) =>
          current.map((m) =>
            m.principal_id === principalId
              ? { ...m, status: 'revoked', revoked_at: m.revoked_at ?? new Date().toISOString() }
              : m,
          ),
        );
        if (issuePrincipalId === principalId) {
          setIssuePrincipalId('');
        }
        setIssuedToken((current) => (current?.principalId === principalId ? null : current));
      }
      await load();
    } catch (e) {
      if (stillSelected()) setError(errorMessage(e));
    } finally {
      setPendingRevokes((current) => {
        if (!current[key]) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  }

  async function onIssueToken(e: React.FormEvent) {
    e.preventDefault();
    if (issueBlocked) return;
    const selectedMember = eligibleMembers.find((m) => m.principal_id === issuePrincipalId);
    if (!selectedMember) return;
    const recipientPrincipalId = selectedMember.principal_id;
    const writeProjectId = projectId;
    const stillSelected = () => liveAdminProjectRef.current === writeProjectId;
    setError(null);
    setIssuedToken(null);
    setPendingIssue({ projectId: writeProjectId, principalId: recipientPrincipalId });
    try {
      const result = await issueProjectToken(writeProjectId, recipientPrincipalId);
      inventoryReadRef.current += 1;
      if (stillSelected()) {
        setIssuedToken({
          tokenId: result.token_record.id,
          token: result.token,
          warning: result.warning,
          principalId: recipientPrincipalId,
        });
        setIssuePrincipalId('');
      }
      await load();
    } catch (e) {
      if (stillSelected()) setError(errorMessage(e));
    } finally {
      setPendingIssue(null);
    }
  }

  async function onRevokeToken(tokenId: string) {
    const key = `${projectId}:token:${tokenId}`;
    if (pendingRevokes[key]) return;
    const writeProjectId = projectId;
    const stillSelected = () => liveAdminProjectRef.current === writeProjectId;
    setPendingRevokes((current) => ({ ...current, [key]: true }));
    setError(null);
    try {
      await revokeProjectToken(writeProjectId, tokenId);
      inventoryReadRef.current += 1;
      if (stillSelected()) {
        setTokens((current) =>
          current.map((t) =>
            t.id === tokenId
              ? {
                  ...t,
                  status: 'revoked' as const,
                  revoked_at: t.revoked_at ?? new Date().toISOString(),
                }
              : t,
          ),
        );
        setIssuedToken((current) => (current?.tokenId === tokenId ? null : current));
      }
      await load();
    } catch (e) {
      if (stillSelected()) setError(errorMessage(e));
    } finally {
      setPendingRevokes((current) => {
        if (!current[key]) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  }

  async function onCreateInvite(e: React.FormEvent) {
    e.preventDefault();
    if (inviteSubmitting) return;
    const githubLogin = inviteLogin.trim();
    if (!githubLogin) return;
    setError(null);
    if (!closerScopeComplete) return;
    const writeProjectId = projectId;
    const stillSelected = () => liveAdminProjectRef.current === writeProjectId;
    // The next submission supersedes any earlier confirmation: nothing is
    // confirmed again until this POST succeeds.
    setInviteConfirmation(null);
    setInviteSubmitting(true);
    try {
      const body: {
        github_login: string;
        role: string;
        closer_scope?: { constraint_ids: string[]; surfaces: string[] };
      } = { github_login: githubLogin, role: inviteRole };
      if (inviteRole === 'delegated_closer') {
        body.closer_scope = {
          constraint_ids: inviteConstraintIdList,
          surfaces: inviteSurfaceList,
        };
      }
      await createProjectInvite(writeProjectId, body);
      inventoryReadRef.current += 1;
      if (stillSelected()) {
        // The POST is confirmed: name the login and role before the refresh
        // below, so a failed read cannot be mistaken for a failed create.
        setInviteConfirmation({ projectId: writeProjectId, login: githubLogin, role: inviteRole });
        // The invite is saved, so the form clears even when the refresh below
        // fails; the confirmation and RETRY keep the outcome unambiguous.
        setInviteLogin('');
        setInviteRole('worker');
        setInviteConstraintIds('');
        setInviteSurfaces('');
      }
      await load();
    } catch (e) {
      // The POST failed: keep the draft for a corrected retry and show no
      // success confirmation.
      if (stillSelected()) setError(errorMessage(e));
    } finally {
      setInviteSubmitting(false);
    }
  }

  async function onRevokeInvite(inviteId: string) {
    const key = `${projectId}:invite:${inviteId}`;
    if (pendingRevokes[key]) return;
    const writeProjectId = projectId;
    const stillSelected = () => liveAdminProjectRef.current === writeProjectId;
    setPendingRevokes((current) => ({ ...current, [key]: true }));
    setError(null);
    try {
      await revokeProjectInvite(writeProjectId, inviteId);
      inventoryReadRef.current += 1;
      if (stillSelected()) {
        setInvites((current) =>
          current.map((inv) =>
            inv.id === inviteId
              ? {
                  ...inv,
                  status: 'revoked' as const,
                  revoked_at: inv.revoked_at ?? new Date().toISOString(),
                }
              : inv,
          ),
        );
      }
      await load();
    } catch (e) {
      if (stillSelected()) setError(errorMessage(e));
    } finally {
      setPendingRevokes((current) => {
        if (!current[key]) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  }

  async function copyToken() {
    if (!issuedToken) return;
    await navigator.clipboard?.writeText(issuedToken.token);
  }

  return (
    <section>
      <div className="kicker">ADMIN / PROJECT / {projectId}</div>
      <h1>Project {projectId}</h1>
      <p>
        <Link className="switch" to="/admin" data-testid="back-to-admin">
          BACK TO ADMIN
        </Link>
      </p>
      <div style={{ marginTop: 8, marginBottom: 8 }}>
        <label className="mono" htmlFor="project-switcher-project">
          Project switcher
        </label>
        <div>
          <select
            id="project-switcher-project"
            data-testid="project-switcher"
            className="fi-input"
            value={projectId}
            disabled={projectListError !== null}
            aria-describedby={projectListError ? 'project-switcher-error' : undefined}
            onChange={(e) => {
              const value = e.target.value;
              if (value) void navigate(`/admin/projects/${encodeURIComponent(value)}`);
            }}
          >
            <option value="">Select a project…</option>
            {projects.map((p) => (
              <option key={p.project_id} value={p.project_id}>
                {p.name} ({p.role}) — {p.project_id}
              </option>
            ))}
          </select>
        </div>
        {projectListError ? (
          <p
            id="project-switcher-error"
            className="mono"
            role="alert"
            data-testid="project-switcher-error"
            style={{ marginTop: 8 }}
          >
            Project list unavailable: {projectListError}
            {!error && inviteConfirmation?.projectId !== projectId ? (
              <>
                {' '}
                <button
                  className="switch"
                  type="button"
                  onClick={() => void load()}
                  disabled={busy}
                  data-testid="project-switcher-retry"
                >
                  RETRY
                </button>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
      {viewerRole ? (
        <p className="mono">
          Your role: <RoleLabel role={viewerRole} />
          {viewer?.role === 'delegated_closer' ? (
            <span> · {closerScopeText(viewer, 'Scope unavailable')}</span>
          ) : null}
        </p>
      ) : null}
      {!isOwner && viewerRole ? (
        <div className="card" data-testid="owner-only-message">
          <div className="kicker">READ ONLY</div>
          <p>Owner role is required to manage members, tokens, and invites.</p>
        </div>
      ) : null}
      {error || showLoadRetry ? (
        <div className="card amber" data-testid="admin-project-error">
          <span>{error || 'Some project data could not be loaded.'}</span>{' '}
          {showLoadRetry ? (
            <>
              RETRY re-reads the members, tokens, invites, and project list.{' '}
              <button
                className="switch"
                type="button"
                onClick={() => void load()}
                disabled={busy}
                data-testid="admin-project-retry"
              >
                RETRY
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {busy ? <p className="mono">Loading…</p> : null}

      <div className="card" style={{ marginTop: 16 }}>
        <div className="kicker">MEMBERS</div>
        <div className="table-scroll">
          <table className="fi-table" data-testid="members-table" aria-label="Project members">
            <thead>
              <tr>
                <th>Principal</th>
                <th>GitHub login</th>
                <th>GitHub ID</th>
                <th>Role</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.principal_id}>
                  <td className="mono">{m.principal_id}</td>
                  <td className="mono">{m.github_login ?? '—'}</td>
                  <td className="mono">{m.github_user_id ?? '—'}</td>
                  <td>
                    <RoleLabel role={m.role} />
                  </td>
                  <td>
                    <StatusLabel status={m.status} />
                  </td>
                  <td>
                    {isOwner && m.status !== 'revoked' ? (
                      m.role === 'owner' && activeOwnerCount <= 1 ? (
                        <span
                          className="mono"
                          data-testid={`revoke-member-blocked-${m.principal_id}`}
                        >
                          Another owner required
                        </span>
                      ) : (
                        <button
                          className="switch"
                          type="button"
                          aria-label={`REVOKE member ${m.principal_id}`}
                          onClick={() => void onRevokeMember(m.principal_id)}
                          disabled={memberWritePending(m.principal_id)}
                          data-testid={`revoke-member-${m.principal_id}`}
                        >
                          REVOKE
                        </button>
                      )
                    ) : (
                      <span className="mono">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="kicker">TOKENS</div>
        {tokensError ? (
          <p className="mono" data-testid="tokens-owner-only">
            {tokensError}
          </p>
        ) : null}
        {issuedToken ? (
          <div className="card amber" data-testid="issued-token-panel" style={{ marginBottom: 12 }}>
            <div className="kicker">TOKEN ISSUED (SHOWN ONCE)</div>
            <p className="mono" data-testid="issued-token-recipient">
              For principal {issuedToken.principalId}
            </p>
            <p className="mono" data-testid="issued-token-value" style={{ wordBreak: 'break-all' }}>
              {issuedToken.token}
            </p>
            <p>
              <strong>{issuedToken.warning}</strong>
            </p>
            <button
              className="switch"
              type="button"
              onClick={() => void copyToken()}
              data-testid="copy-issued-token"
            >
              COPY TOKEN
            </button>{' '}
            <button
              className="switch"
              type="button"
              onClick={() => setIssuedToken(null)}
              data-testid="dismiss-issued-token"
            >
              DISMISS
            </button>
          </div>
        ) : null}
        {isOwner ? (
          <form onSubmit={(e) => void onIssueToken(e)} style={{ marginBottom: 12 }}>
            <label className="mono" htmlFor="issue-principal">
              Issue token for principal
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select
                id="issue-principal"
                className="fi-input"
                value={issuePrincipalId}
                onChange={(e) => setIssuePrincipalId(e.target.value)}
                disabled={issuingToken}
                data-testid="issue-token-principal"
              >
                <option value="">Select member…</option>
                {eligibleMembers.map((m) => (
                  <option key={m.principal_id} value={m.principal_id}>
                    {m.principal_id} ({m.github_login ?? m.github_user_id ?? 'unknown'})
                  </option>
                ))}
              </select>
              <button
                className="switch primary"
                type="submit"
                disabled={!selectedMemberEligible || issueBlocked}
                data-testid="issue-token-submit"
              >
                ISSUE TOKEN
              </button>
            </div>
          </form>
        ) : null}
        {!tokensError ? (
          <div className="table-scroll">
            <table className="fi-table" data-testid="tokens-table" aria-label="Project tokens">
              <thead>
                <tr>
                  <th>Token</th>
                  <th>Principal</th>
                  <th>Role</th>
                  <th>Issued by</th>
                  <th>Expires</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {tokens.map((t) => (
                  <tr key={t.id}>
                    <td className="mono">{t.id}</td>
                    <td className="mono">
                      {t.principal_id} {t.github_login ? `(${t.github_login})` : ''}
                    </td>
                    <td>
                      <RoleLabel role={t.principal_role} />
                    </td>
                    <td className="mono">{t.issued_by ?? '—'}</td>
                    <td className="mono">{t.expires_at}</td>
                    <td>
                      <StatusLabel status={t.status} />
                    </td>
                    <td>
                      {isOwner && t.status === 'active' ? (
                        <button
                          className="switch"
                          type="button"
                          aria-label={`REVOKE token ${t.id}`}
                          onClick={() => void onRevokeToken(t.id)}
                          disabled={isRevokePending('token', t.id)}
                          data-testid={`revoke-token-${t.id}`}
                        >
                          REVOKE
                        </button>
                      ) : (
                        <span className="mono">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="kicker">INVITES</div>
        {inviteConfirmation && inviteConfirmation.projectId === projectId ? (
          <div
            className="card"
            data-testid="invite-create-confirmation"
            role="status"
            style={{ marginBottom: 12 }}
          >
            <div className="kicker">INVITE CREATED</div>
            <p>
              Invite created for <span className="mono">{inviteConfirmation.login}</span> as{' '}
              <RoleLabel role={inviteConfirmation.role} /> in project{' '}
              <span className="mono">{inviteConfirmation.projectId}</span>.
            </p>
            {inventoryRefreshFailed ? (
              <>
                <p className="mono">
                  The project lists could not be refreshed after this create. RETRY REFRESH re-reads
                  them; the invite is not posted again.
                </p>
                <button
                  className="switch"
                  type="button"
                  onClick={() => void load()}
                  disabled={busy}
                  data-testid="invite-refresh-retry"
                >
                  RETRY REFRESH
                </button>
              </>
            ) : null}
          </div>
        ) : null}
        {invitesError ? (
          <p className="mono" data-testid="invites-owner-only">
            {invitesError}
          </p>
        ) : null}
        {isOwner ? (
          <form onSubmit={(e) => void onCreateInvite(e)} style={{ marginBottom: 12 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <div>
                <label className="mono" htmlFor="invite-login">
                  Invite by GitHub username
                </label>
                <div>
                  <input
                    id="invite-login"
                    className="fi-input"
                    value={inviteLogin}
                    onChange={(e) => setInviteLogin(e.target.value)}
                    placeholder="github-username"
                    data-testid="invite-login"
                    disabled={inviteSubmitting}
                  />
                </div>
              </div>
              <div>
                <label className="mono" htmlFor="invite-role">
                  Invite role
                </label>
                <div>
                  <select
                    id="invite-role"
                    className="fi-input"
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value)}
                    data-testid="invite-role"
                    disabled={inviteSubmitting}
                  >
                    <option value="worker">worker</option>
                    <option value="delegated_closer">delegated_closer</option>
                    <option value="owner">owner</option>
                  </select>
                </div>
              </div>
              <button
                className="switch primary"
                type="submit"
                disabled={inviteSubmitting || !inviteLogin.trim() || !closerScopeComplete}
                data-testid="invite-submit"
              >
                CREATE INVITE
              </button>
            </div>
            {inviteRole === 'delegated_closer' ? (
              <>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                  <div>
                    <label className="mono" htmlFor="invite-closer-constraint-ids">
                      Closer constraint IDs (comma-separated)
                    </label>
                    <div>
                      <input
                        id="invite-closer-constraint-ids"
                        className="fi-input"
                        value={inviteConstraintIds}
                        onChange={(e) => setInviteConstraintIds(e.target.value)}
                        placeholder="C-UX-ANTI-SLOP, C-UX-EVIDENCE-SCARCITY"
                        data-testid="invite-closer-constraint-ids"
                        disabled={inviteSubmitting}
                        required
                        aria-describedby={
                          !closerScopeComplete ? 'invite-closer-scope-hint' : undefined
                        }
                      />
                    </div>
                  </div>
                  <div>
                    <label className="mono" htmlFor="invite-closer-surfaces">
                      Closer surfaces (comma-separated)
                    </label>
                    <div>
                      <input
                        id="invite-closer-surfaces"
                        className="fi-input"
                        value={inviteSurfaces}
                        onChange={(e) => setInviteSurfaces(e.target.value)}
                        placeholder="owner_review"
                        data-testid="invite-closer-surfaces"
                        disabled={inviteSubmitting}
                        required
                        aria-describedby={
                          !closerScopeComplete ? 'invite-closer-scope-hint' : undefined
                        }
                      />
                    </div>
                  </div>
                </div>
                {!closerScopeComplete ? (
                  <p
                    className="mono"
                    id="invite-closer-scope-hint"
                    data-testid="invite-closer-scope-hint"
                  >
                    Both constraint IDs and surfaces are required for a Delegated Closer.
                  </p>
                ) : null}
              </>
            ) : null}
          </form>
        ) : null}
        {!invitesError ? (
          <div className="table-scroll">
            <table className="fi-table" data-testid="invites-table" aria-label="Project invites">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>GitHub login</th>
                  <th>GitHub ID</th>
                  <th>Role</th>
                  <th>Closer scope</th>
                  <th>Status</th>
                  <th>Expires</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {invites.map((inv) => (
                  <tr key={inv.id}>
                    <td className="mono">{inv.id}</td>
                    <td className="mono">{inv.github_login}</td>
                    <td className="mono">{inv.github_user_id}</td>
                    <td>
                      <RoleLabel role={inv.role} />
                    </td>
                    <td className="mono">{closerScopeText(inv)}</td>
                    <td>
                      <StatusLabel status={inv.status} />
                    </td>
                    <td className="mono">{inv.expires_at}</td>
                    <td>
                      {isOwner && inv.status === 'pending' ? (
                        <button
                          className="switch"
                          type="button"
                          aria-label={`REVOKE invite ${inv.id} (${inv.github_login})`}
                          onClick={() => void onRevokeInvite(inv.id)}
                          disabled={isRevokePending('invite', inv.id)}
                          data-testid={`revoke-invite-${inv.id}`}
                        >
                          REVOKE
                        </button>
                      ) : (
                        <span className="mono">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </section>
  );
}
