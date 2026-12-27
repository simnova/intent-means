import {
  OPENCLOUDXR_PROJECT_ID,
  OPENCLOUDXR_SEED_KEY,
  OPENCLOUDXR_SEED_VERSION,
  seedOpenCloudXrModel,
} from '@intentmeans/engine';
import { localDogfoodEnabled } from '../../../../lib/dogfood';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Mints no tokens: this only installs the standalone OpenCloudXR model.
export async function POST(request: Request): Promise<Response> {
  if (!localDogfoodEnabled(process.env, request.headers)) {
    return Response.json({ error: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
  }
  const result = await seedOpenCloudXrModel(await getRuntime());
  return Response.json({
    ...result,
    project_id: OPENCLOUDXR_PROJECT_ID,
    seed_key: OPENCLOUDXR_SEED_KEY,
    seed_version: OPENCLOUDXR_SEED_VERSION,
  });
}
