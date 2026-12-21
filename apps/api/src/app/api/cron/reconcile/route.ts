import { reconcileOnce, runEnforcementAudit } from '@intentmeans/engine';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  const runtimeEnv = await getRuntime();
  const secret = runtimeEnv.config.cronSecret;
  if (secret) {
    const auth = request.headers.get('authorization');
    if (auth !== `Bearer ${secret}`) {
      return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }
  }
  const processed = await reconcileOnce(runtimeEnv, `cron-${Date.now()}`);
  await runEnforcementAudit(runtimeEnv);
  return Response.json({ processed });
}
