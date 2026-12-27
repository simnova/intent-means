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
