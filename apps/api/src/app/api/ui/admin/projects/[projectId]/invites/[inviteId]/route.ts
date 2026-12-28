import { requireProjectOwner, revokeInvite } from '@intentmeans/engine';
import {
  jsonError,
  jsonOk,
  requireSameOrigin,
  requireUiSession,
} from '../../../../../../../../lib/admin-api';
import { getRuntime } from '../../../../../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ projectId: string; inviteId: string }> },
): Promise<Response> {
  try {
    requireSameOrigin(request);
    const { projectId, inviteId } = await context.params;
    const session = await requireUiSession(request);
    const db = (await getRuntime()).db;
    const owner = await requireProjectOwner(db, session, projectId);
    const invite = await revokeInvite(db, projectId, inviteId, owner.principalId);
    return jsonOk({ invite });
  } catch (error) {
    return jsonError(error);
  }
}
