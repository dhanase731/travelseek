import { NextRequest } from 'next/server';
import { runApi } from '@/lib/api/errors';
import { jsonResponse } from '@/lib/api/respond';
import { env } from '@/lib/env';
import {
  verifyMetaWebhookSignature,
  verifyMetaWebhookSubscription,
} from '@/lib/social/meta-webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_WEBHOOK_BYTES = 1_000_000;

/**
 * Meta App Dashboard webhook verification. Meta calls this once when the
 * callback URL is saved and expects the raw `hub.challenge` value back.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const params = request.nextUrl.searchParams;
  const challenge = verifyMetaWebhookSubscription({
    mode: params.get('hub.mode'),
    token: params.get('hub.verify_token'),
    challenge: params.get('hub.challenge'),
    expectedToken: env.META_WEBHOOK_VERIFY_TOKEN,
  });

  if (!challenge) {
    return new Response('Forbidden', {
      status: 403,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  return new Response(challenge, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * Webhook deliveries are authenticated with the app secret. The current
 * feature set reads Instagram/Facebook content through ScrapeCreators and the
 * Graph API, so deliveries are acknowledged and summarised rather than stored.
 */
export async function POST(request: NextRequest): Promise<Response> {
  return runApi('POST /api/integrations/instagram/webhook', request, async () => {
    if (!env.META_APP_SECRET) {
      return jsonResponse(
        { ok: false, error: 'Webhook signing secret is not configured.' },
        { status: 503, cache: 'no-store' },
      );
    }

    const contentLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BYTES) {
      return jsonResponse({ ok: false, error: 'Payload too large.' }, { status: 413, cache: 'no-store' });
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_WEBHOOK_BYTES) {
      return jsonResponse({ ok: false, error: 'Payload too large.' }, { status: 413, cache: 'no-store' });
    }

    if (
      !verifyMetaWebhookSignature(
        rawBody,
        request.headers.get('x-hub-signature-256'),
        env.META_APP_SECRET,
      )
    ) {
      return jsonResponse({ ok: false, error: 'Invalid signature.' }, { status: 401, cache: 'no-store' });
    }

    let payload: { object?: string; entry?: unknown[] } = {};
    try {
      payload = JSON.parse(rawBody) as { object?: string; entry?: unknown[] };
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON.' }, { status: 400, cache: 'no-store' });
    }

    console.info(
      'Meta webhook event:',
      payload.object ?? 'unknown',
      Array.isArray(payload.entry) ? `${payload.entry.length} entry` : 'no entries',
    );

    return jsonResponse({ received: true }, { cache: 'no-store' });
  });
}
