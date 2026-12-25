import type { SqlClient } from '@intentmeans/db';
import { IntentMeansError } from '@intentmeans/kernel';
import type { AuthPrincipal } from './auth.js';
import { asJson, asString, asStringOrNull } from './json.js';

export type AgentPersona = {
  agent_id: string;
  display_name: string;
  harness: string;
  model: string | null;
  personality: string | null;
  capabilities: string[];
};

export type PublicPersona = AgentPersona & {
  principal_id: string;
  role: string;
  automated: boolean;
};

const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function asObject(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  return input as Record<string, unknown>;
}

function optionalTrimmed(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (typeof value !== 'string') {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > max) {
    throw new IntentMeansError('VALIDATION_ERROR', `${field} is too long`);
  }
  return trimmed;
}

function parseAgentPersona(input: unknown): AgentPersona | null {
  const raw = asObject(input);
  if (!raw) {
    return null;
  }
  const agentId = optionalTrimmed(raw.agent_id, 'agent_id', 64);
  if (!agentId) {
    return null;
  }
  if (!AGENT_ID.test(agentId)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'agent_id is invalid');
  }
  const displayName = optionalTrimmed(raw.display_name, 'display_name', 80) ?? agentId;
  const harness = optionalTrimmed(raw.harness, 'harness', 40) ?? 'unknown';
  const model = optionalTrimmed(raw.model, 'model', 80);
  const personality = optionalTrimmed(raw.personality, 'personality', 280);
  let capabilities: string[] = [];
  if (raw.capabilities !== undefined && raw.capabilities !== null) {
    if (
      !Array.isArray(raw.capabilities) ||
      raw.capabilities.some((entry) => typeof entry !== 'string')
    ) {
      throw new IntentMeansError('VALIDATION_ERROR', 'capabilities must be a string array');
    }
    capabilities = (raw.capabilities as string[])
      .map((entry) => entry.trim())
      .filter(Boolean)
      .slice(0, 16);
  }
  return {
    agent_id: agentId,
    display_name: displayName,
    harness,
    model,
    personality,
    capabilities,
  };
}

export function personaFromUnknown(input: unknown): AgentPersona | null {
  const raw = asObject(input);
  if (!raw) {
    return null;
  }
  if (raw.agent_persona !== undefined) {
    return parseAgentPersona(raw.agent_persona);
  }
  if (raw.intentmeans !== undefined) {
    return parseAgentPersona(raw.intentmeans);
  }
  if (typeof raw.agent_id === 'string') {
    return parseAgentPersona(raw);
  }
  const clientInfo = asObject(raw.clientInfo);
  if (clientInfo && typeof clientInfo.name === 'string') {
    const harness = clientInfo.name.trim().slice(0, 40) || 'unknown';
    const agentId = harness
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .slice(0, 64);
    if (!AGENT_ID.test(agentId)) {
      return null;
    }
    return {
      agent_id: agentId,
      display_name: harness,
      harness,
      model: optionalTrimmed(clientInfo.version, 'model', 80),
      personality: null,
      capabilities: [],
    };
  }
  return null;
}

export async function applyAgentPersona(
  db: SqlClient,
  principal: AuthPrincipal,
  persona: AgentPersona,
): Promise<PublicPersona> {
  if (principal.role !== 'worker' && principal.role !== 'owner') {
    throw new IntentMeansError('FORBIDDEN_ROLE', 'Only workers may register an agent persona');
  }
  await db.query(
    `UPDATE principals
     SET agent_id = $3,
         display_name = $4,
         harness = $5,
         model = $6,
         personality = $7,
         capabilities = $8::jsonb
     WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL`,
    [
      principal.projectId,
      principal.principalId,
      persona.agent_id,
      persona.display_name,
      persona.harness,
      persona.model,
      persona.personality,
      JSON.stringify(persona.capabilities),
    ],
  );
  return {
    ...persona,
    principal_id: principal.principalId,
    role: principal.role,
    automated: principal.role === 'worker',
  };
}

export function publicPersonaFromRow(row: Record<string, unknown>): PublicPersona | null {
  const agentId = asStringOrNull(row.agent_id);
  const displayName = asStringOrNull(row.display_name);
  if (!agentId && !displayName) {
    return null;
  }
  const capabilities = Array.isArray(row.capabilities)
    ? (row.capabilities as unknown[]).filter((entry): entry is string => typeof entry === 'string')
    : typeof row.capabilities === 'string'
      ? asJson<string[]>(row.capabilities)
      : [];
  const role = asString(row.role);
  return {
    principal_id: asString(row.id ?? row.principal_id),
    role,
    agent_id: agentId ?? asString(row.id ?? row.principal_id),
    display_name: displayName ?? agentId ?? asString(row.id ?? row.principal_id),
    harness: asStringOrNull(row.harness) ?? (role === 'worker' ? 'unknown' : 'human'),
    model: asStringOrNull(row.model),
    personality: asStringOrNull(row.personality),
    capabilities,
    automated: role === 'worker',
  };
}

export async function loadProjectPersonas(
  db: SqlClient,
  projectId: string,
): Promise<PublicPersona[]> {
  const rows = await db.query(
    `SELECT id, role, agent_id, display_name, harness, model, personality, capabilities
     FROM principals
     WHERE project_id = $1 AND revoked_at IS NULL
     ORDER BY id ASC`,
    [projectId],
  );
  return rows
    .map((row) => publicPersonaFromRow(row))
    .filter((persona): persona is PublicPersona => persona !== null);
}

export async function registerAgentPersona(
  db: SqlClient,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  const persona = parseAgentPersona(bodyUnknown) ?? personaFromUnknown(bodyUnknown);
  if (!persona) {
    throw new IntentMeansError('VALIDATION_ERROR', 'agent_id is required');
  }
  return { persona: await applyAgentPersona(db, principal, persona) };
}

export async function listAgentPersonas(db: SqlClient, principal: AuthPrincipal): Promise<unknown> {
  return { personas: await loadProjectPersonas(db, principal.projectId) };
}
