import { getMemberConsole } from '@intentmeans/engine';
import { jsonError, jsonOk, requireUiSession } from '../../../../../../../lib/admin-api';
import { getRuntime } from '../../../../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  try {
    const { projectId } = await context.params;
    const session = await requireUiSession(request);
    return jsonOk(await getMemberConsole(await getRuntime(), session, projectId));
  } catch (error) {
    return jsonError(error);
  }
}
