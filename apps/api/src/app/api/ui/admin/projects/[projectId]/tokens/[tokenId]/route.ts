import { requireProjectOwner, revokeToken } from '@intentmeans/engine';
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
  context: { params: Promise<{ projectId: string; tokenId: string }> },
): Promise<Response> {
  try {
    requireSameOrigin(request);
    const { projectId, tokenId } = await context.params;
    const session = await requireUiSession(request);
    const db = (await getRuntime()).db;
    const owner = await requireProjectOwner(db, session, projectId);
    const token = await revokeToken(db, projectId, tokenId, owner.principalId);
    return jsonOk({ token });
  } catch (error) {
    return jsonError(error);
  }
}
