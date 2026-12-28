import { requireProjectOwner, revokeMember } from '@intentmeans/engine';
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
  context: { params: Promise<{ projectId: string; principalId: string }> },
): Promise<Response> {
  try {
    requireSameOrigin(request);
    const { projectId, principalId } = await context.params;
    const session = await requireUiSession(request);
    const db = (await getRuntime()).db;
    const owner = await requireProjectOwner(db, session, projectId);
    const member = await revokeMember(db, projectId, principalId, owner.principalId);
    return jsonOk({ member });
  } catch (error) {
    return jsonError(error);
  }
}
