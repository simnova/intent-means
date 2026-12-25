import { seedDevConsole } from '@intentmeans/engine';
import { localDogfoodEnabled } from '../../../../lib/dogfood';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!localDogfoodEnabled(process.env, request.headers)) {
    return Response.json({ error: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
  }
  const tokens = await seedDevConsole(await getRuntime());
  return Response.json({
    enabled: true,
    project_id: 'prj_openclinxr',
    personas: {
      engineer: {
        role: 'worker',
        display_name: 'Org Engineer',
        token: tokens.engineer,
      },
      closer: {
        role: 'delegated_closer',
        display_name: 'Dr. Maya Chen',
        token: tokens.closer,
      },
      owner: {
        role: 'owner',
        display_name: 'Patrick Gidich',
        token: tokens.owner,
      },
    },
    agents: tokens.agents,
  });
}

export async function POST(request: Request): Promise<Response> {
  return GET(request);
}
