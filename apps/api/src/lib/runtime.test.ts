import { describe, expect, it } from 'vitest';
import { resolveWebhookSecret } from './runtime';

describe('webhook secret resolution', () => {
  it('uses the configured secret', () => {
    expect(resolveWebhookSecret({ GITHUB_WEBHOOK_SECRET: 'real-secret' }, false)).toBe(
      'real-secret',
    );
  });

  it('never falls back in production', () => {
    expect(() => resolveWebhookSecret({ INTENTMEANS_ALLOW_DEV_WEBHOOK_SECRET: '1' }, true)).toThrow(
      /GITHUB_WEBHOOK_SECRET is required/,
    );
  });

  it('requires an explicit local opt-in for the development fallback', () => {
    expect(() => resolveWebhookSecret({}, false)).toThrow(/GITHUB_WEBHOOK_SECRET is required/);
    expect(resolveWebhookSecret({ INTENTMEANS_ALLOW_DEV_WEBHOOK_SECRET: '1' }, false)).toBe(
      'dev-webhook-secret',
    );
  });
});
