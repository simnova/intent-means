import { acceptInvite } from '@intentmeans/engine';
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
    const result = await acceptInvite((await getRuntime()).db, session, inviteId);
    return jsonOk(result);
  } catch (error) {
    return jsonError(error);
  }
}
