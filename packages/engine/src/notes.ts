import type { SqlClient } from '@intentmeans/db';
import {
  IntentMeansError,
  type OperatingMeansEntry,
  parseSlug,
  randomId,
} from '@intentmeans/kernel';
import { type AuthPrincipal, requireRole } from './auth.js';
import { recordEvent } from './events.js';
import { asJson, asStringOrNull } from './json.js';
import type { Runtime } from './runtime.js';

const MEANS_ACTIVITIES = ['setup', 'edit', 'verify', 'integrate', 'review'] as const;

function validationError(message: string): IntentMeansError {
  return new IntentMeansError('VALIDATION_ERROR', message);
}

function parseMeansActivities(value: unknown): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw validationError('activities must be a string array');
  }
  const activities: string[] = [];
  for (const entry of value) {
    if (!(MEANS_ACTIVITIES as readonly string[]).includes(entry)) {
      throw validationError(`activities entries must be one of: ${MEANS_ACTIVITIES.join(', ')}`);
    }
    if (!activities.includes(entry)) {
      activities.push(entry);
    }
  }
  return activities;
}

function parseOptionalIso(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw validationError(`${field} must be an ISO timestamp`);
  }
  return value;
}

export async function recordNote(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  if (!bodyUnknown || typeof bodyUnknown !== 'object' || Array.isArray(bodyUnknown)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Request body must be an object');
  }
  const body = bodyUnknown as Record<string, unknown>;
  const kind = body.kind;
  const message = body.message;
  if (kind === 'means') {
    // Operating means are delivered into every session capsule, so only an
    // owner may record them; a worker must never be able to inject text
    // into other agents' context.
    requireRole(principal, ['owner']);
    if (typeof body.means_key !== 'string' || body.means_key.length === 0) {
      throw validationError('means_key is required');
    }
    const meansKey = parseSlug(body.means_key.trim(), 'means_key');
    if (typeof message !== 'string' || message.trim().length === 0) {
      throw validationError('message is required');
    }
    if (message.length > 280) {
      throw validationError('message must be 280 characters or fewer');
    }
    if (typeof body.source_ref !== 'string' || body.source_ref.trim().length === 0) {
      throw validationError('source_ref is required');
    }
    const sourceRef = body.source_ref.trim();
    if (sourceRef.length > 512) {
      throw validationError('source_ref must be 512 characters or fewer');
    }
    const status = body.status === undefined ? 'active' : body.status;
    if (status !== 'active' && status !== 'retired') {
      throw validationError('status must be active or retired');
    }
    const host =
      body.host === undefined || body.host === null
        ? undefined
        : typeof body.host === 'string' && body.host.trim().length > 0
          ? body.host.trim()
          : (() => {
              throw validationError('host must be a non-empty string');
            })();
    if (host !== undefined && host.length > 128) {
      throw validationError('host must be 128 characters or fewer');
    }
    const payload: Record<string, unknown> = {
      kind: 'means',
      message,
      means_key: meansKey,
      source_ref: sourceRef,
      status,
      standing: 'provisional',
    };
    const activities = parseMeansActivities(body.activities);
    if (activities !== undefined) {
      payload.activities = activities;
    }
    if (host !== undefined) {
      payload.host = host;
    }
    const expiresAt = parseOptionalIso(body.expires_at, 'expires_at');
    if (expiresAt !== undefined) {
      payload.expires_at = expiresAt;
    }
    const eventId = randomId('note');
    await recordEvent(runtime.db, {
      projectId: principal.projectId,
      kind: 'note',
      refId: eventId,
      principalId: principal.principalId,
      payload: { ...payload, note_id: eventId, event_id: eventId },
    });
    const rows = await runtime.db.query(
      `SELECT id FROM events WHERE project_id = $1 AND kind = 'note' ORDER BY id DESC LIMIT 1`,
      [principal.projectId],
    );
    return {
      note_id: eventId,
      event_id: rows[0]?.id ?? eventId,
      kind: 'means',
      means_key: meansKey,
    };
  }
  requireRole(principal, ['owner', 'worker']);
  if (kind !== 'blocker' && kind !== 'adaptation') {
    throw new IntentMeansError('VALIDATION_ERROR', 'kind must be blocker, adaptation or means');
  }
  if (typeof message !== 'string' || message.length === 0) {
    throw new IntentMeansError('VALIDATION_ERROR', 'message is required');
  }
  const eventId = randomId('note');
  await recordEvent(runtime.db, {
    projectId: principal.projectId,
    kind: 'note',
    refId: typeof body.ref_id === 'string' ? body.ref_id : eventId,
    principalId: principal.principalId,
    payload: { kind, message, note_id: eventId, event_id: eventId },
  });
  const rows = await runtime.db.query(
    `SELECT id FROM events WHERE project_id = $1 AND kind = 'note' ORDER BY id DESC LIMIT 1`,
    [principal.projectId],
  );
  return { note_id: eventId, event_id: rows[0]?.id ?? eventId };
}

/** Latest active, unexpired operating-means entry per means_key. */
export async function loadOperatingMeans(
  db: SqlClient,
  projectId: string,
  nowIso: string,
): Promise<OperatingMeansEntry[]> {
  const rows = await db.query(
    `SELECT payload FROM events
     WHERE project_id = $1 AND kind = 'note' AND payload->>'kind' = 'means'
     ORDER BY id DESC LIMIT 500`,
    [projectId],
  );
  const nowMs = Date.parse(nowIso);
  const latest = new Map<string, OperatingMeansEntry>();
  for (const row of rows) {
    const payload = asJson<Record<string, unknown>>(row.payload ?? {});
    const key = asStringOrNull(payload.means_key);
    if (!key || latest.has(key)) {
      continue;
    }
    const status = typeof payload.status === 'string' ? payload.status : 'active';
    if (status === 'retired') {
      latest.set(key, { means_key: key, message: '', source_ref: '', status });
      continue;
    }
    const expiresAt = asStringOrNull(payload.expires_at);
    if (expiresAt && !Number.isNaN(nowMs) && Date.parse(expiresAt) <= nowMs) {
      latest.set(key, { means_key: key, message: '', source_ref: '', status: 'expired' });
      continue;
    }
    latest.set(key, {
      means_key: key,
      message: typeof payload.message === 'string' ? payload.message : '',
      source_ref: typeof payload.source_ref === 'string' ? payload.source_ref : '',
      activities: Array.isArray(payload.activities) ? (payload.activities as string[]) : undefined,
      host: asStringOrNull(payload.host),
      expires_at: expiresAt,
      status,
      standing: 'provisional',
    });
  }
  return [...latest.values()]
    .filter((entry) => entry.status !== 'retired' && entry.message.length > 0)
    .sort((left, right) => left.means_key.localeCompare(right.means_key));
}
