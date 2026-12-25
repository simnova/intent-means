import { resetDevConsole } from '@intentmeans/engine';
import { localDogfoodEnabled } from '../../../../lib/dogfood';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  if (!localDogfoodEnabled(process.env, request.headers)) {
    return Response.json({ error: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
  }
  const tokens = await resetDevConsole(await getRuntime());
  return Response.json({ ok: true, project_id: 'prj_openclinxr', tokens });
}
