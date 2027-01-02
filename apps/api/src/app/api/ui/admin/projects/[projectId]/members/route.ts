import { listMembers, requireProjectMember } from '@intentmeans/engine';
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
    const db = (await getRuntime()).db;
    const viewer = await requireProjectMember(db, session, projectId);
    const members = await listMembers(db, projectId);
    return jsonOk({
      project_id: projectId,
      viewer_role: viewer.role,
      ...(viewer.role === 'delegated_closer' ? { viewer_closer_scope: viewer.closerScope } : {}),
      members,
    });
  } catch (error) {
    return jsonError(error);
  }
}
