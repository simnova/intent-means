import { createGithub, resolveWebhookSecret } from '@intentmeans/api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

describe('local fake repo mode', () => {
  const saved: Record<string, string | undefined> = {};
  const keys = [
    'CURSOR_APP_ID',
    'VERCEL',
    'INTENTMEANS_LOCAL_GITHUB_FAKE',
    'INTENTMEANS_LOCAL_FAKE_REPOS',
    'GITHUB_APP_ID',
    'GITHUB_APP_PRIVATE_KEY',
  ];

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it('throws a clear error on invalid JSON', () => {
    process.env.INTENTMEANS_LOCAL_GITHUB_FAKE = '1';
    process.env.INTENTMEANS_LOCAL_FAKE_REPOS = '{not json';
    expect(() => createGithub()).toThrow(/valid JSON/);
  });

  it('throws a clear error on invalid shape', () => {
    process.env.INTENTMEANS_LOCAL_GITHUB_FAKE = '1';
    process.env.INTENTMEANS_LOCAL_FAKE_REPOS = '[{"full_name":"x"}]';
    expect(() => createGithub()).toThrow(/id must be/);
  });

  it('never uses fake repos on a published host', () => {
    process.env.CURSOR_APP_ID = 'published';
    process.env.INTENTMEANS_LOCAL_GITHUB_FAKE = '1';
    process.env.INTENTMEANS_LOCAL_FAKE_REPOS = '[{"id":11,"full_name":"simnova/demo"}]';
    const client = createGithub();
    expect(client.constructor.name).not.toBe('FakeGithubClient');
  });

  it('honors fake repos in local fake mode', () => {
    process.env.INTENTMEANS_LOCAL_GITHUB_FAKE = '1';
    process.env.INTENTMEANS_LOCAL_FAKE_REPOS =
      '[{"id":11,"full_name":"simnova/demo","refs":{"main":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}]';
    const client = createGithub();
    expect(client.constructor.name).toBe('FakeGithubClient');
  });
});
