import { DEMO_REPO_ID, DEMO_SHA_NEW } from '@intentmeans/engine';
import { localDogfoodEnabled } from '../../../../lib/dogfood';
import { getRuntime } from '../../../../lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  if (!localDogfoodEnabled(process.env, request.headers)) {
    return Response.json({ error: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
  }
  const runtime = await getRuntime();
  await runtime.db.query(
    `UPDATE pr_evaluations SET head_sha = $1, head_pushed_at = now() WHERE github_repo_id = $2 AND pr_number = 13`,
    [DEMO_SHA_NEW, DEMO_REPO_ID],
  );
  return Response.json({ ok: true, head_sha: DEMO_SHA_NEW });
}
