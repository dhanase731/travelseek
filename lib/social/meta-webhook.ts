import { createHmac, timingSafeEqual } from 'node:crypto';

const safeEqualText = (left: string, right: string): boolean => {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Meta sends `hub.mode=subscribe`, `hub.verify_token` and `hub.challenge` when
 * a webhook URL is saved in the App Dashboard. Echo the challenge only when the
 * configured token matches.
 */
export function verifyMetaWebhookSubscription(input: {
  mode: string | null;
  token: string | null;
  challenge: string | null;
  expectedToken: string;
}): string | null {
  if (input.mode !== 'subscribe') return null;
  if (!input.expectedToken || !input.token) return null;
  if (!safeEqualText(input.token, input.expectedToken)) return null;
  return input.challenge;
}

/**
 * Validates `X-Hub-Signature-256` using the Meta app secret. The signature is
 * the HMAC-SHA256 of the raw request body, prefixed with `sha256=`.
 */
export function verifyMetaWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string,
): boolean {
  if (!appSecret || !signatureHeader?.startsWith('sha256=')) return false;
  const received = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(received)) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqualText(received, expected);
}
