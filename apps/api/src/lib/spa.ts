import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const CANDIDATES = [
  path.join(process.cwd(), 'apps/admin/dist/index.html'),
  path.join(process.cwd(), 'public/index.html'),
  path.join(process.cwd(), '../admin/dist/index.html'),
];

export function readSpaIndexHtml(): string | null {
  for (const candidate of CANDIDATES) {
    if (existsSync(/* turbopackIgnore: true */ candidate)) {
      return readFileSync(/* turbopackIgnore: true */ candidate, 'utf8');
    }
  }
  return null;
}

export function spaFallbackResponse(): Response {
  const html = readSpaIndexHtml();
  if (html) {
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>IntentMeans</title></head><body><main><h1>IntentMeans</h1><p>Admin UI bundle is not built yet. Run the Vite dev server or <code>pnpm --filter @intentmeans/admin build</code>.</p><p>Health remains at <a href="/api/health">/api/health</a>.</p></main></body></html>`,
    {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    },
  );
}

export function isApiPath(pathname: string): boolean {
  return (
    pathname.startsWith('/api/') ||
    pathname.startsWith('/v1/') ||
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/') ||
    pathname.startsWith('/_next/')
  );
}
