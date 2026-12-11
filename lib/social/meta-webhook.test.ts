import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyMetaWebhookSignature, verifyMetaWebhookSubscription } from './meta-webhook';

const TOKEN = 'test-verify-token';

const signatureFor = (body: string, secret: string): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('Meta webhook verification', () => {
  it('echoes the challenge when mode and token match', () => {
    expect(
      verifyMetaWebhookSubscription({
        mode: 'subscribe',
        token: TOKEN,
        challenge: '1234567890',
        expectedToken: TOKEN,
      }),
    ).toBe('1234567890');
  });

  it('rejects a wrong token, wrong mode, or missing values', () => {
    const base = {
      mode: 'subscribe',
      token: TOKEN,
      challenge: '1234567890',
      expectedToken: TOKEN,
    };
    expect(verifyMetaWebhookSubscription({ ...base, token: 'wrong' })).toBeNull();
    expect(verifyMetaWebhookSubscription({ ...base, mode: 'unsubscribe' })).toBeNull();
    expect(verifyMetaWebhookSubscription({ ...base, challenge: null })).toBeNull();
    expect(verifyMetaWebhookSubscription({ ...base, expectedToken: '' })).toBeNull();
  });

  it('accepts a valid X-Hub-Signature-256 header', () => {
    const body = JSON.stringify({ object: 'instagram', entry: [] });
    expect(verifyMetaWebhookSignature(body, signatureFor(body, 'app-secret'), 'app-secret')).toBe(true);
  });

  it('rejects tampered bodies, wrong secrets, and malformed headers', () => {
    const body = JSON.stringify({ object: 'instagram', entry: [] });
    expect(verifyMetaWebhookSignature(`${body} `, signatureFor(body, 'app-secret'), 'app-secret')).toBe(false);
    expect(verifyMetaWebhookSignature(body, signatureFor(body, 'other-secret'), 'app-secret')).toBe(false);
    expect(verifyMetaWebhookSignature(body, 'sha256=not-hex', 'app-secret')).toBe(false);
    expect(verifyMetaWebhookSignature(body, null, 'app-secret')).toBe(false);
  });
});
