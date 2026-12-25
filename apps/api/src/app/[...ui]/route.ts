import { isApiPath, spaAssetResponse, spaFallbackResponse } from '../../lib/spa';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  context: { params: Promise<{ ui: string[] }> },
): Promise<Response> {
  const { ui } = await context.params;
  const pathname = `/${ui.join('/')}`;
  if (isApiPath(pathname)) {
    return Response.json({ error: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
  }
  return spaAssetResponse(pathname) ?? spaFallbackResponse();
}
