import { createInvite, listInvites, requireProjectOwner } from '@intentmeans/engine';
import {
  asNonEmptyString,
  jsonError,
  jsonOk,
  readJsonBody,
  requireSameOrigin,
  requireUiSession,
} from '../../../../../../../lib/admin-api';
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
    await requireProjectOwner(db, session, projectId);
    const invites = await listInvites(db, projectId);
    return jsonOk({ project_id: projectId, invites });
  } catch (error) {
    return jsonError(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  try {
    requireSameOrigin(request);
    const { projectId } = await context.params;
    const session = await requireUiSession(request);
    const body = await readJsonBody(request);
    const githubLogin = asNonEmptyString(body.github_login, 'github_login');
    const role = asNonEmptyString(body.role, 'role');
    if (role !== 'owner' && role !== 'worker' && role !== 'delegated_closer') {
      return jsonOk(
        { error: 'VALIDATION_ERROR', message: 'role must be owner, worker, or delegated_closer' },
        { status: 422 },
      );
    }
    const closerScope = body.closer_scope;
    const runtime = await getRuntime();
    const owner = await requireProjectOwner(runtime.db, session, projectId);
    const invite = await createInvite(runtime.db, {
      projectId,
      invitedBy: owner.principalId,
      role,
      githubLogin,
      closerScope,
      resolver: runtime.github,
      oauthToken: session.oauthToken,
    });
    return jsonOk({ invite }, { status: 201 });
  } catch (error) {
    return jsonError(error);
  }
}
