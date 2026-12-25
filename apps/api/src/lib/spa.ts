import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const INDEX_CANDIDATES = [
  path.join(process.cwd(), 'apps/admin/dist/index.html'),
  path.join(process.cwd(), 'public/index.html'),
  path.join(process.cwd(), '../admin/dist/index.html'),
];

const DIST_CANDIDATES = [
  path.join(process.cwd(), 'apps/admin/dist'),
  path.join(process.cwd(), 'public'),
  path.join(process.cwd(), '../admin/dist'),
];

const MIME_BY_EXT: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

export function readSpaIndexHtml(): string | null {
  for (const candidate of INDEX_CANDIDATES) {
    if (existsSync(/* turbopackIgnore: true */ candidate)) {
      return readFileSync(/* turbopackIgnore: true */ candidate, 'utf8');
    }
  }
  return null;
}

function spaDistDir(): string | null {
  for (const candidate of DIST_CANDIDATES) {
    if (existsSync(/* turbopackIgnore: true */ path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return null;
}

export function spaAssetResponse(pathname: string): Response | null {
  if (!pathname.startsWith('/assets/')) {
    return null;
  }
  const dist = spaDistDir();
  if (!dist) {
    return null;
  }
  const relative = pathname.slice(1);
  if (relative.includes('..') || relative.includes('\\')) {
    return new Response('Not found', { status: 404 });
  }
  const filePath = path.join(/* turbopackIgnore: true */ dist, relative);
  if (!filePath.startsWith(dist) || !existsSync(/* turbopackIgnore: true */ filePath)) {
    return new Response('Not found', { status: 404 });
  }
  const ext = path.extname(filePath);
  return new Response(readFileSync(/* turbopackIgnore: true */ filePath), {
    status: 200,
    headers: {
      'content-type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    },
  });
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
