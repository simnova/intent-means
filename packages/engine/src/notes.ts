import { IntentMeansError, randomId } from '@intentmeans/kernel';
import { type AuthPrincipal, requireRole } from './auth.js';
import { recordEvent } from './events.js';
import type { Runtime } from './runtime.js';

export async function recordNote(
  runtime: Runtime,
  principal: AuthPrincipal,
  bodyUnknown: unknown,
): Promise<unknown> {
  requireRole(principal, ['owner', 'worker']);
  if (!bodyUnknown || typeof bodyUnknown !== 'object' || Array.isArray(bodyUnknown)) {
    throw new IntentMeansError('VALIDATION_ERROR', 'Request body must be an object');
  }
  const body = bodyUnknown as Record<string, unknown>;
  const kind = body.kind;
  const message = body.message;
  if (kind !== 'blocker' && kind !== 'adaptation') {
    throw new IntentMeansError('VALIDATION_ERROR', 'kind must be blocker or adaptation');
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
