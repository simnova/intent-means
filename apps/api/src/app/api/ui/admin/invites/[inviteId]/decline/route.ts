import { declineInvite } from '@intentmeans/engine';
import {
  jsonError,
  jsonOk,
  readJsonBody,
  requireSameOrigin,
  requireUiSession,
} from '../../../../../../../lib/admin-api';
import { getRuntime } from '../../../../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ inviteId: string }> },
): Promise<Response> {
  try {
    requireSameOrigin(request);
    await readJsonBody(request);
    const { inviteId } = await context.params;
    const session = await requireUiSession(request);
    const invite = await declineInvite((await getRuntime()).db, session, inviteId);
    return jsonOk({ invite });
  } catch (error) {
    return jsonError(error);
  }
}
