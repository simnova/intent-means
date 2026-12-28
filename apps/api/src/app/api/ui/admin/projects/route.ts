import { listAdminProjects } from '@intentmeans/engine';
import { jsonError, jsonOk, requireUiSession } from '../../../../../lib/admin-api';
import { getRuntime } from '../../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  try {
    const session = await requireUiSession(request);
    const result = await listAdminProjects((await getRuntime()).db, session);
    return jsonOk(result);
  } catch (error) {
    return jsonError(error);
  }
}
