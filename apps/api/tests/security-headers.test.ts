import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('next.config security headers', () => {
  const configPath = path.resolve(__dirname, '../../../next.config.ts');
  const source = readFileSync(configPath, 'utf8');

  it('defines CSP and required security headers for all paths', () => {
    expect(source).toContain("source: '/:path*'");
    expect(source).toContain("key: 'Content-Security-Policy'");
    expect(source).toContain("key: 'X-Content-Type-Options'");
    expect(source).toContain("key: 'Referrer-Policy'");
    expect(source).toContain("key: 'X-Frame-Options'");
  });

  it('sets the required header values and CSP directives', () => {
    expect(source).toContain("value: 'nosniff'");
    expect(source).toContain("value: 'strict-origin-when-cross-origin'");
    expect(source).toContain("value: 'DENY'");
    expect(source).toContain("frame-ancestors 'none'");
    expect(source).toContain("default-src 'self'");
    expect(source).toContain("script-src 'self'");
    expect(source).toContain("style-src 'self' https://fonts.googleapis.com 'unsafe-inline'");
    expect(source).toContain("style-src-attr 'unsafe-inline'");
    expect(source).toContain("font-src 'self' https://fonts.gstatic.com");
    expect(source).toContain("img-src 'self' data:");
    expect(source).toContain("connect-src 'self'");
    expect(source).toContain("object-src 'none'");
    expect(source).toContain("base-uri 'self'");
    expect(source).toContain("form-action 'self'");
  });

  it('does not weaken script-src with unsafe-inline', () => {
    expect(source).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(source).not.toContain('script-src-elem');
  });
});
