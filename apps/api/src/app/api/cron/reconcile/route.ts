import { isProductionRuntime } from '@intentmeans/db';
import { reconcileOnce, runEnforcementAudit } from '@intentmeans/engine';
import { safeEqual } from '@intentmeans/kernel';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  try {
    const runtimeEnv = await getRuntime();
    const secret = runtimeEnv.config.cronSecret;
    if (!secret) {
      if (isProductionRuntime()) {
        return Response.json(
          { error: 'CRON_SECRET_UNCONFIGURED', message: 'CRON_SECRET is required in production' },
          { status: 503 },
        );
      }
    } else {
      const auth = request.headers.get('authorization') ?? '';
      if (!safeEqual(auth, `Bearer ${secret}`)) {
        return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
      }
    }
    const processed = await reconcileOnce(runtimeEnv, `cron-${Date.now()}`);
    await runEnforcementAudit(runtimeEnv);
    return Response.json({ processed });
  } catch (error) {
    console.error('intentmeans cron failed', error instanceof Error ? error.message : error);
    return Response.json(
      { error: 'UNAVAILABLE', message: 'reconcile unavailable' },
      { status: 503 },
    );
  }
}
