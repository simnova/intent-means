import { issueTokenForPrincipal, listTokens, requireProjectOwner } from '@intentmeans/engine';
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
    const viewer = await requireProjectOwner(db, session, projectId);
    const tokens = await listTokens(db, projectId);
    return jsonOk({ project_id: projectId, viewer_role: viewer.role, tokens });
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
    const principalId = asNonEmptyString(body.principal_id, 'principal_id');
    const db = (await getRuntime()).db;
    const owner = await requireProjectOwner(db, session, projectId);
    const issued = await issueTokenForPrincipal(db, projectId, principalId, owner.principalId);
    return jsonOk({
      token: issued.token,
      token_record: issued.token_record,
      warning: 'This token is shown only once. Copy it now.',
    });
  } catch (error) {
    return jsonError(error);
  }
}
