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

type PersonaProvenance = 'explicit' | 'clientInfo';

/**
 * Provenance is internal bookkeeping: tool dispatch re-runs personaFromUnknown
 * on MCP-injected agent_persona values, so a clientInfo-derived persona must
 * still be recognisable when applyAgentPersona sees it. The marker is
 * non-enumerable so it never leaks into API responses or persona equality.
 */
const PROVENANCE_KEY = 'intentmeansPersonaProvenance';

function withProvenance(persona: AgentPersona, provenance: PersonaProvenance): AgentPersona {
  Object.defineProperty(persona, PROVENANCE_KEY, {
    value: provenance,
    enumerable: false,
    configurable: true,
  });
  return persona;
}

function provenanceOf(persona: AgentPersona): PersonaProvenance {
  const value = (persona as unknown as Record<string, unknown>)[PROVENANCE_KEY];
  return value === 'clientInfo' ? 'clientInfo' : 'explicit';
}

function provenanceFromRaw(raw: Record<string, unknown>): PersonaProvenance {
  return raw[PROVENANCE_KEY] === 'clientInfo' ? 'clientInfo' : 'explicit';
}

function isUniqueAgentIdError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /principals_active_agent_id|duplicate key|unique constraint/i.test(message);
}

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
  return withProvenance(
    {
      agent_id: agentId,
      display_name: displayName,
      harness,
      model,
      personality,
      capabilities,
    },
    provenanceFromRaw(raw),
  );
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
    return withProvenance(
      {
        agent_id: agentId,
        display_name: harness,
        harness,
        // clientInfo.version is the MCP client's version, not a model name.
        model: null,
        personality: null,
        capabilities: [],
      },
      'clientInfo',
    );
  }
  return null;
}

async function findAgentIdConflict(
  db: SqlClient,
  principal: AuthPrincipal,
  agentId: string,
): Promise<string | null> {
  const rows = await db.query(
    `SELECT id FROM principals
     WHERE project_id = $1 AND agent_id = $2 AND revoked_at IS NULL AND id <> $3`,
    [principal.projectId, agentId, principal.principalId],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  return row ? asString(row.id) : null;
}

function currentPublicPersona(
  row: Record<string, unknown> | undefined,
  principal: AuthPrincipal,
  fallback: AgentPersona,
): PublicPersona {
  if (row) {
    const fromRow = publicPersonaFromRow(row);
    if (fromRow) {
      return fromRow;
    }
    const agentId = asStringOrNull(row.agent_id) ?? principal.principalId;
    const capabilities = Array.isArray(row.capabilities)
      ? (row.capabilities as unknown[]).filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : typeof row.capabilities === 'string'
        ? asJson<string[]>(row.capabilities)
        : [];
    return {
      principal_id: principal.principalId,
      role: principal.role,
      agent_id: agentId,
      display_name: asStringOrNull(row.display_name) ?? agentId,
      harness: asStringOrNull(row.harness) ?? (principal.role === 'worker' ? 'unknown' : 'human'),
      model: asStringOrNull(row.model),
      personality: asStringOrNull(row.personality),
      capabilities,
      automated: principal.role === 'worker',
    };
  }
  return {
    ...fallback,
    principal_id: principal.principalId,
    role: principal.role,
    automated: principal.role === 'worker',
  };
}

export async function applyAgentPersona(
  db: SqlClient,
  principal: AuthPrincipal,
  persona: AgentPersona,
): Promise<PublicPersona> {
  if (principal.role !== 'worker' && principal.role !== 'owner') {
    throw new IntentMeansError('FORBIDDEN_ROLE', 'Only workers may register an agent persona');
  }
  const provenance = provenanceOf(persona);
  const currentRows = await db.query(
    `SELECT id, role, agent_id, display_name, harness, model, personality, capabilities
     FROM principals WHERE project_id = $1 AND id = $2 AND revoked_at IS NULL`,
    [principal.projectId, principal.principalId],
  );
  const currentRow = currentRows[0] as Record<string, unknown> | undefined;
  const currentAgentId = currentRow ? asStringOrNull(currentRow.agent_id) : null;

  if (provenance === 'clientInfo') {
    // A clientInfo-derived persona may only fill in a worker that has no
    // agent_id yet. It never renames an owner or a registered persona, and a
    // collision with another principal skips the write instead of failing
    // the tool call.
    if (principal.role !== 'worker' || currentAgentId) {
      return currentPublicPersona(currentRow, principal, persona);
    }
    if (await findAgentIdConflict(db, principal, persona.agent_id)) {
      return currentPublicPersona(currentRow, principal, persona);
    }
  } else {
    const conflictId = await findAgentIdConflict(db, principal, persona.agent_id);
    if (conflictId) {
      throw new IntentMeansError(
        'VALIDATION_ERROR',
        `agent_id "${persona.agent_id}" is already in use by principal ${conflictId}`,
      );
    }
  }
  try {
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
  } catch (error) {
    if (!isUniqueAgentIdError(error)) {
      throw error;
    }
    if (provenance === 'clientInfo') {
      return currentPublicPersona(currentRow, principal, persona);
    }
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      `agent_id "${persona.agent_id}" is already in use by another principal`,
    );
  }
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
