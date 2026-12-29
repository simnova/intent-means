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
  project: { id: string; name: string };
  viewer: { principal_id: string; role: string };
  intent: {
    purpose: string;
    end_state?: string;
    constraints: Array<{ id: string; invariant: string; blocks_merge?: boolean }>;
    outcomes?: Array<{ id: string; observable: string }>;
    forbidden?: string[];
    unlocked?: string[];
  };
  locked_constraints: Array<{ id: string; invariant: string }>;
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
    amber: boolean;
    cleared: boolean;
    path_group_limit: number;
    path_groups: Array<{ group: string; paths: string[]; over_limit: boolean }>;
    triggered_constraints: Array<{ id: string; invariant: string; touched: boolean }>;
    changed_files: string[];
    blast_radius?: {
      crossed_context_count: number;
      crossed_bounded_contexts: Array<{
        context_key: string;
        name: string;
        matched_paths: string[];
      }>;
    };
  }>;
  decisions: Array<{
    id: string;
    version: number;
    status: string;
    question: string;
    proof_attached: boolean;
    settle_unlocked: boolean;
    current_head_sha: string | null;
    constraint_ids: string[];
    contenders: Array<{
      id: string;
      label: string;
      proof_attached: boolean;
      automated_runs: Array<{
        summary: string | null;
        review_surface?: string | null;
        environment_tier?: string | null;
        persona: { display_name: string } | null;
      }>;
      human_verdict: {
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
    summary: string | null;
    review_surface?: string | null;
    environment_tier?: string | null;
    head_sha: string | null;
    actor_id: string;
  }>;
};

export async function parseApiResponse(response: Response): Promise<unknown> {
  let text: string | null = null;
  if (typeof response.text === 'function') {
    try {
      const raw: unknown = await response.text();
      text = typeof raw === 'string' ? raw : '';
    } catch {
      text = null;
    }
  }

  let body: unknown = {};
  let parsedJson = false;
  if (text !== null) {
    const trimmed = text.trim();
    if (trimmed) {
      try {
        body = JSON.parse(trimmed) as unknown;
        parsedJson = true;
      } catch {
        body = {};
      }
    }
  } else if (typeof response.json === 'function') {
    try {
      body = await response.json();
      parsedJson = true;
    } catch {
      body = {};
    }
  }

  if (!response.ok) {
    const trimmedText = text?.trim() ?? '';
    const jsonMessage =
      body && typeof body === 'object' && 'message' in body
        ? String((body as { message: unknown }).message).trim()
        : '';
    const message = jsonMessage || (!parsedJson ? trimmedText : '') || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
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
      return (await parseApiResponse(response)) as Bootstrap;
    })().catch((error: unknown) => {
      bootstrapPromise = undefined;
      throw error;
    });
  }
  return bootstrapPromise;
}

export async function fetchSession(): Promise<{
  authenticated: boolean;
  dogfood: boolean;
  oauth_configured: boolean;
  user?: { login: string; github_user_id: number };
}> {
  return (await parseApiResponse(await fetch('/api/ui/session'))) as {
    authenticated: boolean;
    dogfood: boolean;
    oauth_configured: boolean;
    user?: { login: string; github_user_id: number };
  };
}

export async function fetchConsole(token: string): Promise<ConsoleState> {
  return (await parseApiResponse(
    await fetch('/v1/get_console_state', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    }),
  )) as ConsoleState;
}

export async function callTool(token: string, name: string, body: unknown): Promise<unknown> {
  return parseApiResponse(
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
  return (await parseApiResponse(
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

export async function fetchAdminProjects(): Promise<{
  projects: AdminProject[];
  pending_invites: PendingInvite[];
}> {
  return adminRequest('/api/ui/admin/projects');
}

export async function fetchProjectMembers(projectId: string): Promise<{
  project_id: string;
  viewer_role: string;
  members: AdminMember[];
}> {
  return adminRequest(`/api/ui/admin/projects/${encodeURIComponent(projectId)}/members`);
}

export async function fetchProjectTokens(projectId: string): Promise<{
  project_id: string;
  viewer_role: string;
  tokens: AdminToken[];
}> {
  return adminRequest(`/api/ui/admin/projects/${encodeURIComponent(projectId)}/tokens`);
}

export async function fetchProjectInvites(projectId: string): Promise<{
  project_id: string;
  invites: AdminInvite[];
}> {
  return adminRequest(`/api/ui/admin/projects/${encodeURIComponent(projectId)}/invites`);
}

export async function issueProjectToken(
  projectId: string,
  principalId: string,
): Promise<{ token: string; token_record: AdminToken; warning: string }> {
  return adminRequest(`/api/ui/admin/projects/${encodeURIComponent(projectId)}/tokens`, {
    method: 'POST',
    body: JSON.stringify({ principal_id: principalId }),
  });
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
  await parseApiResponse(
    await fetch('/api/ui/session', { method: 'DELETE', credentials: 'same-origin' }),
  );
}
