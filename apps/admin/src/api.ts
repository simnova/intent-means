export type PersonaKey = 'engineer' | 'closer' | 'owner';

export type Bootstrap = {
  enabled: boolean;
  project_id: string;
  personas: Record<PersonaKey, { role: string; display_name: string; token: string }>;
};

export type ConsoleState = {
  project: { id: string; name: string };
  viewer: { principal_id: string; role: string };
  intent: {
    purpose: string;
    constraints: Array<{ id: string; invariant: string }>;
  };
  locked_constraints: Array<{ id: string; invariant: string }>;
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
      automated_runs: Array<{ summary: string | null; persona: { display_name: string } | null }>;
      human_verdict: { summary: string | null } | null;
    }>;
  }>;
  receipts: Array<{
    id: string;
    summary: string | null;
    head_sha: string | null;
    actor_id: string;
  }>;
};

async function parse(response: Response): Promise<unknown> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'message' in body
        ? String((body as { message: unknown }).message)
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
}

export async function fetchBootstrap(): Promise<Bootstrap | null> {
  const response = await fetch('/api/dev/bootstrap');
  if (response.status === 404) {
    return null;
  }
  return (await parse(response)) as Bootstrap;
}

export async function fetchSession(): Promise<{
  authenticated: boolean;
  dogfood: boolean;
  oauth_configured: boolean;
  user?: { login: string };
}> {
  return (await parse(await fetch('/api/ui/session'))) as {
    authenticated: boolean;
    dogfood: boolean;
    oauth_configured: boolean;
    user?: { login: string };
  };
}

export async function fetchConsole(token: string): Promise<ConsoleState> {
  return (await parse(
    await fetch('/v1/get_console_state', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    }),
  )) as ConsoleState;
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
