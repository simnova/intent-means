export type PersonaKey = 'engineer' | 'closer' | 'owner';

export type Bootstrap = {
  enabled: boolean;
  project_id: string;
  seed_key?: string;
  seed_version?: number;
  personas: Record<PersonaKey, { role: string; display_name: string; token: string }>;
  self_model?: {
    project_id: string;
    repo_full_name: string;
    seed_key: string;
    closer?: { role: string; display_name: string; token: string };
    owner: { role: string; display_name: string; token: string };
    engineer: { role: string; display_name: string; token: string };
  };
};

export type BoundedContextView = {
  context_key: string;
  name: string;
  purpose: string;
  watch_paths: string[];
  owned_concepts: string[];
  upstream_contexts: string[];
  downstream_contexts: string[];
  status: string;
};

export type GlossaryTermView = {
  term_key: string;
  canonical_term: string;
  definition: string;
  bounded_context_key: string | null;
  forbidden_aliases: string[];
  examples: string[];
  status: string;
};

export type ConsoleState = {
  project: { id: string; name: string; intent_version?: number };
  viewer: {
    principal_id: string;
    role: string;
    closer_scope: { constraint_ids: string[]; surfaces: string[] } | null;
  };
  intent: {
    purpose: string;
    end_state?: string;
    constraints: Array<{ id: string; invariant: string; blocks_merge?: boolean }>;
    outcomes?: Array<{
      id: string;
      observable: string;
      proof?: string;
      status?: string;
      parent_outcome_id?: string;
      watch_paths?: unknown[];
    }>;
    forbidden?: string[];
    unlocked?: string[];
  };
  locked_constraints: Array<{ id: string; invariant: string }>;
  // Console profile: each surface names the evidence kinds select_winner accepts.
  profile?: {
    surfaces?: Array<{ id: string; accepted_kinds?: string[]; metrics_schema?: string[] }>;
  };
  bounded_contexts?: BoundedContextView[];
  ubiquitous_language?: GlossaryTermView[];
  personas: Array<{
    principal_id: string;
    display_name: string;
    harness: string;
    personality: string | null;
    automated: boolean;
    capabilities: string[];
  }>;
  pull_requests: Array<{
    pr_number: number;
    head_sha: string;
    head_sha_short: string | null;
    head_branch: string;
    github_repo_id: number;
    repo_full_name: string;
    // True while the touched list may still change.
    evaluation_pending: boolean;
    evaluation_error?: { message: string; attempts: number } | null;
    amber: boolean;
    cleared: boolean;
    human_verdict_attached: boolean;
    path_group_limit: number;
    path_groups: Array<{ group: string; paths: string[]; over_limit: boolean }>;
    triggered_constraints: Array<{
      id: string;
      invariant: string;
      touched: boolean;
      surface: string | null;
      requires_review_surface: string | null;
      accepted_kinds: string[];
      watch_paths: unknown[];
      definition_sha256: string;
    }>;
    changed_files: string[];
    blast_radius?: {
      crossed_context_count: number;
      crossed_bounded_contexts: Array<{
        context_key: string;
        name: string;
        matched_paths: string[];
      }>;
      co_change_warnings?: Array<{
        pair_id: string;
        label: string;
        touched_paths: string[];
        missing_counterparts: string[];
        parity_test_paths: string[];
        rationale: string;
      }>;
    };
  }>;
  decisions: Array<{
    id: string;
    version: number;
    status: string;
    surface?: string;
    question: string;
    proof_attached: boolean;
    settle_unlocked: boolean;
    // The one contender settlement may name, and the SHA its human proof covers.
    settleable_contender_id: string | null;
    verified_head_sha: string | null;
    verdict?: {
      winner_id?: string;
      rationale?: string;
      head_sha?: string | null;
      review_surface?: string | null;
      environment_tier?: string | null;
    } | null;
    current_head_sha: string | null;
    constraint_ids: string[];
    contenders: Array<{
      id: string;
      label: string;
      proof_attached: boolean;
      current_head_sha: string | null;
      automated_runs: Array<{
        id: string;
        result: string;
        summary: string | null;
        review_surface?: string | null;
        environment_tier?: string | null;
        persona: { display_name: string } | null;
      }>;
      human_verdict: {
        result: string;
        head_sha: string | null;
        summary: string | null;
        review_surface?: string | null;
        environment_tier?: string | null;
      } | null;
    }>;
  }>;
  settled_decisions?: Array<{
    id: string;
    original_question?: string;
    settled_choice?: string;
    settled_by?: string;
  }>;
  receipts: Array<{
    id: string;
    target_type: string;
    target_id: string;
    definition_sha256: string | null;
    github_repo_id: number | null;
    result: string;
    summary: string | null;
    review_surface?: string | null;
    environment_tier?: string | null;
    head_sha: string | null;
    actor_id: string;
  }>;
};

const MAX_ERROR_TEXT = 200;

/** The body as JSON, or undefined when it is empty or not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isJsonContentType(response: Response): boolean {
  const media =
    (response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return (
    media === 'application/json' || (media.startsWith('application/') && media.endsWith('+json'))
  );
}

/** A short plain-text error is worth showing; an HTML error page is not. */
function plainErrorText(response: Response, text: string): string {
  const isHtml = /html/i.test(response.headers.get('content-type') ?? '') || text.startsWith('<');
  return isHtml || text.length > MAX_ERROR_TEXT ? '' : text;
}

/** A JSON error message is safe to show only when it is bounded plain text. */
function jsonErrorMessage(body: unknown): string {
  if (!body || typeof body !== 'object' || !('message' in body)) return '';
  const raw = (body as { message: unknown }).message;
  if (typeof raw !== 'string') return '';
  const message = raw.trim();
  if (!message || message.length > MAX_ERROR_TEXT || message.startsWith('<')) return '';
  return message;
}

async function parse(response: Response): Promise<unknown> {
  const text = (await response.text().catch(() => '')).trim();
  const body = parseJson(text);
  if (!response.ok) {
    const message = jsonErrorMessage(body);
    const plain =
      body === undefined && !isJsonContentType(response) ? plainErrorText(response, text) : '';
    throw new Error(message || plain || `HTTP ${response.status}`);
  }
  return body === undefined ? {} : body;
}

let bootstrapPromise: Promise<Bootstrap | null> | undefined;

export function resetBootstrapCache(): void {
  bootstrapPromise = undefined;
}

export async function fetchBootstrap(): Promise<Bootstrap | null> {
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      const response = await fetch('/api/dev/bootstrap');
      if (response.status === 404) {
        return null;
      }
      return (await parse(response)) as Bootstrap;
    })().catch((error: unknown) => {
      bootstrapPromise = undefined;
      throw error;
    });
  }
  return bootstrapPromise;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSession(value: unknown): value is {
  authenticated: boolean;
  dogfood: boolean;
  oauth_configured: boolean;
  user?: { login: string; github_user_id: number };
} {
  if (!isRecord(value)) return false;
  return (
    typeof value.authenticated === 'boolean' &&
    typeof value.dogfood === 'boolean' &&
    typeof value.oauth_configured === 'boolean' &&
    (!('user' in value) ||
      (isRecord(value.user) &&
        isNonBlankString(value.user.login) &&
        Number.isFinite(value.user.github_user_id)))
  );
}

export async function fetchSession(): Promise<{
  authenticated: boolean;
  dogfood: boolean;
  oauth_configured: boolean;
  user?: { login: string; github_user_id: number };
}> {
  const value = await parse(await fetch('/api/ui/session'));
  if (!isSession(value)) {
    throw new Error('Invalid session response');
  }
  return value;
}

function isConsoleState(value: unknown): value is ConsoleState {
  if (!isRecord(value)) return false;
  return isRecord(value.project) && isNonBlankString(value.project.id) && isRecord(value.intent);
}

export async function fetchConsole(token: string): Promise<ConsoleState> {
  const value = await parse(
    await fetch('/v1/get_console_state', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    }),
  );
  if (!isConsoleState(value)) {
    throw new Error('Invalid console response');
  }
  return value;
}

export async function callTool(token: string, name: string, body: unknown): Promise<unknown> {
  return parse(
    await fetch(`/v1/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body ?? {}),
    }),
  );
}

export type AdminProject = { project_id: string; name: string; role: string };
export type PendingInvite = {
  id: string;
  project_id: string;
  project_name: string;
  github_login: string;
  github_user_id: number;
  role: string;
  closer_scope: AdminInvite['closer_scope'];
  invited_by: string;
  created_at: string;
  expires_at: string;
};
export type AdminMember = {
  principal_id: string;
  project_id: string;
  role: string;
  github_user_id: number | null;
  github_login: string | null;
  frozen_at: string | null;
  revoked_at: string | null;
  status: 'active' | 'revoked' | 'frozen';
};
export type AdminToken = {
  id: string;
  project_id: string;
  principal_id: string;
  principal_role: string;
  github_login: string | null;
  github_user_id: number | null;
  issued_by: string | null;
  expires_at: string;
  revoked_at: string | null;
  status: 'active' | 'revoked' | 'expired';
};
export type AdminInvite = {
  id: string;
  project_id: string;
  github_login: string;
  github_user_id: number;
  role: string;
  closer_scope: { constraint_ids: string[]; surfaces: string[] } | null;
  invited_by: string;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  accepted_principal_id: string | null;
  revoked_at: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
};

async function adminRequest<T>(path: string, init?: RequestInit): Promise<T> {
  return (await parse(
    await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    }),
  )) as T;
}

function isAdminProject(value: unknown): value is AdminProject {
  if (!isRecord(value)) return false;
  return isNonBlankString(value.project_id);
}

function isPendingInvite(value: unknown): value is PendingInvite {
  if (!isRecord(value)) return false;
  return isNonBlankString(value.id) && isNonBlankString(value.project_id);
}

function isAdminProjectsResponse(
  value: unknown,
): value is { projects: AdminProject[]; pending_invites: PendingInvite[] } {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.projects) &&
    value.projects.every(isAdminProject) &&
    Array.isArray(value.pending_invites) &&
    value.pending_invites.every(isPendingInvite)
  );
}

export async function fetchAdminProjects(): Promise<{
  projects: AdminProject[];
  pending_invites: PendingInvite[];
}> {
  const value = await adminRequest<unknown>('/api/ui/admin/projects');
  if (!isAdminProjectsResponse(value)) {
    throw new Error('Invalid admin projects response');
  }
  return value;
}

async function fetchProjectInventory<T>(
  projectId: string,
  key: 'members' | 'tokens' | 'invites',
): Promise<T> {
  const value = await adminRequest<unknown>(
    `/api/ui/admin/projects/${encodeURIComponent(projectId)}/${key}`,
  );
  const rows = isRecord(value) && value.project_id === projectId ? value[key] : undefined;
  if (!Array.isArray(rows) || !rows.every((row) => isRecord(row) && row.project_id === projectId)) {
    throw new Error('Invalid project inventory response');
  }
  return value as T;
}

export async function fetchProjectMembers(projectId: string): Promise<{
  project_id: string;
  viewer_role: string;
  viewer_closer_scope?: AdminInvite['closer_scope'];
  members: AdminMember[];
}> {
  return fetchProjectInventory(projectId, 'members');
}

export async function fetchProjectTokens(projectId: string): Promise<{
  project_id: string;
  viewer_role: string;
  tokens: AdminToken[];
}> {
  return fetchProjectInventory(projectId, 'tokens');
}

export async function fetchProjectInvites(projectId: string): Promise<{
  project_id: string;
  invites: AdminInvite[];
}> {
  return fetchProjectInventory(projectId, 'invites');
}

const UNUSABLE_TOKEN_ISSUANCE_MESSAGE =
  'Token issuance returned an unusable response. Check token inventory before issuing again.';

export async function issueProjectToken(
  projectId: string,
  principalId: string,
): Promise<{ token: string; token_record: AdminToken; warning: string }> {
  const body = await adminRequest<unknown>(
    `/api/ui/admin/projects/${encodeURIComponent(projectId)}/tokens`,
    {
      method: 'POST',
      body: JSON.stringify({ principal_id: principalId }),
    },
  );
  if (!isRecord(body) || !isNonBlankString(body.token)) {
    throw new Error(UNUSABLE_TOKEN_ISSUANCE_MESSAGE);
  }
  return {
    token: body.token,
    token_record: body.token_record as AdminToken,
    warning: isNonBlankString(body.warning)
      ? body.warning
      : 'This token is shown once. Save it securely now.',
  };
}

export async function revokeProjectToken(projectId: string, tokenId: string): Promise<unknown> {
  return adminRequest(
    `/api/ui/admin/projects/${encodeURIComponent(projectId)}/tokens/${encodeURIComponent(tokenId)}`,
    { method: 'DELETE' },
  );
}

export async function revokeProjectMember(
  projectId: string,
  principalId: string,
): Promise<unknown> {
  return adminRequest(
    `/api/ui/admin/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(principalId)}`,
    { method: 'DELETE' },
  );
}

export async function createProjectInvite(
  projectId: string,
  body: {
    github_login: string;
    role: string;
    closer_scope?: { constraint_ids: string[]; surfaces: string[] };
  },
): Promise<{ invite: AdminInvite }> {
  return adminRequest(`/api/ui/admin/projects/${encodeURIComponent(projectId)}/invites`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function revokeProjectInvite(projectId: string, inviteId: string): Promise<unknown> {
  return adminRequest(
    `/api/ui/admin/projects/${encodeURIComponent(projectId)}/invites/${encodeURIComponent(inviteId)}`,
    { method: 'DELETE' },
  );
}

export async function acceptAdminInvite(inviteId: string): Promise<unknown> {
  return adminRequest(`/api/ui/admin/invites/${encodeURIComponent(inviteId)}/accept`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function declineAdminInvite(inviteId: string): Promise<unknown> {
  return adminRequest(`/api/ui/admin/invites/${encodeURIComponent(inviteId)}/decline`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function signOut(): Promise<void> {
  await parse(await fetch('/api/ui/session', { method: 'DELETE', credentials: 'same-origin' }));
}

export async function fetchMemberConsole(projectId: string): Promise<ConsoleState> {
  const value = await adminRequest<unknown>(
    `/api/ui/admin/projects/${encodeURIComponent(projectId)}/console`,
  );
  if (!isConsoleState(value) || value.project.id !== projectId) {
    throw new Error('Invalid console response');
  }
  return value;
}
