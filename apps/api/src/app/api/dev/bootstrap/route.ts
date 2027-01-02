import {
  OPENCLINXR_PROJECT_ID,
  OPENCLINXR_REPO_ID,
  OPENCLINXR_SEED_KEY,
  OPENCLINXR_SEED_VERSION,
  SELF_MODEL_PROJECT_ID,
  SELF_MODEL_REPO_ID,
  SELF_MODEL_SEED_KEY,
  SELF_MODEL_SEED_VERSION,
  seedDevConsole,
} from '@intentmeans/engine';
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
    project_id: OPENCLINXR_PROJECT_ID,
    github_repo_id: OPENCLINXR_REPO_ID,
    repo_full_name: 'simnova/OpenClinXR',
    seed_key: OPENCLINXR_SEED_KEY,
    seed_version: OPENCLINXR_SEED_VERSION,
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
    self_model: {
      project_id: SELF_MODEL_PROJECT_ID,
      github_repo_id: SELF_MODEL_REPO_ID,
      repo_full_name: 'simnova/intent-means',
      seed_key: SELF_MODEL_SEED_KEY,
      seed_version: SELF_MODEL_SEED_VERSION,
      closer: {
        role: 'delegated_closer',
        display_name: 'IntentMeans Closer',
        token: tokens.self_model.closer,
      },
      owner: {
        role: 'owner',
        display_name: 'IntentMeans Owner',
        token: tokens.self_model.owner,
      },
      engineer: {
        role: 'worker',
        display_name: 'IntentMeans Engineer',
        token: tokens.self_model.engineer,
      },
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  return GET(request);
}
