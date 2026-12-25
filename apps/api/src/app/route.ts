import { spaFallbackResponse } from '../lib/spa';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return spaFallbackResponse();
}
