import { createHmac } from 'node:crypto';
import { verifyGithubSignature } from '@intentmeans/github';
import { describe, expect, it } from 'vitest';

function signGithubPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

describe('GitHub webhook HMAC', () => {
  it('accepts a valid sha256 signature and rejects tampering', () => {
    const secret = 'webhook-secret';
    const payload = '{"ok":true}';
    const signature = signGithubPayload(secret, payload);
    expect(verifyGithubSignature(secret, payload, signature)).toBe(true);
    expect(verifyGithubSignature(secret, '{"ok":false}', signature)).toBe(false);
    expect(verifyGithubSignature(secret, payload, null)).toBe(false);
    expect(verifyGithubSignature('other', payload, signature)).toBe(false);
  });
});
